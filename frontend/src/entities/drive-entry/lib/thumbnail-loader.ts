import { shallowRef, triggerRef } from 'vue';
import { appConfig } from '@/shared/config/app-config';
import { authSession } from '@/entities/session/api/auth-session';
import { vaultSession } from '@/entities/vault/model/vault-session';
import { extractKasumiMetadata } from '@/shared/crypto/kasumi-metadata';
import { isSafeThumbnailDataUrl } from '@/shared/utils/safe-media';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';
import { clearPrivateGoogleMedia, readPrivateGooglePrefix } from './private-google-media';
import { trackOperation } from '@/shared/lib/observability/browser-telemetry';
import { clearFdkCache, evictFdkCache, getCachedEntryFdk } from './fdk-cache';

const INITIAL_FETCH_SIZE = 128 * 1024;
const MAX_METADATA_FETCH_SIZE = 4 * 1024 * 1024;
const MAX_CONCURRENT_THUMBNAILS = 4;
export const MAX_CACHED_THUMBNAILS = 400;
export const MAX_THUMBNAIL_CACHE_BYTES = 24 * 1024 * 1024;

export type ThumbnailPriority = 'high' | 'normal' | 'background';

export const thumbnails = shallowRef<Record<number, string>>({});

interface QueuedThumbnailJob {
  id: number;
  generation: number;
  priority: ThumbnailPriority;
  start: () => void;
  cancel: () => void;
}

const PRIORITY_RANK: Record<ThumbnailPriority, number> = {
  high: 0,
  normal: 1,
  background: 2,
};

const thumbnailLru = new Map<number, string>();
let thumbnailCacheBytes = 0;
const inFlight = new Map<number, Promise<void>>();
const permanentFailures = new Set<number>();
let generation = 0;
let activeLoads = 0;
const loadQueue: QueuedThumbnailJob[] = [];

function normalizePriority(priority: boolean | ThumbnailPriority): ThumbnailPriority {
  if (priority === true || priority === 'high') return 'high';
  if (priority === 'background') return 'background';
  return 'normal';
}

function estimateThumbnailBytes(thumbnail: string): number {
  return thumbnail.length * 2;
}

function enqueueJob(job: QueuedThumbnailJob): void {
  if (job.priority === 'high') {
    loadQueue.unshift(job);
    return;
  }
  if (job.priority === 'normal') {
    const firstBackgroundIdx = loadQueue.findIndex((queued) => queued.priority === 'background');
    if (firstBackgroundIdx >= 0) {
      loadQueue.splice(firstBackgroundIdx, 0, job);
      return;
    }
  }
  loadQueue.push(job);
}

function releaseSlot(): void {
  activeLoads = Math.max(0, activeLoads - 1);
  loadQueue.shift()?.start();
}

async function acquireSlot(
  id: number,
  requestGeneration: number,
  priority: ThumbnailPriority,
): Promise<boolean> {
  if (activeLoads < MAX_CONCURRENT_THUMBNAILS) {
    activeLoads += 1;
    return true;
  }
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const job: QueuedThumbnailJob = {
      id,
      generation: requestGeneration,
      priority,
      start: () => {
        if (settled) return;
        settled = true;
        activeLoads += 1;
        resolve(true);
      },
      cancel: () => {
        if (settled) return;
        settled = true;
        resolve(false);
      },
    };
    enqueueJob(job);
  });
}

export function getThumbnailCacheStats(): {
  count: number;
  maxCount: number;
  bytes: number;
  maxBytes: number;
} {
  return {
    count: thumbnailLru.size,
    maxCount: MAX_CACHED_THUMBNAILS,
    bytes: thumbnailCacheBytes,
    maxBytes: MAX_THUMBNAIL_CACHE_BYTES,
  };
}

export function isThumbnailCacheFull(): boolean {
  return (
    thumbnailLru.size >= MAX_CACHED_THUMBNAILS || thumbnailCacheBytes >= MAX_THUMBNAIL_CACHE_BYTES
  );
}

export function cancelBackgroundThumbnails(): void {
  for (let i = loadQueue.length - 1; i >= 0; i -= 1) {
    const job = loadQueue[i]!;
    if (job.priority === 'background') {
      loadQueue.splice(i, 1);
      job.cancel();
    }
  }
}

export function clearThumbnails(): void {
  generation += 1;
  while (loadQueue.length > 0) {
    loadQueue.pop()?.cancel();
  }
  inFlight.clear();
  permanentFailures.clear();
  clearPrivateGoogleMedia();
  thumbnailLru.clear();
  thumbnailCacheBytes = 0;
  clearFdkCache();
  thumbnails.value = {};
}

export function setThumbnail(fileId: number, thumbnail: string): void {
  const map = thumbnails.value;
  const previous = thumbnailLru.get(fileId);
  if (previous !== undefined) {
    thumbnailCacheBytes = Math.max(0, thumbnailCacheBytes - estimateThumbnailBytes(previous));
    thumbnailLru.delete(fileId);
  }
  thumbnailLru.set(fileId, thumbnail);
  thumbnailCacheBytes += estimateThumbnailBytes(thumbnail);
  map[fileId] = thumbnail;
  while (
    thumbnailLru.size > MAX_CACHED_THUMBNAILS ||
    (thumbnailCacheBytes > MAX_THUMBNAIL_CACHE_BYTES && thumbnailLru.size > 1)
  ) {
    const oldest = thumbnailLru.entries().next().value;
    if (!oldest) break;
    const [oldestKey, oldestValue] = oldest;
    thumbnailLru.delete(oldestKey);
    thumbnailCacheBytes = Math.max(0, thumbnailCacheBytes - estimateThumbnailBytes(oldestValue));
    delete map[oldestKey];
  }
  triggerRef(thumbnails);
}

export async function loadThumbnail(
  entry: DriveEntry,
  priority: boolean | ThumbnailPriority = false,
): Promise<void> {
  if (
    entry.kind !== 'file' ||
    !entry.encryptedFdk ||
    thumbnails.value[entry.id] ||
    permanentFailures.has(entry.id) ||
    !vaultSession.isUnlocked.value
  ) {
    return;
  }
  const normalizedPriority = normalizePriority(priority);
  const existing = inFlight.get(entry.id);
  if (existing) {
    const index = loadQueue.findIndex(
      (job) => job.id === entry.id && job.generation === generation,
    );
    if (index >= 0) {
      const job = loadQueue[index]!;
      if (PRIORITY_RANK[normalizedPriority] < PRIORITY_RANK[job.priority]) {
        loadQueue.splice(index, 1);
        job.priority = normalizedPriority;
        enqueueJob(job);
      }
    }
    return existing;
  }

  const currentGeneration = generation;
  const request = loadQueued(entry, currentGeneration, normalizedPriority)
    .catch(() => {
      // A provider or connection failure may recover on the next preview.
    })
    .finally(() => {
      if (inFlight.get(entry.id) === request) inFlight.delete(entry.id);
    });
  inFlight.set(entry.id, request);
  return request;
}

async function loadQueued(
  entry: DriveEntry,
  currentGeneration: number,
  priority: ThumbnailPriority,
): Promise<void> {
  const acquired = await acquireSlot(entry.id, currentGeneration, priority);
  if (!acquired) return;
  try {
    if (currentGeneration !== generation) return;
    await loadOnce(entry, currentGeneration);
  } finally {
    releaseSlot();
  }
}

async function loadOnce(entry: DriveEntry, currentGeneration: number): Promise<void> {
  if (!entry.encryptedFdk) return;

  const fdk = await getCachedEntryFdk(entry.id, entry.encryptedFdk);

  try {
    const fileSize = entry.sizeBytes > 0 ? entry.sizeBytes : MAX_METADATA_FETCH_SIZE;
    let requestedSize = Math.max(1, Math.min(INITIAL_FETCH_SIZE, fileSize));
    const maxRequestedSize = Math.min(fileSize, MAX_METADATA_FETCH_SIZE);

    while (true) {
      if (currentGeneration !== generation) return;
      const blob = await fetchRange(entry, requestedSize);
      try {
        const metadata = await trackOperation('header_decrypt', 'private', () =>
          extractKasumiMetadata(blob, fdk, entry.sizeBytes),
        );
        if (currentGeneration !== generation) return;
        if (metadata.metadata) {
          const parsed = JSON.parse(metadata.metadata) as { thumb?: unknown };
          if (isSafeThumbnailDataUrl(parsed.thumb)) {
            setThumbnail(entry.id, parsed.thumb);
          }
        }
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (
          !/partial blob|full metadata|metadata block/i.test(message) ||
          requestedSize >= maxRequestedSize
        ) {
          if (/authenticate or decrypt/i.test(message)) {
            evictFdkCache(entry.id, entry.encryptedFdk);
          }
          if (currentGeneration === generation) permanentFailures.add(entry.id);
          return;
        }
        requestedSize = Math.min(maxRequestedSize, Math.max(requestedSize * 4, 1024 * 1024));
      }
    }
  } finally {
    fdk.fill(0);
  }
}

async function fetchRange(entry: DriveEntry, size: number): Promise<Blob> {
  if (entry.storageProvider === 'google_drive') return readPrivateGooglePrefix(entry, size);
  const range = `bytes=0-${size - 1}`;

  const headers: Record<string, string> = { Range: range };
  const token = authSession.getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${appConfig.apiUrl}/files/${entry.id}/download`, {
    headers,
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response.blob();
}
