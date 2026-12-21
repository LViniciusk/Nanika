import { it, expect, vi } from 'vitest';
import { appConfig } from '@/shared/config/app-config';
import { VideoStreamService } from './video-stream';

it.each(['public', 'self-hosted'] as const)(
  'selects the Google share fallback permitted in %s',
  async (mode) => {
    const initialMode = appConfig.deploymentMode;
    appConfig.deploymentMode = mode;
    const googleUrl = 'https://www.googleapis.com/drive/v3/files/demo?alt=media';
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(
        new Response('abc', {
          status: 206,
          headers: { 'Content-Length': '3', 'Content-Range': 'bytes 0-2/9' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const player = new VideoStreamService();
      const load = player['fetchRange'](
        0,
        0,
        2,
        new AbortController(),
        { gdriveUrl: googleUrl, gdriveToken: null },
        'shared',
      );
      if (mode === 'self-hosted') {
        expect((await load).size).toBe(3);
        expect(fetchMock.mock.calls[1]?.[0]).toBe(`${appConfig.apiUrl}/share/shared/download`);
      } else {
        await expect(load).rejects.toThrow('HTTP 403');
        expect(fetchMock).toHaveBeenCalledTimes(1);
      }
      expect(fetchMock.mock.calls[0]?.[0]).toBe(googleUrl);
    } finally {
      appConfig.deploymentMode = initialMode;
      vi.unstubAllGlobals();
    }
  },
);
