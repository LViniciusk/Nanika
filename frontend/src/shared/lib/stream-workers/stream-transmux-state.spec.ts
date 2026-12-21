import { describe, expect, it, vi } from 'vitest';
import { createTransmuxState, TRANSMUX_PARSER_ERROR } from './stream-transmux-state';

describe('stream-transmux parser state', () => {
  function parser(): any {
    const mp4file = {
      appendBuffer: vi.fn(),
      flush: vi.fn(),
      start: vi.fn(),
      seek: vi.fn(),
      setSegmentOptions: vi.fn(),
      initializeSegmentation: vi.fn(),
      releaseUsedSamples: vi.fn(),
    };
    mp4file.initializeSegmentation.mockReturnValue({ buffer: new ArrayBuffer(1) });
    mp4file.seek.mockReturnValue({ offset: 0, time: 0 });
    return mp4file;
  }

  it('settles readiness once and removes both settlement callbacks after success', async () => {
    const mp4file = parser();
    const state = createTransmuxState(mp4file);

    mp4file.onReady({ tracks: [] });
    await expect(state.readyPromise).resolves.toBeUndefined();
    expect(state.resolveReady).toBeNull();
    expect(state.rejectReady).toBeNull();

    mp4file.onError('private media parser details');
    expect(state.terminalError?.message).toBe(TRANSMUX_PARSER_ERROR);
    await expect(state.readyPromise).resolves.toBeUndefined();
  });

  it('keeps the first sanitized terminal error and rejects pending readiness', async () => {
    const mp4file = parser();
    const state = createTransmuxState(mp4file);
    const readyPromise = state.readyPromise;
    const pendingSegment = { id: 0, buffer: new ArrayBuffer(2) };
    state.pendingSegments.push(pendingSegment);

    mp4file.onError('secret filename, payload and provider URL');
    const firstError = state.terminalError;
    mp4file.onError('a different parser error containing private bytes');

    expect(firstError?.message).toBe(TRANSMUX_PARSER_ERROR);
    expect(state.terminalError).toBe(firstError);
    expect(state.pendingSegments).toEqual([]);
    expect(state.resolveReady).toBeNull();
    expect(state.rejectReady).toBeNull();
    await expect(readyPromise).rejects.toThrow(TRANSMUX_PARSER_ERROR);
  });

  it('ignores late settlement after the state has already resolved or failed', async () => {
    const resolvedParser = parser();
    const resolvedState = createTransmuxState(resolvedParser);
    const lateReject = resolvedState.rejectReady!;
    resolvedParser.onReady({ tracks: [] });
    await expect(resolvedState.readyPromise).resolves.toBeUndefined();
    lateReject(new Error('late rejection'));
    await expect(resolvedState.readyPromise).resolves.toBeUndefined();

    const failedParser = parser();
    const failedState = createTransmuxState(failedParser);
    const lateResolve = failedState.resolveReady!;
    failedParser.onError('parser failed');
    lateResolve();
    await expect(failedState.readyPromise).rejects.toThrow(TRANSMUX_PARSER_ERROR);
    expect(failedState.resolveReady).toBeNull();
    expect(failedState.rejectReady).toBeNull();
  });

  it('turns a throwing onReady callback into a terminal parser error', async () => {
    const mp4file = parser();
    mp4file.initializeSegmentation.mockImplementation(() => {
      throw new Error('private segmentation details');
    });
    const state = createTransmuxState(mp4file);

    mp4file.onReady({ tracks: [] });

    expect(state.terminalError?.message).toBe(TRANSMUX_PARSER_ERROR);
    expect(state.initData).toBeNull();
    expect(state.resolveReady).toBeNull();
    expect(state.rejectReady).toBeNull();
    await expect(state.readyPromise).rejects.toThrow(TRANSMUX_PARSER_ERROR);
  });

  it('turns a throwing onSegment callback into a terminal parser error', async () => {
    const mp4file = parser();
    mp4file.releaseUsedSamples.mockImplementation(() => {
      throw new Error('private release details');
    });
    const state = createTransmuxState(mp4file);
    state.pendingSegments.push({ id: 0, buffer: new ArrayBuffer(1) });

    mp4file.onSegment(1, null, new ArrayBuffer(4), 35, false);

    expect(state.terminalError?.message).toBe(TRANSMUX_PARSER_ERROR);
    expect(state.pendingSegments).toEqual([]);
    expect(state.resolveReady).toBeNull();
    expect(state.rejectReady).toBeNull();
    await expect(state.readyPromise).rejects.toThrow(TRANSMUX_PARSER_ERROR);
  });

  it('ignores late parser callbacks after terminal failure', async () => {
    const mp4file = parser();
    const state = createTransmuxState(mp4file);
    mp4file.onError('parser failed');

    mp4file.onReady({
      duration: 900,
      timescale: 30,
      tracks: [{ id: 1, codec: 'avc1.late' }],
    });
    mp4file.onSegment(1, null, new ArrayBuffer(4), 35, false);

    expect(state.initData).toBeNull();
    expect(state.pendingSegments).toEqual([]);
    expect(mp4file.setSegmentOptions).not.toHaveBeenCalled();
    expect(mp4file.initializeSegmentation).not.toHaveBeenCalled();
    expect(mp4file.start).not.toHaveBeenCalled();
    expect(mp4file.releaseUsedSamples).not.toHaveBeenCalled();
    await expect(state.readyPromise).rejects.toThrow(TRANSMUX_PARSER_ERROR);
  });
});
