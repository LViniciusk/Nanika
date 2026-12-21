import { describe, it, expect, vi } from 'vitest';
import { discoverMp4Metadata } from './mp4-metadata';

const bounds = { totalSize: 1000, firstEnd: 100, maxReads: 4 };

describe('bounded MP4 discovery', () => {
  it('follows a hint inside a chunk, then appends the contiguous part of a split moov', async () => {
    const read: number[] = [];
    const ready = await discoverMp4Metadata({
      ...bounds,
      suggested: 742,
      signal: new AbortController().signal,
      fallback: () => 900,
      ready: () => read.length === 2,
      append: async (offset) => {
        read.push(offset);
        return { end: offset === 742 ? 800 : 900, suggested: 742 };
      },
    });
    expect(ready).toBe(true);
    expect(read).toEqual([742, 800]);
  });
  it.each([undefined, -1, 50, NaN, Number.POSITIVE_INFINITY, 700.2, 1000, 1001])(
    'bounds tail discovery with invalid offset %s',
    async (suggested) => {
      const read: number[] = [];
      let tail = 1000;
      expect(
        await discoverMp4Metadata({
          ...bounds,
          suggested,
          signal: new AbortController().signal,
          ready: () => false,
          fallback: () => (tail -= 100),
          append: async (offset) => {
            read.push(offset);
            return { end: offset + 100 };
          },
        }),
      ).toBe(false);
      expect(read).toEqual([900, 800, 700, 600]);
    },
  );
  it('does not read any more bytes once ready, aborted or over budget', async () => {
    const controller = new AbortController();
    const append = vi.fn(async () => null);
    const options = { ...bounds, append, signal: controller.signal, suggested: 800 };
    expect(await discoverMp4Metadata({ ...options, ready: () => true })).toBe(true);
    expect(append).not.toHaveBeenCalled();
    expect(await discoverMp4Metadata({ ...options, ready: () => false })).toBe(false);
    expect(append).toHaveBeenCalledOnce();
    controller.abort();
    await expect(discoverMp4Metadata({ ...options, ready: () => false })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(append).toHaveBeenCalledOnce();
  });
  it('checks cancellation again after a late response', async () => {
    const controller = new AbortController();
    const append = vi.fn(async () => {
      controller.abort();
      return { end: 150 };
    });
    await expect(
      discoverMp4Metadata({ ...bounds, append, signal: controller.signal, ready: () => false }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(append).toHaveBeenCalledOnce();
  });
});
