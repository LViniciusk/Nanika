import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getAppConfig } from './app-config';
import { resolveDeploymentCapabilities } from './deployment-capabilities';

describe('appConfig', () => {
  const originalEnv = { ...import.meta.env };

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock('@deployment-manifest');
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    import.meta.env.VITE_API_URL = originalEnv.VITE_API_URL;
    import.meta.env.VITE_UPLOAD_API_URL = originalEnv.VITE_UPLOAD_API_URL;
    import.meta.env.VITE_GOOGLE_CLIENT_ID = originalEnv.VITE_GOOGLE_CLIENT_ID;
    import.meta.env.VITE_VIDEO_CONVERSION_SETTINGS_ENABLED =
      originalEnv.VITE_VIDEO_CONVERSION_SETTINGS_ENABLED;
  });

  it('defaults apiUrl to /backend when VITE_API_URL is undefined, empty, or root', () => {
    delete import.meta.env.VITE_API_URL;
    const config1 = getAppConfig();
    expect(config1.apiUrl).toBe('/backend');

    import.meta.env.VITE_API_URL = '';
    const config2 = getAppConfig();
    expect(config2.apiUrl).toBe('/backend');

    import.meta.env.VITE_API_URL = '   ';
    const config3 = getAppConfig();
    expect(config3.apiUrl).toBe('/backend');

    import.meta.env.VITE_API_URL = '/';
    const config4 = getAppConfig();
    expect(config4.apiUrl).toBe('/backend');
  });

  it('uses configured VITE_API_URL when non-empty, trimming whitespace', () => {
    import.meta.env.VITE_API_URL = 'https://api.example.com ';
    const config = getAppConfig();
    expect(config.apiUrl).toBe('https://api.example.com');
  });

  it('waits for the configured upload origin in development', () => {
    delete import.meta.env.VITE_API_URL;
    delete import.meta.env.VITE_UPLOAD_API_URL;
    const config = getAppConfig();
    expect(config.uploadApiUrl).toBeNull();
  });

  it.each(['self-hosted', 'public'] as const)(
    'requires a runtime upload origin in a production %s build',
    async (mode) => {
      vi.stubEnv('PROD', true);
      vi.stubEnv('VITE_API_URL', 'https://instance.example.test/backend');
      vi.stubEnv('VITE_UPLOAD_API_URL', undefined);
      vi.doMock('@deployment-manifest', () => ({
        deploymentManifest: {
          mode,
          capabilities: resolveDeploymentCapabilities(mode),
          extraRoutes: [],
        },
      }));
      const { getAppConfig: productionConfig } = await import('./app-config');
      expect(productionConfig().uploadApiUrl).toBeNull();
    },
  );

  it('ignores an upload origin passed at build time', () => {
    delete import.meta.env.VITE_API_URL;
    import.meta.env.VITE_UPLOAD_API_URL = 'https://custom-upload.example.com ';
    const config = getAppConfig();
    expect(config.uploadApiUrl).toBeNull();
  });

  it('treats literal undefined/null strings as empty URLs', () => {
    import.meta.env.VITE_API_URL = 'undefined';
    import.meta.env.VITE_UPLOAD_API_URL = 'null';
    const config = getAppConfig();
    expect(config.apiUrl).toBe('/backend');
    expect(config.uploadApiUrl).toBeNull();
  });

  it.each(['public', 'self-hosted'] as const)(
    'loads the instance Google client in %s',
    async (mode) => {
      vi.stubEnv('VITE_API_URL', undefined);
      vi.stubEnv('VITE_GOOGLE_CLIENT_ID', 'ignored-build-client-id');
      vi.doMock('@deployment-manifest', () => ({
        deploymentManifest: {
          mode,
          capabilities: resolveDeploymentCapabilities(mode),
          extraRoutes: [],
        },
      }));
      const fetchConfig = vi.fn().mockResolvedValue(
        Response.json({
          client_id: 'instance-client-id',
          upload_origin: 'https://uploads.example.test:8443/',
          pubshare_enabled: false,
        }),
      );
      vi.stubGlobal('fetch', fetchConfig);
      const { appConfig, loadGoogleClientId, getUploadApiUrl } = await import('./app-config');

      expect(appConfig.googleClientId).toBeNull();
      expect(appConfig.pubshareEnabled).toBe(false);
      await expect(
        Promise.all([loadGoogleClientId(), loadGoogleClientId(), getUploadApiUrl()]),
      ).resolves.toEqual([
        'instance-client-id',
        'instance-client-id',
        'https://uploads.example.test:8443/backend',
      ]);
      expect(appConfig.googleClientId).toBe('instance-client-id');
      expect(appConfig.uploadApiUrl).toBe('https://uploads.example.test:8443/backend');
      expect(appConfig.pubshareEnabled).toBe(false);
      expect(fetchConfig).toHaveBeenCalledExactlyOnceWith('/backend/api/config', {
        mode: 'same-origin',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: expect.any(AbortSignal),
      });
    },
  );

  it('blocks upload when runtime config is unavailable or has no valid upload origin', async () => {
    const fetchConfig = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ client_id: 'client' }))
      .mockResolvedValueOnce(Response.json({ client_id: 'client', upload_origin: null }))
      .mockResolvedValueOnce(Response.json({ client_id: 'client', upload_origin: '' }))
      .mockResolvedValueOnce(
        Response.json({ client_id: 'client', upload_origin: 'https://user@uploads.test/api' }),
      )
      .mockResolvedValueOnce(
        Response.json({
          client_id: null,
          upload_origin: 'https://uploads.test',
          pubshare_enabled: true,
        }),
      );
    vi.stubGlobal('fetch', fetchConfig);
    const { appConfig, loadGoogleClientId, getUploadApiUrl } = await import('./app-config');

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(getUploadApiUrl()).rejects.toThrow(
        'A origem de upload da instância está indisponível.',
      );
      expect(appConfig.googleClientId).toBeNull();
      expect(appConfig.uploadApiUrl).toBeNull();
    }
    await expect(getUploadApiUrl()).resolves.toBe('https://uploads.test/backend');
    await expect(loadGoogleClientId()).resolves.toBeNull();
    expect(fetchConfig).toHaveBeenCalledTimes(6);
  });

  it('hides Pubshare and rejects a same-host upload even with a different port', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          client_id: null,
          upload_origin: `https://${location.hostname}:8443`,
          pubshare_enabled: true,
        }),
      ),
    );
    const { appConfig, getUploadApiUrl } = await import('./app-config');
    await expect(getUploadApiUrl()).rejects.toThrow('indisponível');
    expect(appConfig.pubshareEnabled).toBe(false);
  });

  it('keeps video conversion settings disabled by default', () => {
    delete import.meta.env.VITE_VIDEO_CONVERSION_SETTINGS_ENABLED;
    const config = getAppConfig();
    expect(config.videoConversionSettingsEnabled).toBe(false);
  });

  it('enables video conversion settings when flag is true', () => {
    import.meta.env.VITE_VIDEO_CONVERSION_SETTINGS_ENABLED = 'true';
    const config = getAppConfig();
    expect(config.videoConversionSettingsEnabled).toBe(true);
  });
});
