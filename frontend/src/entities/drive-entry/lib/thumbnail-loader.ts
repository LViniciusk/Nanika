import { ThumbnailLru, MAX_THUMBNAIL_CACHE_BYTES } from '@/shared/lib/media/thumbnail-lru';
import { SharedRead } from '@/shared/lib/transfers/shared-read';
import { requests } from '@/shared/lib/transfers/request-scheduler';
import { readMediaBlob } from '@/shared/lib/transfers/bounded-media-response';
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
export { MAX_THUMBNAIL_CACHE_BYTES };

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

const thumbnailLru = new ThumbnailLru(MAX_CACHED_THUMBNAILS);
const inFlight = new Map<number, { read: SharedRead<void>; priority: ThumbnailPriority }>();
const permanentFailures = new Set<number>();
let generation = 0;
let activeLoads = 0;
const loadQueue: QueuedThumbnailJob[] = [];

function normalizePriority(priority: boolean | ThumbnailPriority): ThumbnailPriority {
  if (priority === true || priority === 'high') return 'high';
  if (priority === 'background') return 'background';
  return 'normal';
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
  signal: AbortSignal,
): Promise<boolean> {
  if (activeLoads < MAX_CONCURRENT_THUMBNAILS) {
    activeLoads += 1;
    return true;
  }
  return await new Promise<boolean>((resolve) => {
    const abort = () => {
      const index = loadQueue.indexOf(job);
      if (index >= 0) loadQueue.splice(index, 1);
      job.cancel();
    };
    signal.addEventListener('abort', abort, { once: true });
    const job: QueuedThumbnailJob = {
      id,
      generation: requestGeneration,
      priority,
      start: () => {
        signal.removeEventListener('abort', abort);
        activeLoads += 1;
        resolve(true);
      },
      cancel: () => {
        signal.removeEventListener('abort', abort);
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
    count: thumbnailLru.count,
    maxCount: MAX_CACHED_THUMBNAILS,
    bytes: thumbnailLru.bytes,
    maxBytes: MAX_THUMBNAIL_CACHE_BYTES,
  };
}

export function isThumbnailCacheFull(): boolean {
  return (
    thumbnailLru.count >= MAX_CACHED_THUMBNAILS || thumbnailLru.bytes >= MAX_THUMBNAIL_CACHE_BYTES
  );
}

export function cancelBackgroundThumbnails(): void {
  for (const job of inFlight.values()) {
    if (job.priority === 'background') job.read.abort();
  }
}

export function clearThumbnails(): void {
  generation += 1;
  for (const job of inFlight.values()) job.read.abort();
  inFlight.clear();
  permanentFailures.clear();
  clearPrivateGoogleMedia();
  thumbnailLru.clear();
  clearFdkCache();
  thumbnails.value = {};
}

export function setThumbnail(fileId: number, thumbnail: string): void {
  thumbnailLru.store(fileId, thumbnail, thumbnails.value);
  triggerRef(thumbnails);
}

export function cachedThumbnail(id: number): string | undefined {
  thumbnailLru.touch(id);
  return thumbnails.value[id];
}

export async function loadThumbnail(
  entry: DriveEntry,
  priority: boolean | ThumbnailPriority = false,
  reader?: AbortSignal,
): Promise<void> {
  if (
    entry.kind !== 'file' ||
    !entry.encryptedFdk ||
    reader?.aborted ||
    cachedThumbnail(entry.id) ||
    permanentFailures.has(entry.id) ||
    !vaultSession.isUnlocked.value
  ) {
    return;
  }
  const normalizedPriority = normalizePriority(priority);
  const existing = inFlight.get(entry.id);
  if (existing && !existing.read.aborted) {
    if (PRIORITY_RANK[normalizedPriority] < PRIORITY_RANK[existing.priority])
      existing.priority = normalizedPriority;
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
    return existing.read.join(reader).catch(() => undefined);
  }

  const currentGeneration = generation;
  const read = new SharedRead((signal) =>
    loadQueued(entry, currentGeneration, normalizedPriority, signal),
  );
  inFlight.set(entry.id, { read, priority: normalizedPriority });
  const release = () => {
    if (inFlight.get(entry.id)?.read === read) inFlight.delete(entry.id);
  };
  void read.result.then(release, release);
  return read.join(reader).catch(() => undefined);
}

async function loadQueued(
  entry: DriveEntry,
  currentGeneration: number,
  priority: ThumbnailPriority,
  signal: AbortSignal,
): Promise<void> {
  const acquired = await acquireSlot(entry.id, currentGeneration, priority, signal);
  if (!acquired) return;
  try {
    if (signal.aborted || currentGeneration !== generation) return;
    await loadOnce(entry, currentGeneration, signal);
  } finally {
    releaseSlot();
  }
}

async function loadOnce(
  entry: DriveEntry,
  currentGeneration: number,
  signal: AbortSignal,
): Promise<void> {
  if (!entry.encryptedFdk) return;

  const fdk = await getCachedEntryFdk(entry.id, entry.encryptedFdk);

  try {
    const fileSize = entry.sizeBytes > 0 ? entry.sizeBytes : MAX_METADATA_FETCH_SIZE;
    let requestedSize = Math.max(1, Math.min(INITIAL_FETCH_SIZE, fileSize));
    const maxRequestedSize = Math.min(fileSize, MAX_METADATA_FETCH_SIZE);

    while (true) {
      if (signal.aborted || currentGeneration !== generation) return;
      const blob = await requests.run(
        'thumbnail',
        () => fetchRange(entry, requestedSize, signal),
        signal,
      );
      if (signal.aborted) return;
      try {
        const metadata = await trackOperation('header_decrypt', 'private', () =>
          extractKasumiMetadata(blob, fdk, entry.sizeBytes),
        );
        if (signal.aborted || currentGeneration !== generation) return;
        if (metadata.metadata) {
          const parsed = JSON.parse(metadata.metadata) as { thumb?: unknown };
          if (isSafeThumbnailDataUrl(parsed.thumb)) {
            setThumbnail(entry.id, parsed.thumb);
          }
        }
        return;
      } catch (error) {
        if (signal.aborted) return;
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

async function fetchRange(entry: DriveEntry, size: number, signal: AbortSignal): Promise<Blob> {
  if (entry.storageProvider === 'google_drive') return readPrivateGooglePrefix(entry, size, signal);
  const range = `bytes=0-${size - 1}`;

  const headers: Record<string, string> = { Range: range };
  const token = authSession.getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${appConfig.apiUrl}/files/${entry.id}/download`, {
    headers,
    signal,
    credentials: 'include',
    redirect: 'error',
  });
  return readMediaBlob(response, size, { start: 0, end: size - 1, total: entry.sizeBytes });
}
