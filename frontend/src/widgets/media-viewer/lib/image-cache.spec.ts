import { it, expect, vi } from 'vitest';
import { pruneCache, type CachedImage } from './image-cache';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';

it('limits neighbor inspection to the prefetch radius and releases evicted bitmaps', () => {
  const current = 5000;
  const close = vi.fn();
  const cache = new Map<number, CachedImage>([
    [current, { url: '', sizeBytes: 1 }],
    [10, { url: '', sizeBytes: 1, preview: { close, width: 1, height: 1 } }],
  ]);
  let lookups = 0;
  const playlist = new Proxy(
    Array.from({ length: 10000 }, (_, id): DriveEntry => ({
      id,
      kind: 'file',
      parentId: null,
      encryptedName: 'x',
      decryptedName: 'file.jpg',
      sizeBytes: 1,
    })),
    {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) lookups++;
        return Reflect.get(target, key, receiver);
      },
    },
  );
  expect(pruneCache(cache, playlist, current, current)).toBe(true);
  expect(lookups).toBeLessThan(30);
  expect(close).toHaveBeenCalledOnce();
  expect([...cache.keys()]).toEqual([current]);
});
