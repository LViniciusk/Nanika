import { afterEach, describe, expect, it, vi } from 'vitest';
import { beginShareOpening, openShareMetadata } from './share-opening';

const fragment = '#' + 'x'.repeat(43);
function setup() {
  const request = vi.fn().mockImplementation(async () => new Response(null, { status: 401 }));
  vi.stubGlobal('fetch', request);
  return request;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('initial share metadata', () => {
  it('issues a single anonymous GET per valid navigation and excludes the fragment', async () => {
    const request = setup();
    const meta = {};
    for (const hash of ['', '#bad', fragment + '!']) beginShareOpening(meta, 'one', hash);
    beginShareOpening(meta, '..', fragment);
    expect(request).not.toHaveBeenCalled();
    beginShareOpening(meta, 'one', fragment);
    beginShareOpening(meta, 'one', fragment);
    expect(request).toHaveBeenCalledOnce();
    const first = openShareMetadata(meta, 'one', {});
    expect((await first.response).status).toBe(401);
    first.cleanup();
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith('/backend/share/one', {
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: {},
      signal: expect.any(AbortSignal),
    });
    openShareMetadata(meta, 'one', {}).cleanup();
    openShareMetadata({}, 'one', {}).cleanup();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('drops the initial promise on a password attempt or link change and forwards abort', () => {
    const request = setup();
    const meta = {};
    beginShareOpening(meta, 'first', fragment);
    const retry = openShareMetadata(meta, 'first', { 'X-Share-Password-UTF8': 'example' });
    expect(request.mock.calls[0]![1].signal.aborted).toBe(true);
    expect(request.mock.calls[1]![1].headers).toEqual({ 'X-Share-Password-UTF8': 'example' });
    retry.controller.abort();
    expect(request.mock.calls[1]![1].signal.aborted).toBe(true);
    retry.cleanup();
    beginShareOpening(meta, 'first', fragment);
    openShareMetadata(meta, 'second', {}).cleanup();
    expect(request.mock.calls[2]![1].signal.aborted).toBe(true);
    expect(request.mock.calls[3]![0]).toBe('/backend/share/second');
  });

  it('bounds abandoned requests and hands off early failures without retrying implicitly', async () => {
    vi.useFakeTimers();
    const request = setup();
    beginShareOpening({}, 'unused', fragment);
    vi.advanceTimersByTime(30000);
    expect(request.mock.calls[0]![1].signal.aborted).toBe(true);
    const meta = {};
    request.mockRejectedValueOnce(new Error('offline'));
    beginShareOpening(meta, 'first', fragment);
    await vi.advanceTimersByTimeAsync(1);
    const first = openShareMetadata(meta, 'first', {});
    await expect(first.response).rejects.toThrow('offline');
    expect(request).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
