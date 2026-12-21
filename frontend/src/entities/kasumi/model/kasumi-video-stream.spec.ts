import { describe, expect, it, vi } from 'vitest';
import type { ChunkedFileEntry } from './types';
import {
  attachKasumiMp4Stream,
  buildFastCdcChunkIndex,
  buildMp4MimeFromReadyInfo,
  computeBufferedAheadSeconds,
  findChunkForByteOffset,
  preloadKasumiVideoStart,
  supportsKasumiMp4Mse,
} from './kasumi-video-stream';

const { createMp4File } = vi.hoisted(() => ({ createMp4File: vi.fn() }));
vi.mock('mp4box', () => ({ createFile: createMp4File }));

function makeChunkEntry(sizes: number[]): ChunkedFileEntry {
  const total = sizes.reduce((acc, s) => acc + s, 0);
  return {
    fileHash: new Uint8Array(32).fill(7),
    fileHashHex: '07'.repeat(32),
    fileSize: BigInt(total),
    chunks: sizes.map((size, idx) => ({
      hash: new Uint8Array(32).fill(idx + 1),
      hashHex: (idx + 1).toString(16).padStart(2, '0').repeat(32),
      size,
    })),
  };
}

describe('kasumi-video-stream', () => {
  it('shares the first preview read with playback and delegates subsequent chunks', async () => {
    const entry = makeChunkEntry([1, 2]);
    const preview = new AbortController();
    const playback = new AbortController();
    const read = vi.fn(
      async (_entry: ChunkedFileEntry, index: number, _signal?: AbortSignal) =>
        new Uint8Array([index]),
    );
    const readPrepared = preloadKasumiVideoStart(entry, read, preview.signal);

    await expect(readPrepared(entry, 0, playback.signal)).resolves.toEqual(new Uint8Array([0]));
    await expect(readPrepared(entry, 1, playback.signal)).resolves.toEqual(new Uint8Array([1]));
    expect(read.mock.calls).toEqual([
      [entry, 0, preview.signal],
      [entry, 1, playback.signal],
    ]);

    preview.abort();
    await readPrepared(entry, 0, playback.signal);
    expect(read).toHaveBeenLastCalledWith(entry, 0, playback.signal);
  });

  it('rejects empty, non-integral and overflowing chunk extents before probing metadata', () => {
    for (const size of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER]) {
      const entry = makeChunkEntry([1, 1]);
      entry.chunks[1]!.size = size;
      expect(() => buildFastCdcChunkIndex(entry)).toThrow(RangeError);
    }
  });

  it('builds cumulative byte offset spans and finds chunks via binary search', () => {
    const entry = makeChunkEntry([400_000, 1_200_000, 500_000, 250_000]);
    const index = buildFastCdcChunkIndex(entry);

    expect(index.totalSize).toBe(2_350_000);
    expect(index.spans).toEqual([
      { index: 0, startOffset: 0, endOffset: 400_000, size: 400_000 },
      { index: 1, startOffset: 400_000, endOffset: 1_600_000, size: 1_200_000 },
      { index: 2, startOffset: 1_600_000, endOffset: 2_100_000, size: 500_000 },
      { index: 3, startOffset: 2_100_000, endOffset: 2_350_000, size: 250_000 },
    ]);

    expect(findChunkForByteOffset(index, -50)?.index).toBe(0);
    expect(findChunkForByteOffset(index, 0)?.index).toBe(0);
    expect(findChunkForByteOffset(index, 399_999)?.index).toBe(0);
    expect(findChunkForByteOffset(index, 400_000)?.index).toBe(1);
    expect(findChunkForByteOffset(index, 1_600_000)?.index).toBe(2);
    expect(findChunkForByteOffset(index, 2_099_999)?.index).toBe(2);
    expect(findChunkForByteOffset(index, 2_100_000)?.index).toBe(3);
    expect(findChunkForByteOffset(index, 2_350_000)?.index).toBe(3);
    expect(findChunkForByteOffset(index, 9_999_999)?.index).toBe(3);
  });

  it('handles empty chunk lists safely', () => {
    const empty = makeChunkEntry([]);
    const index = buildFastCdcChunkIndex(empty);

    expect(index.totalSize).toBe(0);
    expect(index.spans).toEqual([]);
    expect(findChunkForByteOffset(index, 0)).toBeNull();
    expect(findChunkForByteOffset(index, 1024)).toBeNull();
  });

  it('builds MSE codec MIME strings from mp4box track metadata', () => {
    expect(
      buildMp4MimeFromReadyInfo({
        tracks: [
          { id: 1, codec: 'avc1.640028' },
          { id: 2, codec: 'mp4a.40.2' },
        ],
      }),
    ).toBe('video/mp4; codecs="avc1.640028, mp4a.40.2"');

    expect(
      buildMp4MimeFromReadyInfo({
        tracks: { v: { id: 1, codec: 'hev1.1.6.L93.B0' } },
      }),
    ).toBe('video/mp4; codecs="hev1.1.6.L93.B0"');

    expect(buildMp4MimeFromReadyInfo({ tracks: [] })).toBe('video/mp4');
  });

  it('invokes onError cleanly when entry has no chunks or MSE is unavailable', async () => {
    const onError = vi.fn();
    const videoEl = document.createElement('video');
    const handle = attachKasumiMp4Stream({
      videoEl,
      entry: makeChunkEntry([]),
      readChunk: vi.fn(),
      onError,
    });

    await Promise.resolve();
    expect(supportsKasumiMp4Mse()).toBeTypeOf('boolean');
    expect(onError).toHaveBeenCalledTimes(1);
    handle.destroy();
  });

  it('computes buffered-ahead seconds including edit-list offsets and gaps', () => {
    expect(computeBufferedAheadSeconds([{ start: 0, end: 18 }], 5)).toBe(13);
    expect(computeBufferedAheadSeconds([{ start: 0.08, end: 16 }], 0)).toBeCloseTo(15.92, 5);
    expect(computeBufferedAheadSeconds([{ start: 12, end: 30 }], 0)).toBe(0);
    expect(computeBufferedAheadSeconds([], 0)).toBe(0);
  });

  it('prefetches six chunks and starts after four chunks with 1.5 seconds buffered', async () => {
    const chunkSize = 2 * 1024 * 1024;
    let bufferedEnd = 0;
    class TestSourceBuffer extends EventTarget {
      updating = false;

      get buffered(): TimeRanges {
        return { length: Number(bufferedEnd > 0), start: () => 0, end: () => bufferedEnd };
      }

      appendBuffer(buffer: ArrayBuffer) {
        this.updating = true;
        queueMicrotask(() => {
          bufferedEnd += new Uint8Array(buffer)[0]! * 0.375;
          this.updating = false;
          this.dispatchEvent(new Event('updateend'));
        });
      }
    }
    const sourceBuffer = new TestSourceBuffer();
    const mediaSource = Object.assign(new EventTarget(), {
      readyState: 'open',
      addSourceBuffer: () => sourceBuffer,
      endOfStream: vi.fn(),
    });
    vi.stubGlobal(
      'MediaSource',
      Object.assign(
        vi.fn(function () {
          return mediaSource;
        }),
        { isTypeSupported: () => true },
      ),
    );
    vi.stubGlobal(
      'URL',
      Object.assign(class extends URL {}, {
        createObjectURL: () => 'blob:kasumi-test',
        revokeObjectURL: vi.fn(),
      }),
    );

    let started = false;
    const mp4 = {
      onReady: null as ((info: { duration: number; timescale: number }) => void) | null,
      onSegment: null as
        ((id: number, user: null, segment: ArrayBuffer, sample: number) => void) | null,
      appendBuffer() {
        if (started) this.onSegment?.(1, null, new Uint8Array([1]).buffer, 1);
        else this.onReady?.({ duration: 8, timescale: 1 });
        return 0;
      },
      start() {
        started = true;
        this.onSegment?.(1, null, new Uint8Array([1]).buffer, 1);
      },
      setSegmentOptions: vi.fn(),
      initializeSegmentation: () => [],
      releaseUsedSamples: vi.fn(),
      flush: vi.fn(),
    };
    createMp4File.mockReturnValue(mp4);
    const pending = new Map<number, (bytes: Uint8Array) => void>();
    const readChunk = vi.fn(
      (_entry: ChunkedFileEntry, index: number) =>
        new Promise<Uint8Array>((resolve) => pending.set(index, resolve)),
    );
    const videoEl = document.createElement('video');
    const play = vi.spyOn(videoEl, 'play').mockResolvedValue(undefined);
    vi.spyOn(videoEl, 'load').mockImplementation(() => {});
    const onError = vi.fn();
    const handle = attachKasumiMp4Stream({
      videoEl,
      entry: makeChunkEntry(Array<number>(8).fill(chunkSize)),
      readChunk,
      onError,
    });
    try {
      mediaSource.dispatchEvent(new Event('sourceopen'));
      await vi.waitFor(() => expect(readChunk.mock.calls.map(([, index]) => index)).toEqual([0]));
      pending.get(0)!(new Uint8Array(chunkSize));
      await vi.waitFor(() =>
        expect(readChunk.mock.calls.map(([, index]) => index)).toEqual([0, 1, 2, 3, 4, 5, 6]),
      );
      pending.get(2)!(new Uint8Array(chunkSize));
      pending.get(1)!(new Uint8Array(chunkSize));
      await vi.waitFor(() => expect(bufferedEnd).toBe(1.125));
      expect(play).not.toHaveBeenCalled();

      pending.get(3)!(new Uint8Array(chunkSize));
      await vi.waitFor(() => expect(play).toHaveBeenCalledOnce());
      expect(bufferedEnd).toBe(1.5);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      handle.destroy();
      vi.unstubAllGlobals();
    }
  });
});
