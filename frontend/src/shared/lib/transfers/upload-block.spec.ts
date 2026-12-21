import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/shared/api/api-client';
import { uploadBlock } from './upload-block';
import { DRIVE_CHUNK_REQUEST_DEADLINE_MS } from './transfer-limits';

describe('uploadBlock', () => {
  afterEach(() => vi.useRealTimers());

  it('retries only the same block and waits for resume on each attempt', async () => {
    vi.useFakeTimers();
    const send = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('connection lost'))
      .mockRejectedValueOnce(new ApiError(502, null))
      .mockResolvedValue(undefined);
    const ready = vi.fn().mockResolvedValue(undefined);
    const result = uploadBlock(send, undefined, ready);
    await vi.runAllTimersAsync();
    await result;
    expect(send).toHaveBeenCalledTimes(3);
    expect(ready).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[0]![0]).not.toBe(send.mock.calls[2]![0]);
  });

  it.each([400, 403, 409, 413, 500, 507])('never retries HTTP %s', async (status) => {
    const send = vi.fn().mockRejectedValue(new ApiError(status, null));
    await expect(uploadBlock(send)).rejects.toMatchObject({ status });
    expect(send).toHaveBeenCalledOnce();
  });

  it('limits retries even if the network stays unavailable', async () => {
    vi.useFakeTimers();
    const send = vi.fn().mockRejectedValue(new ApiError(503, null));
    const result = expect(uploadBlock(send)).rejects.toMatchObject({ status: 503 });
    await vi.runAllTimersAsync();
    await result;
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('releases a timed out request before sending a replacement', async () => {
    vi.useFakeTimers();
    const send = vi
      .fn()
      .mockImplementationOnce(
        (signal: AbortSignal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason));
          }),
      )
      .mockResolvedValue(undefined);
    const result = uploadBlock(send);
    await vi.advanceTimersByTimeAsync(DRIVE_CHUNK_REQUEST_DEADLINE_MS + 251);
    await result;
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('cancels backoff without sending another request', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const send = vi.fn().mockRejectedValue(new TypeError('lost'));
    const result = expect(uploadBlock(send, abort.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    await vi.advanceTimersByTimeAsync(1);
    abort.abort();
    await result;
    expect(send).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
