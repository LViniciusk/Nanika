import { afterEach, describe, expect, it, vi } from 'vitest';
import { KASUMI_CHUNK_SIZE } from '@/shared/crypto/kasumi-format';
import { createTransmuxMessageHandler } from './stream-transmux-protocol';
import {
  createTransmuxState,
  TRANSMUX_PARSER_ERROR,
  TRANSMUX_RESOURCE_ERROR,
  TRANSMUX_STRUCTURE_ERROR,
} from './stream-transmux-state';
import type { Mp4ResourceGuard } from './stream-transmux-resource-guard';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

interface PostedMessage {
  message: Record<string, any>;
  transferables: Transferable[];
}

describe('stream-transmux protocol', () => {
  function deferred<T>(): Deferred<T> {
    let resolve!: Deferred<T>['resolve'];
    let reject!: Deferred<T>['reject'];
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function state(readyPromise: Promise<void> = Promise.resolve(), options: any = {}): any {
    const mp4file = {
      appendBuffer: vi.fn(),
      flush: vi.fn(),
      start: vi.fn(),
      seek: vi.fn().mockReturnValue({ offset: KASUMI_CHUNK_SIZE * 3 + 7, time: 0 }),
    };
    return {
      mp4file,
      initData: options.initData ?? null,
      videoDuration: options.videoDuration ?? 42,
      pendingSegments: options.pendingSegments ?? [],
      terminalError: null,
      readyPromise,
    };
  }

  function reportTerminalError(current: any): void {
    current.terminalError ??= new Error(TRANSMUX_PARSER_ERROR);
    current.pendingSegments.splice(0);
  }

  function realParserState() {
    const mp4file = {
      appendBuffer: vi.fn(),
      flush: vi.fn(),
      start: vi.fn(),
      seek: vi.fn(),
      setSegmentOptions: vi.fn(),
      initializeSegmentation: vi.fn().mockReturnValue(undefined),
      releaseUsedSamples: vi.fn(),
      onReady: vi.fn(),
      onError: vi.fn(),
      onSegment: vi.fn(),
    };
    return { mp4file, parserState: createTransmuxState(mp4file) };
  }

  function harness(
    states: any[],
    options: {
      createResourceGuard?: () => Mp4ResourceGuard;
      aggregateBudgetBytes?: number;
    } = {},
  ): {
    handle: (data: any) => Promise<void>;
    posts: PostedMessage[];
    requestedStartModes: boolean[];
  } {
    const posts: PostedMessage[] = [];
    const requestedStartModes: boolean[] = [];
    const handle = createTransmuxMessageHandler(
      (startOnReady = true) => {
        requestedStartModes.push(startOnReady);
        return states.shift();
      },
      (message, transferables = []) => posts.push({ message, transferables }),
      {
        createResourceGuard: options.createResourceGuard ?? permissiveGuard,
        ...(options.aggregateBudgetBytes === undefined
          ? {}
          : { aggregateBudgetBytes: options.aggregateBudgetBytes }),
      },
    );
    return { handle, posts, requestedStartModes };
  }

  function guardUsage(): Mp4ResourceGuard['usage'] {
    return {
      declaredSamples: 0,
      auxiliaryUnits: 0,
      metadataBytes: 0,
      visitedBoxes: 0,
      estimatedBytes: 0,
      mode: 'unknown',
    };
  }

  function rejectingGuard(
    pattern: 'inspect' | 'finish',
    reason: 'resource-limit' | 'unsupported-structure',
  ): () => Mp4ResourceGuard {
    return () => {
      const usage = guardUsage();
      const result = {
        decision: 'reject' as const,
        complete: true,
        pendingBytes: 0,
        retainedBytes: 0,
        usage,
        reason,
      };
      return {
        usage,
        inspect: () =>
          pattern === 'inspect'
            ? result
            : { decision: 'append', complete: true, pendingBytes: 0, retainedBytes: 0, usage },
        finish: () =>
          pattern === 'finish'
            ? result
            : { decision: 'append', complete: true, pendingBytes: 0, retainedBytes: 0, usage },
      };
    };
  }

  function permissiveGuard(): Mp4ResourceGuard {
    const usage: Mp4ResourceGuard['usage'] = {
      declaredSamples: 0,
      auxiliaryUnits: 0,
      metadataBytes: 0,
      visitedBoxes: 0,
      estimatedBytes: 0,
      mode: 'unknown',
    };
    return {
      usage,
      inspect: () => ({
        decision: 'append',
        complete: true,
        pendingBytes: 0,
        retainedBytes: 0,
        usage,
      }),
      finish: () => ({
        decision: 'append',
        complete: true,
        pendingBytes: 0,
        retainedBytes: 0,
        usage,
      }),
    };
  }

  async function bootstrap(
    handle: (data: any) => Promise<void>,
    chunk0 = new ArrayBuffer(4),
    moovBytes: ArrayBuffer | null = new ArrayBuffer(3),
  ): Promise<void> {
    await handle({
      type: 'BOOTSTRAP',
      chunk0,
      moovBytes,
      moovOffset: 99,
      isLastChunk: false,
    });
  }

  it('preserves bootstrap parsing, clones, ready wait, draining and transfer ownership', async () => {
    const ready = deferred<void>();
    const initBuffer = new ArrayBuffer(8);
    const segmentBuffer = new ArrayBuffer(5);
    const bootstrapState = state(ready.promise, {
      initData: [{ id: 1, codecString: 'video/mp4; codecs="avc1.test"', buffer: initBuffer }],
      pendingSegments: [{ id: 0, buffer: segmentBuffer }],
      videoDuration: 12,
    });
    const { handle, posts } = harness([bootstrapState]);
    const chunk0 = new ArrayBuffer(4);
    const moovBytes = new ArrayBuffer(3);

    const pending = handle({
      type: 'BOOTSTRAP',
      chunk0,
      moovBytes,
      moovOffset: 99,
      isLastChunk: true,
    });
    expect(posts).toHaveLength(0);
    ready.resolve();
    await pending;

    expect(bootstrapState.mp4file.appendBuffer).toHaveBeenCalledWith(chunk0);
    expect(bootstrapState.mp4file.appendBuffer).toHaveBeenCalledWith(moovBytes);
    expect((chunk0 as any).fileStart).toBe(0);
    expect((moovBytes as any).fileStart).toBe(99);
    expect(bootstrapState.mp4file.flush).toHaveBeenCalledTimes(1);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.message).toEqual({
      type: 'BOOTSTRAP_COMPLETE',
      videoDuration: 12,
      initData: [{ id: 1, codecString: 'video/mp4; codecs="avc1.test"', buffer: initBuffer }],
      segments: [{ id: 0, buffer: segmentBuffer }],
    });
    expect(posts[0]!.transferables).toEqual([initBuffer, segmentBuffer]);
    expect(bootstrapState.initData).toBeNull();
    expect(bootstrapState.pendingSegments).toEqual([]);
  });

  it('supports bootstrap without moov and waits for readiness before publishing', async () => {
    const ready = deferred<void>();
    const bootstrapState = state(ready.promise);
    const { handle, posts } = harness([bootstrapState]);
    const pending = handle({ type: 'BOOTSTRAP', chunk0: new ArrayBuffer(2), moovBytes: null });

    expect(bootstrapState.mp4file.appendBuffer).toHaveBeenCalledTimes(1);
    expect(posts).toHaveLength(0);
    ready.resolve();
    await pending;
    expect(posts[0]!.message).toEqual({
      type: 'BOOTSTRAP_COMPLETE',
      videoDuration: 42,
      segments: [],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the bootstrap timeout contract', async () => {
    vi.useFakeTimers();
    const bootstrapState = state(new Promise<void>(() => {}));
    const { handle, posts } = harness([bootstrapState]);
    const pending = handle({ type: 'BOOTSTRAP', chunk0: new ArrayBuffer(1), moovBytes: null });
    await vi.advanceTimersByTimeAsync(5000);
    await pending;

    expect(posts).toEqual([
      {
        message: {
          type: 'ERROR',
          chunkIndex: -1,
          message: 'MOOV_NOT_FOUND: mp4box onReady timed out after 5s during bootstrap.',
        },
        transferables: [],
      },
    ]);
  });

  it('preserves chunk offsets, flush policy and transferables', async () => {
    const bootstrapState = state();
    const { handle, posts } = harness([bootstrapState]);
    await bootstrap(handle);
    posts.length = 0;
    const segmentBuffer = new ArrayBuffer(6);
    bootstrapState.pendingSegments = [{ id: 3, buffer: segmentBuffer }];

    const chunk = new ArrayBuffer(11);
    await handle({
      type: 'TRANSMUX_CHUNK',
      decryptedChunk: chunk,
      chunkIndex: 4,
      isLastChunk: true,
    });

    expect(bootstrapState.mp4file.appendBuffer).toHaveBeenCalledWith(chunk);
    expect((chunk as any).fileStart).toBe(4 * KASUMI_CHUNK_SIZE);
    expect(bootstrapState.mp4file.flush).toHaveBeenCalledTimes(1);
    expect(posts[0]!.message).toEqual({
      type: 'CHUNK_TRANSMUXED',
      segments: [{ id: 3, buffer: segmentBuffer }],
      chunkIndex: 4,
    });
    expect(posts[0]!.transferables).toEqual([segmentBuffer]);
    expect(bootstrapState.pendingSegments).toEqual([]);
  });

  it('does not report a chunk as successful when MP4Box reports an error after readiness', async () => {
    const bootstrapState = state();
    const { handle, posts } = harness([bootstrapState]);
    await bootstrap(handle);
    posts.length = 0;

    bootstrapState.mp4file.onError = () => {
      reportTerminalError(bootstrapState);
    };
    bootstrapState.mp4file.appendBuffer.mockImplementation(() => {
      bootstrapState.mp4file.onError('untrusted parser details');
    });

    await handle({
      type: 'TRANSMUX_CHUNK',
      decryptedChunk: new ArrayBuffer(2),
      chunkIndex: 6,
      isLastChunk: false,
    });

    expect(posts.map(({ message }) => message['type'])).toEqual(['ERROR']);
    expect(posts[0]!.message['chunkIndex']).toBe(6);
  });

  it('does not publish bootstrap when MP4Box reports an error from appendBuffer', async () => {
    const bootstrapState = state(undefined, {
      pendingSegments: [{ id: 0, buffer: new ArrayBuffer(3) }],
    });
    bootstrapState.mp4file.onError = () => reportTerminalError(bootstrapState);
    bootstrapState.mp4file.appendBuffer.mockImplementation(() => {
      bootstrapState.mp4file.onError('untrusted bootstrap parser details');
    });
    const { handle, posts } = harness([bootstrapState]);

    await bootstrap(handle);

    expect(posts.map(({ message }) => message['type'])).toEqual(['ERROR']);
    expect(bootstrapState.pendingSegments).toEqual([]);
  });

  it('does not publish a flushed chunk after MP4Box reports a terminal error', async () => {
    const bootstrapState = state();
    const { handle, posts } = harness([bootstrapState]);
    await bootstrap(handle);
    posts.length = 0;
    bootstrapState.pendingSegments.push({ id: 0, buffer: new ArrayBuffer(3) });
    bootstrapState.mp4file.onError = () => reportTerminalError(bootstrapState);
    bootstrapState.mp4file.flush.mockImplementation(() => {
      bootstrapState.mp4file.onError('untrusted flush parser details');
    });

    await handle({
      type: 'TRANSMUX_CHUNK',
      decryptedChunk: new ArrayBuffer(2),
      chunkIndex: 7,
      isLastChunk: true,
    });

    expect(posts.map(({ message }) => message['type'])).toEqual(['ERROR']);
    expect(posts[0]!.message['message']).toBe('MP4_PARSER_ERROR: Failed to parse media data.');
  });

  it('rejects later messages for a parser instance already in the terminal state', async () => {
    const bootstrapState = state();
    const { handle, posts } = harness([bootstrapState]);
    await bootstrap(handle);
    posts.length = 0;
    bootstrapState.terminalError = new Error('MP4_PARSER_ERROR: Failed to parse media data.');
    bootstrapState.mp4file.appendBuffer.mockClear();

    await handle({
      type: 'TRANSMUX_CHUNK',
      decryptedChunk: new ArrayBuffer(2),
      chunkIndex: 8,
      isLastChunk: false,
    });

    expect(posts.map(({ message }) => message['type'])).toEqual(['ERROR']);
    expect(bootstrapState.mp4file.appendBuffer).not.toHaveBeenCalled();
  });

  it('isolates a failed seek candidate from the active parser instance', async () => {
    const bootstrapState = state();
    const seekState = state();
    seekState.mp4file.onError = () => reportTerminalError(seekState);
    seekState.mp4file.appendBuffer.mockImplementation(() => {
      seekState.mp4file.onError('untrusted seek parser details');
    });
    const { handle, posts } = harness([bootstrapState, seekState]);
    await bootstrap(handle);
    posts.length = 0;

    await handle({ type: 'SEEK', time: 5, generation: 21 });
    await handle({
      type: 'TRANSMUX_CHUNK',
      decryptedChunk: new ArrayBuffer(2),
      chunkIndex: 9,
      isLastChunk: false,
    });

    expect(posts.map(({ message }) => message['type'])).toEqual(['ERROR', 'CHUNK_TRANSMUXED']);
    expect(posts[0]!.message['generation']).toBe(21);
    expect(bootstrapState.mp4file.appendBuffer).toHaveBeenCalledTimes(3);
    expect(seekState.mp4file.start).not.toHaveBeenCalled();
  });

  it('reports a missing bootstrap and keeps unknown messages as no-ops', async () => {
    const { handle, posts } = harness([]);
    await handle({
      type: 'TRANSMUX_CHUNK',
      decryptedChunk: new ArrayBuffer(1),
      chunkIndex: 2,
      isLastChunk: false,
    });
    await handle({ type: 'UNKNOWN' });

    expect(posts).toEqual([
      {
        message: {
          type: 'ERROR',
          chunkIndex: 2,
          message: 'Worker was not bootstrapped. Call BOOTSTRAP first.',
        },
        transferables: [],
      },
    ]);
  });

  it('replays only cloned bootstrap buffers for each seek and preserves seek math', async () => {
    const bootstrapState = state();
    const seekState = state();
    const { handle, posts, requestedStartModes } = harness([bootstrapState, seekState]);
    const chunk0 = new ArrayBuffer(4);
    const moovBytes = new ArrayBuffer(3);
    await bootstrap(handle, chunk0, moovBytes);
    posts.length = 0;

    await handle({ type: 'SEEK', time: 18, generation: 7 });

    const replayedChunk = seekState.mp4file.appendBuffer.mock.calls[0][0];
    const replayedMoov = seekState.mp4file.appendBuffer.mock.calls[1][0];
    expect(replayedChunk).not.toBe(chunk0);
    expect(replayedMoov).not.toBe(moovBytes);
    expect(new Uint8Array(replayedChunk)).toEqual(new Uint8Array(chunk0));
    expect(new Uint8Array(replayedMoov)).toEqual(new Uint8Array(moovBytes));
    expect((replayedChunk as any).fileStart).toBe(0);
    expect((replayedMoov as any).fileStart).toBe(99);
    expect(seekState.mp4file.seek).toHaveBeenCalledWith(18, true);
    expect(seekState.mp4file.start).toHaveBeenCalledTimes(1);
    expect(requestedStartModes).toEqual([true, false]);
    expect(posts).toEqual([
      {
        message: {
          type: 'SEEK_COMPLETE',
          chunkIndex: 3,
          resumeTime: 0,
          exactOffset: KASUMI_CHUNK_SIZE * 3 + 7,
          generation: 7,
        },
        transferables: [],
      },
    ]);
  });

  it('does not publish pre-seek segments with the first target chunk', async () => {
    const bootstrapState = state();
    const ready = deferred<void>();
    const seekState = state(ready.promise, {
      initData: [{ id: 0, codecString: 'video/mp4', buffer: new ArrayBuffer(3) }],
    });
    const { handle, posts } = harness([bootstrapState, seekState]);
    await bootstrap(handle);
    posts.length = 0;

    const pendingSeek = handle({ type: 'SEEK', time: 18, generation: 12 });
    const preSeekSegments = [new ArrayBuffer(5), new ArrayBuffer(6), new ArrayBuffer(7)];
    const targetSegment = new ArrayBuffer(7);
    seekState.mp4file.start.mockImplementation(() => {
      seekState.pendingSegments.push({ id: 0, buffer: targetSegment });
    });
    for (const buffer of preSeekSegments) seekState.pendingSegments.push({ id: 0, buffer });

    ready.resolve();
    await pendingSeek;

    expect(seekState.initData).toBeNull();
    await handle({
      type: 'TRANSMUX_CHUNK',
      decryptedChunk: new ArrayBuffer(2),
      chunkIndex: 4,
      isLastChunk: false,
    });

    const chunkMessage = posts.find(({ message }) => message['type'] === 'CHUNK_TRANSMUXED');
    expect(chunkMessage?.message['segments']).toEqual([{ id: 0, buffer: targetSegment }]);
    expect(chunkMessage?.message['segments'][0].buffer).toBe(targetSegment);
    expect(chunkMessage?.transferables).toEqual([targetSegment]);
  });

  it('isolates overlapping seeks when generation one resolves first', async () => {
    const bootstrapState = state();
    const readyA = deferred<void>();
    const readyB = deferred<void>();
    const seekA = state(readyA.promise);
    const seekB = state(readyB.promise);
    seekA.mp4file.seek.mockReturnValue({ offset: KASUMI_CHUNK_SIZE, time: 10 });
    seekB.mp4file.seek.mockReturnValue({ offset: KASUMI_CHUNK_SIZE * 2, time: 20 });
    const { handle, posts } = harness([bootstrapState, seekA, seekB]);
    await bootstrap(handle);
    posts.length = 0;

    const first = handle({ type: 'SEEK', time: 10, generation: 1 });
    const second = handle({ type: 'SEEK', time: 20, generation: 2 });
    readyA.resolve();
    await first;
    expect(seekA.mp4file.seek).not.toHaveBeenCalled();
    expect(seekA.mp4file.start).not.toHaveBeenCalled();
    expect(seekB.mp4file.seek).not.toHaveBeenCalled();
    readyB.resolve();
    await second;

    expect(seekB.mp4file.seek).toHaveBeenCalledWith(20, true);
    expect(seekB.mp4file.start).toHaveBeenCalledTimes(1);
    expect(posts.map(({ message }) => message)).toEqual([
      {
        type: 'SEEK_COMPLETE',
        chunkIndex: 2,
        resumeTime: 20,
        exactOffset: KASUMI_CHUNK_SIZE * 2,
        generation: 2,
      },
    ]);
  });

  it('keeps the newest seek state active when generation two resolves first', async () => {
    const bootstrapState = state();
    const readyA = deferred<void>();
    const readyB = deferred<void>();
    const seekA = state(readyA.promise);
    const seekB = state(readyB.promise);
    const { handle, posts } = harness([bootstrapState, seekA, seekB]);
    await bootstrap(handle);
    posts.length = 0;

    const first = handle({ type: 'SEEK', time: 10, generation: 1 });
    const second = handle({ type: 'SEEK', time: 20, generation: 2 });
    readyB.resolve();
    await second;
    readyA.resolve();
    await first;

    const chunk = new ArrayBuffer(2);
    await handle({
      type: 'TRANSMUX_CHUNK',
      decryptedChunk: chunk,
      chunkIndex: 8,
      isLastChunk: false,
    });
    expect(seekB.mp4file.appendBuffer).toHaveBeenCalledWith(chunk);
    expect(seekA.mp4file.appendBuffer).not.toHaveBeenCalledWith(chunk);
    expect(seekB.mp4file.start).toHaveBeenCalledTimes(1);
    expect(posts.filter(({ message }) => message['type'] === 'SEEK_COMPLETE')).toHaveLength(1);
  });

  it('terminates seek failures with one generation-correlated error', async () => {
    const bootstrapState = state();
    const appendFailure = state();
    appendFailure.mp4file.appendBuffer.mockImplementation(() => {
      throw { message: 'append failed' };
    });
    const { handle, posts } = harness([bootstrapState, appendFailure]);
    await bootstrap(handle);
    posts.length = 0;

    await handle({ type: 'SEEK', time: 5, generation: 11 });

    expect(posts).toEqual([
      {
        message: { type: 'ERROR', chunkIndex: -1, message: TRANSMUX_PARSER_ERROR, generation: 11 },
        transferables: [],
      },
    ]);
  });

  it('terminates seek readiness and seek-operation failures', async () => {
    const bootstrapState = state();
    const rejectedReady = Promise.reject(new Error('ready failed'));
    void rejectedReady.catch(() => undefined);
    const readyFailure = state(rejectedReady);
    const seekFailure = state();
    seekFailure.mp4file.seek.mockImplementation(() => {
      throw new Error('seek failed');
    });
    const { handle, posts } = harness([bootstrapState, readyFailure, seekFailure]);
    await bootstrap(handle);
    posts.length = 0;

    await handle({ type: 'SEEK', time: 5, generation: 12 });
    await handle({ type: 'SEEK', time: 6, generation: 13 });

    expect(posts.map(({ message }) => message)).toEqual([
      { type: 'ERROR', chunkIndex: -1, message: TRANSMUX_PARSER_ERROR, generation: 12 },
      { type: 'ERROR', chunkIndex: -1, message: TRANSMUX_PARSER_ERROR, generation: 13 },
    ]);
  });

  it('does not commit an active state when the winning candidate start fails', async () => {
    const bootstrapState = state();
    const failedCandidate = state();
    failedCandidate.mp4file.start.mockImplementation(() => {
      throw new Error('start failed');
    });
    const { handle, posts } = harness([bootstrapState, failedCandidate]);
    await bootstrap(handle);
    posts.length = 0;

    await handle({ type: 'SEEK', time: 5, generation: 14 });

    expect(posts).toEqual([
      {
        message: { type: 'ERROR', chunkIndex: -1, message: TRANSMUX_PARSER_ERROR, generation: 14 },
        transferables: [],
      },
    ]);
    const chunk = new ArrayBuffer(2);
    await handle({
      type: 'TRANSMUX_CHUNK',
      decryptedChunk: chunk,
      chunkIndex: 2,
      isLastChunk: false,
    });
    expect(bootstrapState.mp4file.appendBuffer).toHaveBeenCalledWith(chunk);
    expect(failedCandidate.mp4file.appendBuffer).not.toHaveBeenCalledWith(chunk);
  });

  it('uses the parser callback as terminal authority and never exposes its source message', async () => {
    const { mp4file, parserState } = realParserState();
    mp4file.onReady({ tracks: [] });
    const posts: PostedMessage[] = [];
    const handle = createTransmuxMessageHandler(
      () => parserState,
      (message, transferables = []) => posts.push({ message, transferables }),
      { createResourceGuard: permissiveGuard },
    );
    await bootstrap(handle);
    posts.length = 0;
    mp4file.appendBuffer.mockImplementation(() =>
      mp4file.onError('private filename, bytes and URL'),
    );

    await handle({
      type: 'TRANSMUX_CHUNK',
      decryptedChunk: new ArrayBuffer(2),
      chunkIndex: 10,
      isLastChunk: false,
    });

    expect(posts).toEqual([
      {
        message: { type: 'ERROR', chunkIndex: 10, message: TRANSMUX_PARSER_ERROR },
        transferables: [],
      },
    ]);
    expect(parserState.terminalError?.message).toBe(TRANSMUX_PARSER_ERROR);

    const callsAfterFailure = mp4file.appendBuffer.mock.calls.length;
    posts.length = 0;
    await handle({
      type: 'TRANSMUX_CHUNK',
      decryptedChunk: new ArrayBuffer(2),
      chunkIndex: 11,
      isLastChunk: false,
    });
    expect(posts).toEqual([
      {
        message: { type: 'ERROR', chunkIndex: 11, message: TRANSMUX_PARSER_ERROR },
        transferables: [],
      },
    ]);
    expect(mp4file.appendBuffer.mock.calls.length).toBe(callsAfterFailure);
    await expect(parserState.readyPromise).resolves.toBeUndefined();
  });

  it('rejects bootstrap and discards segments when the parser callback fails before readiness', async () => {
    const { mp4file, parserState } = realParserState();
    const posts: PostedMessage[] = [];
    const handle = createTransmuxMessageHandler(
      () => parserState,
      (message, transferables = []) => posts.push({ message, transferables }),
      { createResourceGuard: permissiveGuard },
    );
    parserState.pendingSegments.push({ id: 0, buffer: new ArrayBuffer(3) });
    mp4file.appendBuffer.mockImplementation(() =>
      mp4file.onError('private malformed-box information'),
    );

    await bootstrap(handle);

    expect(posts.map(({ message }) => message['type'])).toEqual(['ERROR']);
    expect(posts[0]!.message['message']).toBe(TRANSMUX_PARSER_ERROR);
    expect(parserState.pendingSegments).toEqual([]);
    await expect(parserState.readyPromise).rejects.toThrow(TRANSMUX_PARSER_ERROR);
  });

  it('rejects a flush callback failure without publishing queued segments', async () => {
    const { mp4file, parserState } = realParserState();
    mp4file.onReady({ tracks: [] });
    const posts: PostedMessage[] = [];
    const handle = createTransmuxMessageHandler(
      () => parserState,
      (message, transferables = []) => posts.push({ message, transferables }),
      { createResourceGuard: permissiveGuard },
    );
    await bootstrap(handle);
    posts.length = 0;
    mp4file.onSegment(1, null, new ArrayBuffer(5), 35, false);
    mp4file.flush.mockImplementation(() => mp4file.onError('private flush failure'));

    await handle({
      type: 'TRANSMUX_CHUNK',
      decryptedChunk: new ArrayBuffer(2),
      chunkIndex: 12,
      isLastChunk: true,
    });

    expect(posts).toEqual([
      {
        message: { type: 'ERROR', chunkIndex: 12, message: TRANSMUX_PARSER_ERROR },
        transferables: [],
      },
    ]);
    expect(parserState.pendingSegments).toEqual([]);
  });

  it('observes readiness rejection when callback failure and synchronous append throw coincide', async () => {
    const { mp4file, parserState } = realParserState();
    const posts: PostedMessage[] = [];
    const handle = createTransmuxMessageHandler(
      () => parserState,
      (message, transferables = []) => posts.push({ message, transferables }),
      { createResourceGuard: permissiveGuard },
    );
    mp4file.appendBuffer.mockImplementation(() => {
      mp4file.onError('private asynchronous parser detail');
      throw new Error('private synchronous parser detail');
    });

    await handle({ type: 'BOOTSTRAP', chunk0: new ArrayBuffer(1), moovBytes: null });

    expect(posts[0]!.message).toEqual({
      type: 'ERROR',
      chunkIndex: -1,
      message: TRANSMUX_PARSER_ERROR,
    });
    await expect(parserState.readyPromise).rejects.toThrow(TRANSMUX_PARSER_ERROR);
  });

  it('rejects oversized bootstrap inputs before reaching the parser', async () => {
    const oversizedChunk = state();
    const chunkHarness = harness([oversizedChunk]);
    await chunkHarness.handle({
      type: 'BOOTSTRAP',
      chunk0: new ArrayBuffer(KASUMI_CHUNK_SIZE + 1),
      moovBytes: null,
    });

    expect(chunkHarness.posts).toEqual([
      {
        message: { type: 'ERROR', chunkIndex: -1, message: TRANSMUX_RESOURCE_ERROR },
        transferables: [],
      },
    ]);
    expect(oversizedChunk.mp4file.appendBuffer).not.toHaveBeenCalled();

    const oversizedMoov = state();
    const moovHarness = harness([oversizedMoov]);
    await moovHarness.handle({
      type: 'BOOTSTRAP',
      chunk0: new ArrayBuffer(1),
      moovBytes: new ArrayBuffer(8 * 1024 * 1024 + 1),
    });

    expect(moovHarness.posts[0]!.message['message']).toBe(TRANSMUX_RESOURCE_ERROR);
    expect(oversizedMoov.mp4file.appendBuffer).not.toHaveBeenCalled();
  });

  it('rejects invalid chunk indices without appending them', async () => {
    for (const chunkIndex of [-1, Number.NaN, Number.MAX_SAFE_INTEGER]) {
      const chunkState = state();
      const current = harness([chunkState]);
      await bootstrap(current.handle);
      current.posts.length = 0;
      chunkState.mp4file.appendBuffer.mockClear();

      await current.handle({
        type: 'TRANSMUX_CHUNK',
        decryptedChunk: new ArrayBuffer(2),
        chunkIndex,
        isLastChunk: false,
      });

      expect(current.posts[0]!.message).toEqual({
        type: 'ERROR',
        chunkIndex,
        message: TRANSMUX_STRUCTURE_ERROR,
      });
      expect(chunkState.mp4file.appendBuffer).not.toHaveBeenCalled();
    }
  });

  it('maps guard inspection and finish rejections to public resource errors', async () => {
    for (const reason of ['resource-limit', 'unsupported-structure'] as const) {
      const rejected = state();
      const current = harness([rejected], {
        createResourceGuard: rejectingGuard('inspect', reason),
      });
      await current.handle({
        type: 'BOOTSTRAP',
        chunk0: new ArrayBuffer(1),
        moovBytes: null,
      });

      expect(current.posts[0]!.message['message']).toBe(
        reason === 'resource-limit' ? TRANSMUX_RESOURCE_ERROR : TRANSMUX_STRUCTURE_ERROR,
      );
      expect(rejected.mp4file.appendBuffer).not.toHaveBeenCalled();
    }

    const rejected = state();
    const current = harness([rejected], {
      createResourceGuard: rejectingGuard('finish', 'resource-limit'),
    });
    await bootstrap(current.handle);
    current.posts.length = 0;

    await current.handle({
      type: 'TRANSMUX_CHUNK',
      decryptedChunk: new ArrayBuffer(2),
      chunkIndex: 3,
      isLastChunk: true,
    });

    expect(current.posts[0]!.message).toEqual({
      type: 'ERROR',
      chunkIndex: 3,
      message: TRANSMUX_RESOURCE_ERROR,
    });
    expect(rejected.mp4file.flush).not.toHaveBeenCalled();
  });

  it('rejects a parser whose aggregate usage exceeds the configured budget', async () => {
    const bootstrapState = state();
    const usage = guardUsage();
    usage.estimatedBytes = 100;
    const current = harness([bootstrapState], {
      aggregateBudgetBytes: 50,
      createResourceGuard: () => ({
        usage,
        inspect: () => ({
          decision: 'append',
          complete: true,
          pendingBytes: 0,
          retainedBytes: 0,
          usage,
        }),
        finish: () => ({
          decision: 'append',
          complete: true,
          pendingBytes: 0,
          retainedBytes: 0,
          usage,
        }),
      }),
    });

    await current.handle({
      type: 'BOOTSTRAP',
      chunk0: new ArrayBuffer(1),
      moovBytes: null,
    });

    expect(current.posts[0]!.message).toEqual({
      type: 'ERROR',
      chunkIndex: -1,
      message: TRANSMUX_RESOURCE_ERROR,
    });
    expect(bootstrapState.mp4file.appendBuffer).not.toHaveBeenCalled();
  });

  it('reports a missing bootstrap for seek requests with the generation', async () => {
    const { handle, posts } = harness([]);

    await handle({ type: 'SEEK', time: 5, generation: 31 });

    expect(posts).toEqual([
      {
        message: {
          type: 'ERROR',
          chunkIndex: -1,
          message: 'Worker was not bootstrapped. Call BOOTSTRAP first.',
          generation: 31,
        },
        transferables: [],
      },
    ]);
  });

  it('flushes a final bootstrap without moov and appends no supplemental moov without an offset', async () => {
    const finalState = state();
    const finalHarness = harness([finalState]);
    await finalHarness.handle({
      type: 'BOOTSTRAP',
      chunk0: new ArrayBuffer(1),
      moovBytes: null,
      isLastChunk: true,
    });

    expect(finalState.mp4file.flush).toHaveBeenCalledTimes(1);
    expect(finalHarness.posts[0]!.message['type']).toBe('BOOTSTRAP_COMPLETE');

    const moovState = state();
    const moovHarness = harness([moovState]);
    const moovBytes = new ArrayBuffer(3);
    await moovHarness.handle({
      type: 'BOOTSTRAP',
      chunk0: new ArrayBuffer(1),
      moovBytes,
    });

    expect(moovState.mp4file.appendBuffer).toHaveBeenCalledTimes(1);
    expect(moovState.mp4file.appendBuffer).toHaveBeenCalledWith(expect.any(ArrayBuffer));
    expect(moovState.mp4file.appendBuffer).not.toHaveBeenCalledWith(moovBytes);
  });

  it('replays only chunk zero when bootstrap stored no moov', async () => {
    const bootstrapState = state();
    const seekState = state();
    const current = harness([bootstrapState, seekState]);
    await bootstrap(current.handle, new ArrayBuffer(4), null);
    current.posts.length = 0;

    await current.handle({ type: 'SEEK', time: 2, generation: 41 });

    expect(seekState.mp4file.appendBuffer).toHaveBeenCalledTimes(1);
    expect(seekState.mp4file.seek).toHaveBeenCalledWith(2, true);
    expect(current.posts[0]!.message['type']).toBe('SEEK_COMPLETE');
  });

  it('sanitizes a non-Error thrown while creating the parser state', async () => {
    const posts: PostedMessage[] = [];
    const handle = createTransmuxMessageHandler(
      () => {
        throw 'private constructor details';
      },
      (message, transferables = []) => posts.push({ message, transferables }),
    );

    await handle({ type: 'BOOTSTRAP', chunk0: new ArrayBuffer(1), moovBytes: null });

    expect(posts).toEqual([
      {
        message: { type: 'ERROR', chunkIndex: -1, message: TRANSMUX_PARSER_ERROR },
        transferables: [],
      },
    ]);
  });

  it('uses the default guard and option values when none are supplied', async () => {
    const bootstrapState = state();
    const posts: PostedMessage[] = [];
    const handle = createTransmuxMessageHandler(
      () => bootstrapState,
      (message, transferables = []) => posts.push({ message, transferables }),
    );

    await handle({ type: 'BOOTSTRAP', chunk0: new ArrayBuffer(8), moovBytes: null });

    expect(posts[0]!.message).toEqual({
      type: 'ERROR',
      chunkIndex: -1,
      message: TRANSMUX_STRUCTURE_ERROR,
    });
    expect(bootstrapState.mp4file.appendBuffer).not.toHaveBeenCalled();
  });

  it('classifies standalone moov supplements in every header shape', async () => {
    const shapes: ArrayBuffer[] = [];
    const shortMoov = new ArrayBuffer(8);
    new DataView(shortMoov).setUint32(0, 8);
    new Uint8Array(shortMoov).set(new TextEncoder().encode('moov'), 4);
    shapes.push(shortMoov);

    const wrongType = new ArrayBuffer(8);
    new DataView(wrongType).setUint32(0, 8);
    new Uint8Array(wrongType).set(new TextEncoder().encode('free'), 4);
    shapes.push(wrongType);

    const sizeZero = new ArrayBuffer(8);
    new DataView(sizeZero).setUint32(0, 0);
    new Uint8Array(sizeZero).set(new TextEncoder().encode('moov'), 4);
    shapes.push(sizeZero);

    const extended = new ArrayBuffer(16);
    const extendedView = new DataView(extended);
    extendedView.setUint32(0, 1);
    new Uint8Array(extended).set(new TextEncoder().encode('moov'), 4);
    extendedView.setBigUint64(8, 16n);
    shapes.push(extended);

    const wrongExtended = extended.slice(0);
    new DataView(wrongExtended).setBigUint64(8, 17n);
    shapes.push(wrongExtended);

    for (const moovBytes of shapes) {
      const bootstrapState = state();
      const current = harness([bootstrapState]);
      await current.handle({
        type: 'BOOTSTRAP',
        chunk0: new ArrayBuffer(1),
        moovBytes,
        moovOffset: 99,
      });
      expect(current.posts[0]!.message['type']).toBe('BOOTSTRAP_COMPLETE');
      expect(bootstrapState.mp4file.appendBuffer).toHaveBeenCalledTimes(2);
    }
  });

  it('rejects aggregate retained metadata above the safety cap', async () => {
    const bootstrapState = state();
    const usage = guardUsage();
    const current = harness([bootstrapState], {
      createResourceGuard: () => ({
        usage,
        inspect: () => ({
          decision: 'append',
          complete: true,
          pendingBytes: 0,
          retainedBytes: 32 * 1024 * 1024 + 1,
          usage,
        }),
        finish: () => ({
          decision: 'append',
          complete: true,
          pendingBytes: 0,
          retainedBytes: 0,
          usage,
        }),
      }),
    });

    await current.handle({
      type: 'BOOTSTRAP',
      chunk0: new ArrayBuffer(1),
      moovBytes: null,
    });

    expect(current.posts[0]!.message).toEqual({
      type: 'ERROR',
      chunkIndex: -1,
      message: TRANSMUX_RESOURCE_ERROR,
    });
    expect(bootstrapState.mp4file.appendBuffer).not.toHaveBeenCalled();
  });

  it('rejects aggregate accounting that overflows the safe integer range', async () => {
    const usage = guardUsage();
    usage.estimatedBytes = Number.MAX_SAFE_INTEGER;
    const current = harness([state(), state()], {
      aggregateBudgetBytes: Number.MAX_SAFE_INTEGER,
      createResourceGuard: () => ({
        usage,
        inspect: () => ({
          decision: 'append',
          complete: true,
          pendingBytes: 0,
          retainedBytes: 0,
          usage,
        }),
        finish: () => ({
          decision: 'append',
          complete: true,
          pendingBytes: 0,
          retainedBytes: 0,
          usage,
        }),
      }),
    });
    await bootstrap(current.handle);
    current.posts.length = 0;

    await current.handle({ type: 'SEEK', time: 1, generation: 51 });

    expect(current.posts[0]!.message).toEqual({
      type: 'ERROR',
      chunkIndex: -1,
      message: TRANSMUX_RESOURCE_ERROR,
      generation: 51,
    });
  });

  it('prefers the sanitized terminal parser error when readiness rejects', async () => {
    const privateRejection = Promise.reject(new Error('private ready failure'));
    void privateRejection.catch(() => undefined);
    const bootstrapState = state(privateRejection);
    bootstrapState.terminalError = new Error(TRANSMUX_PARSER_ERROR);
    const current = harness([bootstrapState]);

    await current.handle({
      type: 'BOOTSTRAP',
      chunk0: new ArrayBuffer(1),
      moovBytes: null,
    });

    expect(current.posts[0]!.message).toEqual({
      type: 'ERROR',
      chunkIndex: -1,
      message: TRANSMUX_PARSER_ERROR,
    });
  });
});
