import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';
import { previewKind } from '@/entities/drive-entry/lib/preview-kind';

export const MANDATORY_PREFETCH_DISTANCE = 5;
const PREVIEW_KEEP_DISTANCE = 5;
export const MAX_PREFETCH_SOURCE_BYTES = 48 * 1024 * 1024;
export const PREFETCH_RADIUS = 6;

export interface CachedImage {
  url: string;
  blob?: Blob;
  preview?: ImageBitmap;
  sizeBytes: number;
}

function decodedBitmapBytes(bitmap: ImageBitmap | undefined): number {
  if (!bitmap) return 0;
  const width = Number(bitmap.width) || 0;
  const height = Number(bitmap.height) || 0;
  return width > 0 && height > 0 ? width * height * 4 : 0;
}

export function cachedEntryMemoryBytes(cached: CachedImage): number {
  const sourceBytes = Math.max(0, cached.sizeBytes);
  const bitmapBytes = decodedBitmapBytes(cached.preview);
  if ((cached.url || cached.blob) && bitmapBytes > 0) {
    return sourceBytes + bitmapBytes;
  }
  return Math.max(sourceBytes, bitmapBytes);
}

export function pruneCache(
  imageCache: Map<number, CachedImage>,
  playlist: readonly DriveEntry[],
  currentId: number,
  index: number,
): boolean {
  // Normal navigation only touches the small neighborhood around the current file.
  const positions = new Map<number, number>();
  if (index < 0) playlist.forEach((item, i) => positions.set(item.id, i));
  else
    for (
      let i = Math.max(0, index - PREFETCH_RADIUS);
      i <= Math.min(playlist.length - 1, index + PREFETCH_RADIUS);
      i++
    ) {
      positions.set(playlist[i]!.id, i);
    }
  const cachedCandidates = [...imageCache.entries()]
    .filter(([id]) => id !== currentId)
    .map(([id, cached]) => {
      const candidateIndex = positions.get(id) ?? -1;
      return {
        id,
        cached,
        distance: candidateIndex < 0 ? Number.MAX_SAFE_INTEGER : Math.abs(candidateIndex - index),
      };
    })
    .sort((left, right) => left.distance - right.distance);

  const keep = new Set<number>([currentId]);
  let retained = 0;
  if (index >= 0) {
    for (let offset = 1; offset <= PREFETCH_RADIUS; offset++) {
      for (const candidateIndex of [index + offset, index - offset]) {
        if (candidateIndex < 0 || candidateIndex >= playlist.length) continue;
        const entry = playlist[candidateIndex];
        if (!entry || previewKind(entry) !== 'image') continue;
        const cached = imageCache.get(entry.id);
        const itemBytes = cached ? cachedEntryMemoryBytes(cached) : Math.max(0, entry.sizeBytes);
        if (offset > MANDATORY_PREFETCH_DISTANCE && itemBytes <= 0) continue;
        if (itemBytes > MAX_PREFETCH_SOURCE_BYTES) continue;
        if (retained + itemBytes > MAX_PREFETCH_SOURCE_BYTES) continue;
        retained += itemBytes;
        if (cached) {
          keep.add(entry.id);
        }
      }
    }
  } else {
    for (const { id, cached, distance } of cachedCandidates) {
      const itemBytes = cachedEntryMemoryBytes(cached);
      if (distance > MANDATORY_PREFETCH_DISTANCE && itemBytes <= 0) continue;
      if (itemBytes > MAX_PREFETCH_SOURCE_BYTES) continue;
      if (retained + itemBytes > MAX_PREFETCH_SOURCE_BYTES) continue;
      keep.add(id);
      retained += itemBytes;
    }
  }
  let mutated = false;
  for (const [id, cached] of imageCache) {
    if (keep.has(id)) continue;
    if (cached.url) URL.revokeObjectURL(cached.url);
    cached.preview?.close();
    imageCache.delete(id);
    mutated = true;
  }
  // Avoid holding both full-resolution blobs and downscaled ImageBitmaps for neighbors,
  // and evict far bitmaps beyond PREVIEW_KEEP_DISTANCE or when decoded bitmap memory exceeds budget.
  let retainedBitmapBytes = 0;
  for (const { id, cached, distance } of cachedCandidates) {
    if (!keep.has(id) || !cached.preview) continue;
    const bmpBytes = decodedBitmapBytes(cached.preview);
    if (
      distance > PREVIEW_KEEP_DISTANCE ||
      retainedBitmapBytes + bmpBytes > MAX_PREFETCH_SOURCE_BYTES
    ) {
      cached.preview.close();
      cached.preview = undefined;
      if (!cached.url) {
        imageCache.delete(id);
      }
      mutated = true;
      continue;
    }
    retainedBitmapBytes += bmpBytes;
    if (cached.blob || cached.url) {
      if (cached.url) {
        URL.revokeObjectURL(cached.url);
        cached.url = '';
      }
      cached.blob = undefined;
      mutated = true;
    }
  }
  return mutated;
}
