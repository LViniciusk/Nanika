import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createApiClient, ApiError, type ApiSessionContext } from './api-client';
import { appConfig } from '@/shared/config/app-config';

describe('ApiClient', () => {
  const BASE_API_URL = 'http://localhost:8080';
  const UPLOAD_API_URL = 'http://localhost:8080';
  let mockFetch: ReturnType<typeof vi.fn>;
  let tokenGetter: ReturnType<typeof vi.fn<() => string | null>>;
  let onUnauthorized: ReturnType<typeof vi.fn<(context?: ApiSessionContext) => void>>;

  beforeEach(() => {
    mockFetch = vi.fn();
    tokenGetter = vi.fn<() => string | null>().mockReturnValue('mock-jwt-token');
    onUnauthorized = vi.fn();
  });

  const getClient = () =>
    createApiClient({
      apiBaseUrl: BASE_API_URL,
      uploadApiUrl: UPLOAD_API_URL,
      getToken: tokenGetter,
      onUnauthorized,
      fetchFn: mockFetch as unknown as typeof fetch,
    });

  it('attaches Bearer token to requests within configured base URL', async () => {
    const client = getClient();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const res = await client.get('/api/test');

    expect(res).toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledOnce();
    const firstCall = mockFetch.mock.calls[0];
    expect(firstCall).toBeDefined();
    const [url, init] = firstCall!;
    expect(url.toString()).toBe('http://localhost:8080/api/test');
    expect(init.headers.get('Authorization')).toBe('Bearer mock-jwt-token');
  });

  it('attaches Bearer token to requests within configured upload authority', async () => {
    const client = createApiClient({
      apiBaseUrl: 'http://localhost:8080/api',
      uploadApiUrl: 'http://localhost:9090/upload',
      getToken: tokenGetter,
      onUnauthorized,
      fetchFn: mockFetch as unknown as typeof fetch,
    });
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await client.get('http://localhost:9090/upload/files/1/chunks', { withCredentials: true });

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url.toString()).toBe('http://localhost:9090/upload/files/1/chunks');
    expect(init.headers.get('Authorization')).toBe('Bearer mock-jwt-token');
    expect(init.credentials).toBe('include');
  });

  it('uses the instance upload authority after the API client has been created', async () => {
    const initialUpload = appConfig.uploadApiUrl;
    const client = createApiClient({
      getToken: tokenGetter,
      fetchFn: mockFetch as unknown as typeof fetch,
    });
    try {
      appConfig.uploadApiUrl = 'https://uploads.example.test/backend';
      mockFetch.mockImplementation(() => Promise.resolve(new Response(null, { status: 204 })));
      await client.get('https://uploads.example.test/backend/files/1/chunks', {
        withCredentials: true,
      });
      await client.get('https://uploads.example.test/other', { withCredentials: true });
      expect(mockFetch.mock.calls[0]?.[1].headers.get('Authorization')).toBe(
        'Bearer mock-jwt-token',
      );
      expect(mockFetch.mock.calls[1]?.[1].headers.has('Authorization')).toBe(false);
    } finally {
      appConfig.uploadApiUrl = initialUpload;
    }
  });

  it('keeps the upload API session-authoritative for a 401', async () => {
    const client = createApiClient({
      apiBaseUrl: 'http://localhost:8080/api',
      uploadApiUrl: 'http://localhost:9090/upload',
      getToken: tokenGetter,
      onUnauthorized,
      fetchFn: mockFetch as unknown as typeof fetch,
    });
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(client.get('http://localhost:9090/upload/files/1/chunks')).rejects.toThrow(
      ApiError,
    );
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  it('does NOT attach Bearer token to external or lookalike URLs', async () => {
    const client = getClient();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await client.get('http://localhost:8080-evil.com/data');

    const init = mockFetch.mock.calls[0]?.[1];
    expect(init?.headers.get('Authorization')).toBeNull();
  });

  it('does NOT attach Bearer token if token is null', async () => {
    tokenGetter.mockReturnValue(null);
    const client = getClient();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await client.get('/public');

    const init = mockFetch.mock.calls[0]?.[1];
    expect(init?.headers.get('Authorization')).toBeNull();
  });

  it('preserves caller-supplied Authorization header', async () => {
    const client = getClient();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await client.get('/custom', {
      headers: { Authorization: 'Custom external-token' },
    });

    const init = mockFetch.mock.calls[0]?.[1];
    expect(init?.headers.get('Authorization')).toBe('Custom external-token');
  });

  it('includes credentials only for trusted authority requests that require cookies', async () => {
    const client = getClient();
    mockFetch.mockImplementation(
      () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    // Trusted with credentials
    await client.get('/api/auth/refresh', { withCredentials: true });
    expect(mockFetch.mock.calls[0]?.[1]?.credentials).toBe('include');

    // Trusted without credentials: MUST be omit (never send cookies unnecessarily)
    await client.get('/api/data', { withCredentials: false });
    expect(mockFetch.mock.calls[1]?.[1]?.credentials).toBe('omit');

    // External URL with credentials requested: MUST be omit
    await client.get('https://accounts.google.com/oauth', { withCredentials: true });
    expect(mockFetch.mock.calls[2]?.[1]?.credentials).toBe('omit');
  });

  it('calls onUnauthorized for 401 on trusted backend unless bypassLogout is true', async () => {
    const client = getClient();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Token expired' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(client.get('/protected')).rejects.toThrow(ApiError);
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  it('passes captured session context to onUnauthorized when 401 occurs', async () => {
    const currentGen = 1;
    const currentTok = 'tok-1';
    const client = createApiClient({
      apiBaseUrl: BASE_API_URL,
      uploadApiUrl: UPLOAD_API_URL,
      getSessionContext: () => ({ generation: currentGen, token: currentTok }),
      onUnauthorized,
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(client.get('/protected')).rejects.toThrow(ApiError);
    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(onUnauthorized).toHaveBeenCalledWith({ generation: 1, token: 'tok-1' });
  });

  it('does NOT call onUnauthorized for 401 when bypassLogout is true (e.g. refresh)', async () => {
    const client = getClient();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'No session' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(client.get('/api/auth/refresh', { bypassLogout: true })).rejects.toThrow(ApiError);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('does NOT call onUnauthorized for 401 from external origins', async () => {
    const client = getClient();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'OAuth invalid' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(client.get('https://api.external.com/status')).rejects.toThrow(ApiError);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('propagates AbortSignal to fetch', async () => {
    const client = getClient();
    const controller = new AbortController();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await client.get('/aborted', { signal: controller.signal });

    const init = mockFetch.mock.calls[0]?.[1];
    expect(init?.signal).toBe(controller.signal);
  });

  it('serializes JSON request bodies and sets application/json header', async () => {
    const client = getClient();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ token: 'abc' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const result = await client.post('/login', { username: 'test', password: '123' });

    expect(result).toEqual({ token: 'abc' });
    const init = mockFetch.mock.calls[0]?.[1];
    expect(init?.method).toBe('POST');
    expect(init?.headers.get('Content-Type')).toBe('application/json');
    expect(init?.body).toBe(JSON.stringify({ username: 'test', password: '123' }));
  });

  it('enforces redirect: error on Nanika requests and prevents caller override', async () => {
    const client = getClient();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    // Caller attempts to pass redirect: 'follow'
    await client.get('/api/secure-data', { redirect: 'follow' });

    const init = mockFetch.mock.calls[0]?.[1];
    expect(init?.redirect).toBe('error');
  });

  it('preserves caller redirect policy on external requests without attaching Nanika credentials', async () => {
    const client = getClient();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ external: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await client.get('https://external-service.example.com/oauth', {
      redirect: 'manual',
      headers: { 'X-Custom-Client': 'Test' },
    });

    const init = mockFetch.mock.calls[0]?.[1];
    expect(init?.redirect).toBe('manual');
    expect(init?.headers.get('Authorization')).toBeNull();
    expect(init?.headers.get('X-Custom-Client')).toBe('Test');
    expect(init?.credentials).toBe('omit');
  });

  it('omits credentials on same-origin paths outside authorized base URL and prevents caller override', async () => {
    const client = createApiClient({
      apiBaseUrl: 'http://localhost:8080/backend',
      uploadApiUrl: 'http://localhost:8080/backend/upload',
      fetchFn: mockFetch as unknown as typeof fetch,
      getToken: tokenGetter,
    });

    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    // Request to same origin (http://localhost:8080) but outside /backend
    // Caller also attempts to force credentials: 'include'
    await client.get('http://localhost:8080/unauthorized-path', {
      withCredentials: true,
      credentials: 'include' as RequestCredentials,
    });

    const init = mockFetch.mock.calls[0]?.[1];
    expect(init?.credentials).toBe('omit');
    expect(init?.headers.get('Authorization')).toBeNull();
  });

  it('omits credentials on lookalike origins and prevents caller override', async () => {
    const client = getClient();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await client.get('http://localhost:8080-evil.com/login', {
      withCredentials: true,
      credentials: 'include' as RequestCredentials,
    });

    const init = mockFetch.mock.calls[0]?.[1];
    expect(init?.credentials).toBe('omit');
    expect(init?.headers.get('Authorization')).toBeNull();
  });

  it('blocks redirects to untrusted origins when authenticated', async () => {
    const client = getClient();
    // Simulate a redirected response whose destination URL is external
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      redirected: true,
      url: 'https://attacker.example.com/stolen',
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({}),
      text: async () => '',
    });

    await expect(client.get('/protected-redirect')).rejects.toThrow(
      'Unauthorized redirect destination',
    );
  });

  describe('development and production authority enforcement (/backend base)', () => {
    const origin = 'http://localhost:5173';

    it('attaches Bearer token, enforces redirect: error, and allows credentials: include for valid /backend URLs', async () => {
      const client = createApiClient({
        apiBaseUrl: '/backend',
        uploadApiUrl: '/backend/upload',
        fetchFn: mockFetch as unknown as typeof fetch,
        getToken: tokenGetter,
      });

      mockFetch.mockImplementation(
        () =>
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      );

      // Valid: /backend/login via relative /login
      await client.post('/login', { username: 'user' }, { withCredentials: true });
      let call = mockFetch.mock.calls[0];
      expect(call?.[0]).toBe('/backend/login');
      expect(call?.[1]?.headers.get('Authorization')).toBe('Bearer mock-jwt-token');
      expect(call?.[1]?.credentials).toBe('include');
      expect(call?.[1]?.redirect).toBe('error');

      // Valid: explicit /backend/login
      await client.post('/backend/login', { username: 'user' }, { withCredentials: true });
      call = mockFetch.mock.calls[1];
      expect(call?.[0]).toBe('/backend/login');
      expect(call?.[1]?.headers.get('Authorization')).toBe('Bearer mock-jwt-token');
      expect(call?.[1]?.credentials).toBe('include');

      // Valid: /backend/api/auth/refresh
      await client.get('/api/auth/refresh', { withCredentials: true });
      call = mockFetch.mock.calls[2];
      expect(call?.[0]).toBe('/backend/api/auth/refresh');
      expect(call?.[1]?.headers.get('Authorization')).toBe('Bearer mock-jwt-token');
      expect(call?.[1]?.credentials).toBe('include');
    });

    it('strictly omits Bearer and cookies for invalid, lookalike, or arbitrary paths outside /backend', async () => {
      const client = createApiClient({
        apiBaseUrl: '/backend',
        uploadApiUrl: '/backend/upload',
        fetchFn: mockFetch as unknown as typeof fetch,
        getToken: tokenGetter,
        onUnauthorized,
      });

      mockFetch.mockImplementation(
        () =>
          new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      );

      const invalidUrls = [
        `${origin}/login`,
        `${origin}/api/auth/refresh`,
        `${origin}/backend-evil`,
        `${origin}/dashboard`,
        'https://external.com/backend/login',
      ];

      for (const url of invalidUrls) {
        mockFetch.mockClear();
        await client.get(url, {
          withCredentials: true,
          credentials: 'include' as RequestCredentials,
        });
        const call = mockFetch.mock.calls[0];
        expect(call?.[1]?.headers.get('Authorization')).toBeNull();
        expect(call?.[1]?.credentials).toBe('omit');
        expect(call?.[1]?.redirect).not.toBe('error');
      }
    });

    it('does not trigger onUnauthorized for 401 on unauthorized paths outside /backend', async () => {
      const client = createApiClient({
        apiBaseUrl: '/backend',
        uploadApiUrl: '/backend/upload',
        fetchFn: mockFetch as unknown as typeof fetch,
        getToken: tokenGetter,
        onUnauthorized,
      });

      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await expect(client.get(`${origin}/login`)).rejects.toThrow(ApiError);
      expect(onUnauthorized).not.toHaveBeenCalled();
    });

    it('supports Uint8Array bodies and binary responseType options', async () => {
      const client = getClient();
      const payload = new Uint8Array([1, 2, 3]);
      mockFetch
        .mockResolvedValueOnce(new Response(new Uint8Array([4, 5]), { status: 200 }))
        .mockResolvedValueOnce(new Response(new Uint8Array([6, 7]), { status: 200 }));

      const blobRes = await client.post<Blob>('/upload/chunk', payload, {
        responseType: 'blob',
      });
      const bufRes = await client.get<ArrayBuffer>('/files/1/range', {
        responseType: 'arrayBuffer',
      });

      expect(mockFetch.mock.calls[0]?.[1]?.body).toBe(payload);
      expect(mockFetch.mock.calls[0]?.[1]?.headers.get('Content-Type')).toBeNull();
      expect(blobRes.size).toBe(2);
      expect(typeof blobRes.arrayBuffer).toBe('function');
      expect(bufRes.byteLength).toBe(2);
    });

    it('exempts /share/ and /pubshare from 401 logout and 403 vault lock, while locking on authenticated 403', async () => {
      const onForbidden = vi.fn();
      const client = createApiClient({
        apiBaseUrl: '/backend',
        uploadApiUrl: '/backend/upload',
        fetchFn: mockFetch as unknown as typeof fetch,
        getToken: tokenGetter,
        onUnauthorized,
        onForbidden,
      });

      mockFetch
        .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 401 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 403 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 403 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 403 }));

      await expect(client.get('/share/abc')).rejects.toThrow(ApiError);
      await expect(client.get('/pubshare/items')).rejects.toThrow(ApiError);
      await expect(client.post('/login', {})).rejects.toThrow(ApiError);
      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(onForbidden).not.toHaveBeenCalled();

      await expect(client.get('/tree')).rejects.toThrow(ApiError);
      expect(onForbidden).toHaveBeenCalledOnce();
    });

    it('retries once on 401 when refreshAuth supplies a new token and falls back to onUnauthorized if retry fails', async () => {
      let currentToken: string | null = 'expired-jwt';
      const refreshAuth = vi.fn(async () => {
        currentToken = 'fresh-jwt';
        return 'fresh-jwt';
      });
      const client = createApiClient({
        apiBaseUrl: '/backend',
        uploadApiUrl: '/backend/upload',
        fetchFn: mockFetch as unknown as typeof fetch,
        getToken: () => currentToken,
        getSessionContext: () => ({ generation: 1, token: currentToken }),
        refreshAuth,
        onUnauthorized,
      });

      mockFetch
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: 'expired' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );

      const res = await client.get<{ ok: boolean }>('/tree');
      expect(res).toEqual({ ok: true });
      expect(refreshAuth).toHaveBeenCalledOnce();
      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(mockFetch).toHaveBeenCalledTimes(2);
      const retryHeaders = mockFetch.mock.calls[1]?.[1]?.headers as Headers;
      expect(retryHeaders.get('Authorization')).toBe('Bearer fresh-jwt');

      // Now simulate second 401 even after refresh
      mockFetch
        .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'expired' }), { status: 401 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: 'still bad' }), { status: 401 }),
        );

      await expect(client.get('/tree')).rejects.toThrow(ApiError);
      expect(refreshAuth).toHaveBeenCalledTimes(2);
      expect(onUnauthorized).toHaveBeenCalledWith({ generation: 1, token: 'fresh-jwt' });
    });
  });
});
