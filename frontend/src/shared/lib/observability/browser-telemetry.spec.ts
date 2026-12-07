import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('browser media telemetry', () => {
  it('sends only bounded media timings after the API advertises collection', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(performance, 'now').mockReturnValue(1_700);

    const { acceptTelemetryCapability, reportMediaTiming } = await import('./browser-telemetry');
    reportMediaTiming('thumbnail', 'private', 'success', 1_000);
    expect(fetchMock).not.toHaveBeenCalled();

    acceptTelemetryCapability(new Response(null, { headers: { 'X-Nanika-Telemetry': '1' } }));
    reportMediaTiming('first_frame', 'shared', 'success', 1_000);
    reportMediaTiming('thumbnail', 'private', 'error', -200_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0]!;
    expect(url).toMatch(/\/telemetry\/browser$/);
    expect(options).toMatchObject({
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
    expect(JSON.parse(options.body)).toEqual({
      signal: 'first_frame',
      view: 'shared',
      outcome: 'success',
      duration_ms: 700,
    });
  });
});
