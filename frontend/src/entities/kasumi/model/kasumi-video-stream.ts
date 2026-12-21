import { discoverMp4Metadata } from './mp4-metadata';
import { PlaybackWindow } from './playback-window';
import type { ChunkedFileEntry } from './types';

export interface FastCdcChunkSpan {
  index: number;
  startOffset: number;
  endOffset: number;
  size: number;
}

export interface FastCdcChunkIndex {
  totalSize: number;
  spans: FastCdcChunkSpan[];
}

export interface KasumiVideoStreamHandle {
  destroy: () => void;
}

export interface KasumiVideoStreamOptions {
  videoEl: HTMLVideoElement;
  entry: ChunkedFileEntry;
  readChunk: (
    entry: ChunkedFileEntry,
    chunkIndex: number,
    signal?: AbortSignal,
  ) => Promise<Uint8Array>;
  onError?: (error: Error) => void;
  startPlayback?: () => void;
}

export function preloadKasumiVideoStart(
  entry: ChunkedFileEntry,
  readChunk: KasumiVideoStreamOptions['readChunk'],
  signal: AbortSignal,
): KasumiVideoStreamOptions['readChunk'] {
  if (entry.chunks.length === 0) return readChunk;
  const firstChunk = readChunk(entry, 0, signal).catch(() => null);
  return async (file, index, playbackSignal) => {
    if (index === 0 && file.fileHashHex === entry.fileHashHex && !signal.aborted) {
      const bytes = await firstChunk;
      playbackSignal?.throwIfAborted();
      if (bytes && !signal.aborted) return bytes;
    }
    return readChunk(file, index, playbackSignal);
  };
}

type Mp4BoxArrayBuffer = ArrayBuffer & { fileStart?: number };

interface Mp4BoxTrackInfo {
  id: unknown;
  codec?: unknown;
}

interface Mp4BoxReadyInfo {
  duration?: number;
  timescale?: number;
  tracks?: Mp4BoxTrackInfo[] | Record<string, Mp4BoxTrackInfo>;
}

interface Mp4BoxInitSegment {
  id?: unknown;
  buffer?: ArrayBuffer;
}

interface Mp4BoxLike {
  onError: ((err: unknown) => void) | null;
  onReady: ((info: Mp4BoxReadyInfo) => void) | null;
  onSegment:
    | ((
        id: number,
        user: unknown,
        buffer: ArrayBuffer,
        sampleNumber: number,
        last: boolean,
      ) => void)
    | null;
  appendBuffer: (buffer: Mp4BoxArrayBuffer) => number | undefined;
  start: () => void;
  stop?: () => void;
  flush: () => void;
  seek: (time: number, useRap: boolean) => { offset: number; time: number };
  setSegmentOptions: (
    trackId: unknown,
    user: null,
    options: { nbSamples: number; rapAlignement: boolean },
  ) => void;
  initializeSegmentation: () => Mp4BoxInitSegment | Mp4BoxInitSegment[] | null | undefined;
  releaseUsedSamples: (trackId: number, sampleNumber: number) => void;
}

const INITIAL_PLAY_BUFFER_SECONDS = 4;
const MIN_INITIAL_PLAY_BUFFER_SECONDS = 1.5;
const INITIAL_PLAY_WINDOW_CHUNKS = 4;
const GC_TRIGGER_SECONDS = 50;
const GC_KEEP_BEHIND_SECONDS = 25;

export function buildFastCdcChunkIndex(entry: ChunkedFileEntry): FastCdcChunkIndex {
  const spans: FastCdcChunkSpan[] = [];
  let cursor = 0;
  for (let i = 0; i < entry.chunks.length; i += 1) {
    const size = entry.chunks[i]!.size;
    const startOffset = cursor;
    const endOffset = startOffset + size;
    if (!Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(endOffset))
      throw new RangeError('Invalid FastCDC chunk extent');
    spans.push({
      index: i,
      startOffset,
      endOffset,
      size,
    });
    cursor = endOffset;
  }
  return {
    totalSize: cursor,
    spans,
  };
}

export function findChunkForByteOffset(
  index: FastCdcChunkIndex,
  byteOffset: number,
): FastCdcChunkSpan | null {
  const { spans, totalSize } = index;
  if (spans.length === 0 || totalSize <= 0) {
    return null;
  }
  if (byteOffset <= 0) {
    return spans[0]!;
  }
  if (byteOffset >= totalSize) {
    return spans[spans.length - 1]!;
  }

  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const span = spans[mid]!;
    if (byteOffset < span.startOffset) {
      hi = mid - 1;
    } else if (byteOffset >= span.endOffset) {
      lo = mid + 1;
    } else {
      return span;
    }
  }
  return spans[spans.length - 1]!;
}

export function supportsKasumiMp4Mse(): boolean {
  return typeof MediaSource !== 'undefined' && typeof MediaSource.isTypeSupported === 'function';
}

export function buildMp4MimeFromReadyInfo(info: Mp4BoxReadyInfo): string {
  const trackList = !info.tracks
    ? []
    : Array.isArray(info.tracks)
      ? info.tracks
      : Object.values(info.tracks);
  const codecs: string[] = [];
  for (const track of trackList) {
    if (track && typeof track.codec === 'string' && track.codec.trim() !== '') {
      codecs.push(track.codec.trim());
    }
  }
  return codecs.length > 0 ? `video/mp4; codecs="${codecs.join(', ')}"` : 'video/mp4';
}

export type BufferedRangeLike = TimeRanges | Array<{ start: number; end: number }>;

export function computeBufferedAheadSeconds(
  ranges: BufferedRangeLike | null | undefined,
  currentTime: number,
): number {
  if (!ranges) return 0;
  const isTimeRanges = !Array.isArray(ranges);
  const length = ranges.length;
  if (length === 0) return 0;

  const t = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
  const getStart = (idx: number) =>
    isTimeRanges
      ? (ranges as TimeRanges).start(idx)
      : (ranges as Array<{ start: number; end: number }>)[idx]!.start;
  const getEnd = (idx: number) =>
    isTimeRanges
      ? (ranges as TimeRanges).end(idx)
      : (ranges as Array<{ start: number; end: number }>)[idx]!.end;

  for (let i = 0; i < length; i += 1) {
    const start = getStart(i);
    const end = getEnd(i);
    if (t >= start - 0.5 && t <= end) {
      return Math.max(0, end - Math.max(t, start));
    }
  }

  // Handle MP4 edit-list / audio priming offsets where first media PTS starts shortly after 0
  if (t === 0) {
    const firstStart = getStart(0);
    const firstEnd = getEnd(0);
    if (firstStart > 0 && firstStart <= 2.0 && firstEnd > firstStart) {
      return Math.max(0, firstEnd - firstStart);
    }
  }

  return 0;
}

function isTimeBuffered(videoEl: HTMLVideoElement, timeSec: number): boolean {
  const ranges = videoEl.buffered;
  for (let i = 0; i < ranges.length; i += 1) {
    if (timeSec >= ranges.start(i) && timeSec <= ranges.end(i)) {
      return true;
    }
  }
  return false;
}

export function attachKasumiMp4Stream(options: KasumiVideoStreamOptions): KasumiVideoStreamHandle {
  const { videoEl, entry, readChunk, onError, startPlayback } = options;
  const chunkIndex = buildFastCdcChunkIndex(entry);

  if (chunkIndex.spans.length === 0 || !supportsKasumiMp4Mse()) {
    const err = new Error('MSE_UNSUPPORTED');
    queueMicrotask(() => onError?.(err));
    return { destroy: () => {} };
  }

  let destroyed = false;
  let activeAbort = new AbortController();
  const mediaSource = new MediaSource();
  const objectUrl = URL.createObjectURL(mediaSource);

  let mp4file: Mp4BoxLike | null = null;
  let sourceBuffer: SourceBuffer | null = null;
  let pendingBuffers: ArrayBuffer[] = [];
  let idleWaiters: Array<() => void> = [];
  const prefetchedChunks = new Map<number, Promise<Uint8Array>>();
  let isAppending = false;
  let isBootstrapped = false;
  let initialPlayTriggered = false;
  const windowPolicy = new PlaybackWindow();
  let nextChunkIndex = 0;
  let isFetching = false;
  let ended = false;
  let seekGeneration = 0;
  let discardPreviousBuffer = false;

  const resolveIdleWaiters = () => {
    if (idleWaiters.length === 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  };

  const getBufferedAhead = (): number => {
    const ranges = sourceBuffer ? sourceBuffer.buffered : videoEl.buffered;
    return computeBufferedAheadSeconds(ranges, videoEl.currentTime || 0);
  };

  const snapPlayheadToEditListStart = () => {
    if (
      destroyed ||
      videoEl.currentTime !== 0 ||
      !sourceBuffer ||
      sourceBuffer.buffered.length === 0
    ) {
      return;
    }
    const firstStart = sourceBuffer.buffered.start(0);
    if (firstStart > 0.05 && firstStart <= 2.0) {
      videoEl.currentTime = firstStart;
    }
  };

  const waitForAppendIdle = (): Promise<void> => {
    if (
      destroyed ||
      !sourceBuffer ||
      (pendingBuffers.length === 0 && !isAppending && !sourceBuffer.updating)
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      idleWaiters.push(resolve);
    });
  };

  const fail = (err: unknown) => {
    if (destroyed) return;
    const normalized = err instanceof Error ? err : new Error(String(err));
    cleanup();
    onError?.(normalized);
  };

  const flushAppendQueue = () => {
    if (destroyed || !sourceBuffer || isAppending || sourceBuffer.updating) {
      return;
    }
    const next = pendingBuffers.shift();
    if (!next) {
      resolveIdleWaiters();
      if (ended && mediaSource.readyState === 'open' && !sourceBuffer.updating) {
        try {
          mediaSource.endOfStream();
        } catch {
          // Ignore endOfStream races
        }
      }
      return;
    }
    isAppending = true;
    try {
      sourceBuffer.appendBuffer(next);
    } catch (err) {
      isAppending = false;
      resolveIdleWaiters();
      fail(err);
    }
  };

  const enqueueBuffer = (buffer: ArrayBuffer) => {
    if (destroyed) return;
    // MP4Box hands each completed fragment to onSegment. releaseUsedSamples
    // releases the source samples only. Keep the fragment alive until updateend.
    pendingBuffers.push(buffer);
    flushAppendQueue();
  };

  const maybeGcSourceBuffer = () => {
    if (!sourceBuffer || sourceBuffer.updating || isAppending) return;
    const t = videoEl.currentTime;
    if (t > GC_TRIGGER_SECONDS && videoEl.buffered.length > 0) {
      const firstStart = videoEl.buffered.start(0);
      const removeEnd = t - GC_KEEP_BEHIND_SECONDS;
      if (removeEnd > firstStart + 1) {
        try {
          sourceBuffer.remove(firstStart, removeEnd);
        } catch {
          // Ignore remove contention
        }
      }
    }
  };

  const plan = () => windowPolicy.plan(getBufferedAhead(), videoEl.playbackRate);
  const fetchMeasured = async (idx: number, signal: AbortSignal) => {
    const start = performance.now();
    const bytes = await readChunk(entry, idx, signal);
    if (!destroyed && !signal.aborted)
      windowPolicy.observe(bytes.byteLength, performance.now() - start);
    return bytes;
  };

  const schedulePrefetch = (startIdx: number, signal: AbortSignal) => {
    if (destroyed || signal.aborted) return;
    let bytes = 0;
    for (const index of prefetchedChunks.keys()) bytes += chunkIndex.spans[index]!.size;
    const { concurrency, byteLimit } = plan();
    const endIdx = Math.min(chunkIndex.spans.length, startIdx + concurrency);
    for (let idx = startIdx; idx < endIdx; idx += 1) {
      if (prefetchedChunks.has(idx)) continue;
      bytes += chunkIndex.spans[idx]!.size;
      // Always allow the next required chunk, even if it alone exceeds the lookahead budget.
      if (idx > startIdx && bytes > byteLimit) break;
      if (idx > startIdx && prefetchedChunks.size >= concurrency) break;
      const p = fetchMeasured(idx, signal);
      void p.catch(() => undefined);
      prefetchedChunks.set(idx, p);
    }
  };

  const takeChunk = (idx: number, signal: AbortSignal): Promise<Uint8Array> => {
    const cachedPromise = prefetchedChunks.get(idx);
    if (cachedPromise) {
      prefetchedChunks.delete(idx);
      return cachedPromise;
    }
    return fetchMeasured(idx, signal);
  };

  const maybeStartInitialPlayback = () => {
    if (destroyed || initialPlayTriggered) return;
    const startupBufferSeconds =
      nextChunkIndex >= INITIAL_PLAY_WINDOW_CHUNKS
        ? MIN_INITIAL_PLAY_BUFFER_SECONDS
        : INITIAL_PLAY_BUFFER_SECONDS;
    if (
      getBufferedAhead() >= startupBufferSeconds ||
      ended ||
      nextChunkIndex >= chunkIndex.spans.length
    ) {
      initialPlayTriggered = true;
      if (startPlayback) startPlayback();
      else void videoEl.play().catch(() => undefined);
    }
  };

  const feedChunk = async (idx: number, signal: AbortSignal) => {
    const span = chunkIndex.spans[idx];
    if (!span || !mp4file) return;
    const plain = await takeChunk(idx, signal);
    if (destroyed || signal.aborted || !mp4file) return;
    if (plain.byteLength !== span.size) throw new Error('CHUNK_SIZE_MISMATCH');
    // readFastCdcChunk owns its output (the cache has a separate copy). A
    // subarray or an already submitted preview must retain an independent view.
    const whole =
      plain.buffer instanceof ArrayBuffer &&
      plain.byteLength === plain.buffer.byteLength &&
      Object.isExtensible(plain.buffer) &&
      !('fileStart' in plain.buffer);
    const buf = (whole ? plain.buffer : plain.slice().buffer) as Mp4BoxArrayBuffer;
    buf.fileStart = span.startOffset;
    return { plain, suggested: mp4file.appendBuffer(buf) };
  };

  const pumpBuffer = async () => {
    if (destroyed || !isBootstrapped || isFetching || !mp4file) return;
    if (discardPreviousBuffer && sourceBuffer) {
      if (sourceBuffer.updating) return;
      discardPreviousBuffer = false;
      const buffered = sourceBuffer.buffered;
      if (buffered.length > 0 && mediaSource.readyState !== 'closed') {
        // A cold seek will refill from its random-access point. Drop the old playback window.
        try {
          sourceBuffer.remove(0, buffered.end(buffered.length - 1));
        } catch (err) {
          fail(err);
        }
        return;
      }
    }
    if (nextChunkIndex >= chunkIndex.spans.length) {
      if (!ended) {
        ended = true;
        mp4file.flush();
        flushAppendQueue();
      }
      maybeStartInitialPlayback();
      return;
    }

    if (getBufferedAhead() >= plan().targetSeconds) {
      maybeStartInitialPlayback();
      maybeGcSourceBuffer();
      return;
    }

    isFetching = true;
    const localGen = seekGeneration;
    const signal = activeAbort.signal;
    try {
      while (
        !destroyed &&
        !signal.aborted &&
        localGen === seekGeneration &&
        nextChunkIndex < chunkIndex.spans.length &&
        getBufferedAhead() < plan().targetSeconds
      ) {
        const currentIdx = nextChunkIndex++;
        schedulePrefetch(currentIdx, signal);
        await feedChunk(currentIdx, signal);
        await waitForAppendIdle();
        snapPlayheadToEditListStart();
        maybeStartInitialPlayback();
      }

      if (
        !destroyed &&
        !signal.aborted &&
        localGen === seekGeneration &&
        nextChunkIndex >= chunkIndex.spans.length &&
        !ended
      ) {
        ended = true;
        mp4file?.flush();
        flushAppendQueue();
        maybeStartInitialPlayback();
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError') && !signal.aborted) {
        fail(err);
      }
    } finally {
      if (localGen === seekGeneration) {
        isFetching = false;
      }
    }
  };

  const handleTimeUpdate = () => {
    if (!destroyed && isBootstrapped) {
      void pumpBuffer();
    }
  };

  const handleWaiting = () => {
    if (initialPlayTriggered && !videoEl.seeking) windowPolicy.waiting();
    handleTimeUpdate();
  };

  const handleSeeking = () => {
    if (destroyed || !isBootstrapped || !mp4file || !sourceBuffer) return;
    const targetTime = videoEl.currentTime;
    if (isTimeBuffered(videoEl, targetTime)) {
      return;
    }

    windowPolicy.seek();
    seekGeneration += 1;
    initialPlayTriggered = true;
    activeAbort.abort();
    activeAbort = new AbortController();
    prefetchedChunks.clear();
    pendingBuffers = [];
    resolveIdleWaiters();
    ended = false;
    isFetching = false;
    discardPreviousBuffer = true;

    const seekInfo = mp4file.seek(targetTime, true);
    const targetSpan = findChunkForByteOffset(chunkIndex, seekInfo.offset);
    nextChunkIndex = targetSpan ? targetSpan.index : 0;

    if (!sourceBuffer.updating) {
      void pumpBuffer();
    }
  };

  const waitForReady = (file: Mp4BoxLike): Promise<Mp4BoxReadyInfo> => {
    return new Promise<Mp4BoxReadyInfo>((resolve, reject) => {
      file.onReady = (info) => resolve(info);
      file.onError = (err) => reject(err instanceof Error ? err : new Error('MP4_PARSE_ERROR'));
    });
  };

  const handleSourceOpen = async () => {
    if (destroyed) return;
    try {
      const MP4BoxModule = (await import('mp4box')) as unknown as {
        createFile?: () => Mp4BoxLike;
        default?: { createFile?: () => Mp4BoxLike };
      };
      if (destroyed) return;
      const createFile = MP4BoxModule.createFile ?? MP4BoxModule.default?.createFile;
      if (typeof createFile !== 'function') {
        throw new Error('MP4Box.createFile unavailable');
      }

      const file = createFile();
      mp4file = file;
      const readyPromise = waitForReady(file);

      file.onSegment = (id, _user, buffer, sampleNumber) => {
        enqueueBuffer(buffer);
        file.releaseUsedSamples(id, sampleNumber);
      };

      const signal = activeAbort.signal;
      let readyInfo: Mp4BoxReadyInfo | null = null;
      let readyResolved = false;
      void readyPromise
        .then((info) => {
          readyInfo = info;
          readyResolved = true;
        })
        .catch(() => {
          // Handled below via readyPromise race/await
        });

      // Give the first chunk the connection until the faststart metadata is available.
      const first = await feedChunk(0, signal);
      if (!first || signal.aborted || destroyed) return;
      const firstChunk = first.plain;
      await Promise.resolve();
      if (!readyResolved && chunkIndex.spans.length > 1) {
        let remaining = 24 * 1024 * 1024;
        const visited = new Set([0]);
        let tail = chunkIndex.spans.length - 1;
        await discoverMp4Metadata({
          totalSize: chunkIndex.totalSize,
          firstEnd: firstChunk.byteLength,
          suggested: first.suggested,
          maxReads: 4,
          ready: () => readyResolved,
          signal,
          fallback: () => {
            while (tail > 0 && visited.has(tail)) --tail;
            return tail > 0 ? chunkIndex.spans[tail]!.startOffset : undefined;
          },
          append: async (offset) => {
            const span = findChunkForByteOffset(chunkIndex, offset);
            if (!span || visited.has(span.index) || span.size > remaining) return null;
            visited.add(span.index);
            remaining -= span.size;
            const result = await feedChunk(span.index, signal);
            return result ? { end: span.endOffset, suggested: result.suggested } : null;
          },
        });
      }

      // Give onReady microtasks a chance or fail quickly if moov is still missing
      if (!readyResolved) {
        const timeoutErr = new Error('MOOV_NOT_FOUND');
        readyInfo = await Promise.race([
          readyPromise,
          new Promise<never>((_, reject) => setTimeout(() => reject(timeoutErr), 1500)),
        ]);
      }

      if (!readyInfo || destroyed || signal.aborted) return;

      const mime = buildMp4MimeFromReadyInfo(readyInfo);
      if (!MediaSource.isTypeSupported(mime)) {
        throw new Error(`MSE_CODEC_UNSUPPORTED:${mime}`);
      }

      const trackList = !readyInfo.tracks
        ? []
        : Array.isArray(readyInfo.tracks)
          ? readyInfo.tracks
          : Object.values(readyInfo.tracks);
      for (const track of trackList) {
        if (track && track.id !== undefined) {
          file.setSegmentOptions(track.id, null, { nbSamples: 35, rapAlignement: true });
        }
      }

      if (readyInfo.duration && readyInfo.timescale && mediaSource.readyState === 'open') {
        const durationSec = readyInfo.duration / readyInfo.timescale;
        if (Number.isFinite(durationSec) && durationSec > 0) {
          windowPolicy.configure(chunkIndex.totalSize, durationSec);
          try {
            mediaSource.duration = durationSec;
          } catch {
            // Ignore duration set failure
          }
        }
      }

      sourceBuffer = mediaSource.addSourceBuffer(mime);
      sourceBuffer.addEventListener('updateend', () => {
        isAppending = false;
        flushAppendQueue();
        if (isBootstrapped && !discardPreviousBuffer) snapPlayheadToEditListStart();
        if (
          isBootstrapped &&
          !isFetching &&
          pendingBuffers.length === 0 &&
          !sourceBuffer?.updating
        ) {
          void pumpBuffer();
        }
      });
      sourceBuffer.addEventListener('error', () => {
        fail(new Error('SOURCE_BUFFER_ERROR'));
      });

      const initResult = file.initializeSegmentation();
      const initSegments = Array.isArray(initResult) ? initResult : initResult ? [initResult] : [];
      for (const seg of initSegments) {
        if (seg?.buffer) {
          enqueueBuffer(seg.buffer);
        }
      }

      file.onError = (err) => fail(err instanceof Error ? err : new Error('MP4_RUNTIME_ERROR'));
      file.start();
      await waitForAppendIdle();
      snapPlayheadToEditListStart();

      if (getBufferedAhead() > 0) {
        nextChunkIndex = 1;
      } else {
        // A parser that found moov but has not emitted samples must restart at a RAP.
        const startSeek = file.seek(0, true);
        nextChunkIndex = findChunkForByteOffset(chunkIndex, startSeek.offset)?.index ?? 0;
        if (nextChunkIndex === 0 && firstChunk) {
          prefetchedChunks.set(0, Promise.resolve(firstChunk));
        }
      }
      isBootstrapped = true;
      maybeStartInitialPlayback();
      void pumpBuffer();
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        fail(err);
      }
    }
  };

  const cleanup = () => {
    if (destroyed) return;
    destroyed = true;
    activeAbort.abort();
    videoEl.removeEventListener('timeupdate', handleTimeUpdate);
    videoEl.removeEventListener('waiting', handleWaiting);
    videoEl.removeEventListener('ratechange', handleTimeUpdate);
    videoEl.removeEventListener('seeking', handleSeeking);
    mediaSource.removeEventListener('sourceopen', handleSourceOpen);
    prefetchedChunks.clear();
    pendingBuffers = [];
    resolveIdleWaiters();
    try {
      mp4file?.stop?.();
    } catch {
      // Ignore mp4box stop error
    }
    mp4file = null;
    if (mediaSource.readyState === 'open') {
      try {
        mediaSource.endOfStream();
      } catch {
        // Ignore teardown endOfStream error
      }
    }
    if (videoEl.src === objectUrl) {
      videoEl.removeAttribute('src');
      videoEl.load();
    }
    URL.revokeObjectURL(objectUrl);
  };

  videoEl.addEventListener('timeupdate', handleTimeUpdate);
  videoEl.addEventListener('waiting', handleWaiting);
  videoEl.addEventListener('ratechange', handleTimeUpdate);
  videoEl.addEventListener('seeking', handleSeeking);
  mediaSource.addEventListener('sourceopen', handleSourceOpen, { once: true });
  videoEl.src = objectUrl;

  return {
    destroy: cleanup,
  };
}
