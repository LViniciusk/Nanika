import { expect, it, vi } from 'vitest';
import { contentDigest, streamKasumiContent } from './kasumi-download';

async function fixture() {
  const fileHash = await contentDigest(Uint8Array.of(1, 2, 3));
  const chunks = [1, 2, 3].map(() => ({ hash: new Uint8Array(32), hashHex: '', size: 1 }));
  return { fileHash, fileHashHex: '', fileSize: 3n, chunks };
}

it('writes in order and wipes plaintext after the destination accepts it', async () => {
  const entry = await fixture();
  const chunks = [1, 2, 3].map((n) => Uint8Array.of(n));
  const writes: number[] = [];
  await streamKasumiContent(entry, {
    concurrency: 3,
    async read(i) {
      if (i === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      return chunks[i]!;
    },
    async write(chunk, offset) {
      await Promise.resolve();
      expect(offset).toBe(writes.length);
      writes.push(chunk[0]!);
    },
  });
  expect(writes).toEqual([1, 2, 3]);
  expect(chunks.map((c) => c[0])).toEqual([0, 0, 0]);
});

it('rejects the wrong full-file digest before reporting final progress', async () => {
  const entry = await fixture();
  entry.fileHash.fill(0);
  const progress = vi.fn();
  await expect(
    streamKasumiContent(entry, {
      concurrency: 2,
      read: async (i) => Uint8Array.of(i + 1),
      write: vi.fn(),
      progress,
    }),
  ).rejects.toThrow('integridade');
  expect(progress).not.toHaveBeenCalledWith(3, 3);
});

it('cancels read ahead and wipes queued plaintext when the sink fails', async () => {
  const entry = await fixture();
  const buffered = Uint8Array.of(2);
  const stop = vi.fn();
  const write = vi.fn(async () => {
    throw new Error('disk full');
  });
  await expect(
    streamKasumiContent(entry, {
      concurrency: 2,
      async read(i, signal) {
        if (!i) return Uint8Array.of(1);
        signal.addEventListener('abort', stop);
        return buffered;
      },
      write,
    }),
  ).rejects.toThrow('disk full');
  expect(write).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
  expect(buffered[0]).toBe(0);
});
