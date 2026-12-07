import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createAuthSession, parseAndValidateTokenClaims, type AuthSession } from './auth-session';
import { createAuthState } from '@/entities/session/model/auth-state';
import { type ApiClient, ApiError } from '@/shared/api/api-client';
import { type OAuthFlow } from '@/entities/session/lib/oauth-flow';

describe('AuthSession', () => {
  let authState: ReturnType<typeof createAuthState>;
  let apiClientMock: ApiClient;
  let oauthFlowMock: OAuthFlow;
  let session: AuthSession;

  const createJwt = (payload: Record<string, unknown>) => {
    const encoded = btoa(JSON.stringify(payload))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    return `header.${encoded}.signature`;
  };

  beforeEach(() => {
    authState = createAuthState();
    apiClientMock = {
      request: vi.fn(),
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      delete: vi.fn(),
    };
    oauthFlowMock = {
      startGoogleLogin: vi.fn(),
      processOAuthCallback: vi.fn(),
      clearPendingAttempt: vi.fn(),
      stripFragment: vi.fn(),
      captureAndStripOAuthFragment: vi.fn(),
      consumeCapturedOAuthFragment: vi.fn(),
    };

    session = createAuthSession({
      authState,
      apiClient: apiClientMock,
      oauthFlow: oauthFlowMock,
    });
  });

  describe('parseAndValidateTokenClaims', () => {
    it('throws on empty or non-string tokens', () => {
      expect(() => parseAndValidateTokenClaims('')).toThrow(/ausente ou vazio/i);
      expect(() => parseAndValidateTokenClaims(null as unknown as string)).toThrow(
        /ausente ou vazio/i,
      );
    });

    it('throws on tokens with invalid dot segment counts', () => {
      expect(() => parseAndValidateTokenClaims('only-one-part')).toThrow(/exatamente 3 partes/i);
      expect(() => parseAndValidateTokenClaims('part1.part2')).toThrow(/exatamente 3 partes/i);
      expect(() => parseAndValidateTokenClaims('p1.p2.p3.p4')).toThrow(/exatamente 3 partes/i);
      expect(() => parseAndValidateTokenClaims('p1..p3')).toThrow(/exatamente 3 partes/i);
    });

    it('throws on malformed base64url payload', () => {
      expect(() => parseAndValidateTokenClaims('header.@@@invalid@@@.sig')).toThrow(
        /payload base64url/i,
      );
    });

    it('throws on payload that is not valid JSON', () => {
      const invalidJsonB64 = btoa('not-json').replace(/=/g, '');
      expect(() => parseAndValidateTokenClaims(`header.${invalidJsonB64}.sig`)).toThrow(/JSON/i);
    });

    it('throws on payload that is a JSON array or primitive', () => {
      const arrayB64 = btoa(JSON.stringify(['item'])).replace(/=/g, '');
      expect(() => parseAndValidateTokenClaims(`header.${arrayB64}.sig`)).toThrow(/objeto JSON/i);

      const numB64 = btoa(JSON.stringify(12345)).replace(/=/g, '');
      expect(() => parseAndValidateTokenClaims(`header.${numB64}.sig`)).toThrow(/objeto JSON/i);
    });

    it('throws on payload missing email or with empty email', () => {
      const missingEmail = createJwt({ is_vault_initialized: true });
      expect(() => parseAndValidateTokenClaims(missingEmail)).toThrow(/email ausente ou vazio/i);

      const emptyEmail = createJwt({ email: '   ', is_vault_initialized: true });
      expect(() => parseAndValidateTokenClaims(emptyEmail)).toThrow(/email ausente ou vazio/i);
    });

    it('throws on payload missing is_vault_initialized or with non-boolean values', () => {
      const missingInit = createJwt({ email: 'user@nanika.test' });
      expect(() => parseAndValidateTokenClaims(missingInit)).toThrow(/is_vault_initialized/i);

      const numberInit = createJwt({ email: 'user@nanika.test', is_vault_initialized: 1 });
      expect(() => parseAndValidateTokenClaims(numberInit)).toThrow(/is_vault_initialized/i);

      const objectInit = createJwt({
        email: 'user@nanika.test',
        is_vault_initialized: { val: true },
      });
      expect(() => parseAndValidateTokenClaims(objectInit)).toThrow(/is_vault_initialized/i);

      const stringInvalidInit = createJwt({
        email: 'user@nanika.test',
        is_vault_initialized: 'yes',
      });
      expect(() => parseAndValidateTokenClaims(stringInvalidInit)).toThrow(/is_vault_initialized/i);
    });

    it('successfully parses valid token with boolean or boolean-string is_vault_initialized', () => {
      const validBool = createJwt({
        email: 'test@nanika.test',
        name: 'Test',
        picture: 'http://pic',
        is_vault_initialized: true,
      });
      const parsedBool = parseAndValidateTokenClaims(validBool);
      expect(parsedBool.user.email).toBe('test@nanika.test');
      expect(parsedBool.user.name).toBe('Test');
      expect(parsedBool.user.picture).toBe('http://pic');
      expect(parsedBool.isVaultInitialized).toBe(true);

      const validStr = createJwt({
        email: 'test2@nanika.test',
        is_vault_initialized: 'false',
      });
      const parsedStr = parseAndValidateTokenClaims(validStr);
      expect(parsedStr.user.email).toBe('test2@nanika.test');
      expect(parsedStr.isVaultInitialized).toBe(false);
    });

    it('rejects login when server returns structurally invalid JWT, keeping unauthenticated', async () => {
      const corruptedJwt = 'header.not-valid-json.sig';
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token: corruptedJwt });

      const res = await session.loginWithCredentials('user', 'pass');

      expect(res.success).toBe(false);
      expect(res.error).toMatch(/inválido/i);
      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');
      expect(authState.isAuthenticated.value).toBe(false);
    });

    it('rejects restoreSession when refresh returns token without email, keeping unauthenticated', async () => {
      const noEmailJwt = createJwt({ is_vault_initialized: true });
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({ token: noEmailJwt });

      const restored = await session.restoreSession();

      expect(restored).toBe(false);
      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');
      expect(authState.isAuthenticated.value).toBe(false);
    });
  });

  describe('JWT memory isolation', () => {
    it('holds JWT exclusively in memory and never writes to storage', async () => {
      const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
      const token = createJwt({ email: 'user@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });

      await session.loginWithCredentials('user', 'pass');

      expect(session.getToken()).toBe(token);
      expect(setItemSpy).not.toHaveBeenCalled();
      setItemSpy.mockRestore();
    });
  });

  describe('loginWithCredentials', () => {
    it('transitions to locked when vault is initialized', async () => {
      const token = createJwt({
        email: 'alice@nanika.test',
        name: 'Alice',
        picture: 'https://example.com/pic.png',
        is_vault_initialized: 'true',
      });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });

      const res = await session.loginWithCredentials('alice', 'password123');

      expect(res.success).toBe(true);
      expect(res.isVaultInitialized).toBe(true);
      expect(session.getToken()).toBe(token);
      expect(authState.status.value).toBe('locked');
      expect(authState.user.value?.email).toBe('alice@nanika.test');
    });

    it('transitions to onboarding when vault is uninitialized', async () => {
      const token = createJwt({
        email: 'bob@nanika.test',
        name: 'Bob',
        picture: '',
        is_vault_initialized: 'false',
      });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });

      const res = await session.loginWithCredentials('bob', 'password123');

      expect(res.success).toBe(true);
      expect(res.isVaultInitialized).toBe(false);
      expect(authState.status.value).toBe('onboarding');
    });

    it('handles 401 invalid credentials', async () => {
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(
        new ApiError(401, { error: 'Credenciais invalidas' }),
      );

      const res = await session.loginWithCredentials('wrong', 'pass');

      expect(res.success).toBe(false);
      expect(res.error).toBe('Credenciais invalidas');
      expect(authState.status.value).toBe('unauthenticated');
      expect(session.getToken()).toBeNull();
    });

    it('handles 403 unverified email with specific code', async () => {
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(
        new ApiError(403, { error: 'Conta nao verificada. Verifique seu e-mail' }),
      );

      const res = await session.loginWithCredentials('unverified', 'pass');

      expect(res.success).toBe(false);
      expect(res.isUnverified).toBe(true);
      expect(res.error).toContain('Conta não verificada');
    });

    it('keeps a 403 from the reverse proxy on the login form', async () => {
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(new ApiError(403, null));

      const res = await session.loginWithCredentials('verified-user', 'pass');

      expect(res.success).toBe(false);
      expect(res.isUnverified).toBeUndefined();
      expect(res.error).toContain('Acesso negado pelo servidor (403)');
    });

    it('explains a gateway failure and allows the user to try logging in again', async () => {
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(new ApiError(502, null));
      const result = await session.loginWithCredentials('user', 'test-password');
      expect(result).toEqual({
        success: false,
        error: 'O serviço de login está indisponível. Tente novamente em instantes.',
      });
      expect(authState.status.value).toBe('unauthenticated');
    });

    it('clears a pending Google login attempt after credential login succeeds', async () => {
      const token = createJwt({
        email: 'alice@nanika.test',
        is_vault_initialized: true,
      });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });

      const res = await session.loginWithCredentials('alice', 'password123');

      expect(res.success).toBe(true);
      expect(oauthFlowMock.clearPendingAttempt).toHaveBeenCalledOnce();
    });
  });

  describe('register and verifyEmail', () => {
    it('sends registration request with user credentials', async () => {
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({
        message: 'Usuario criado. Verifique seu e-mail',
      });

      const res = await session.register('newuser', 'new@nanika.test', 'pass123');

      expect(res.success).toBe(true);
      expect(apiClientMock.post).toHaveBeenCalledWith(
        '/register',
        {
          username: 'newuser',
          email: 'new@nanika.test',
          password: 'pass123',
        },
        { withCredentials: true },
      );
    });

    it('verifies email with provided token', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({ message: 'Conta ativada' });

      const res = await session.verifyEmail('abc123token');

      expect(res.success).toBe(true);
      expect(apiClientMock.get).toHaveBeenCalledWith('/verify?token=abc123token', {
        withCredentials: true,
      });
    });
  });

  describe('restoreSession on bootstrap', () => {
    it('restores valid session via HttpOnly cookie refresh', async () => {
      const token = createJwt({
        email: 'restored@nanika.test',
        name: 'Restored User',
        picture: '',
        is_vault_initialized: true,
      });
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({ token });

      const restored = await session.restoreSession();

      expect(restored).toBe(true);
      expect(session.getToken()).toBe(token);
      expect(authState.status.value).toBe('locked');
      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/api/auth/refresh',
        expect.objectContaining({ withCredentials: true, bypassLogout: true }),
      );
    });

    it('sets unauthenticated when refresh fails with 401', async () => {
      vi.mocked(apiClientMock.get).mockRejectedValueOnce(
        new ApiError(401, { error: 'Sessao invalida ou expirada.' }),
      );

      const restored = await session.restoreSession();

      expect(restored).toBe(false);
      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');
    });
  });

  describe('concurrency and generation protection', () => {
    it('ignores delayed refresh response that arrives after logout', async () => {
      let resolveRefresh: (val: unknown) => void = () => {};
      const refreshPromise = new Promise((resolve) => {
        resolveRefresh = resolve;
      });
      vi.mocked(apiClientMock.get).mockReturnValueOnce(refreshPromise as Promise<unknown>);

      // 1. Start restoreSession
      const restorePromise = session.restoreSession();

      // 2. User immediately clicks logout
      session.logout();
      expect(authState.status.value).toBe('unauthenticated');

      // 3. Delayed refresh response arrives
      const token = createJwt({ email: 'late@nanika.test', is_vault_initialized: true });
      resolveRefresh({ token });
      await restorePromise;

      // 4. Session must remain unauthenticated
      expect(authState.status.value).toBe('unauthenticated');
      expect(session.getToken()).toBeNull();
    });

    it('ignores delayed login response that arrives after newer logout', async () => {
      let resolveLogin: (val: unknown) => void = () => {};
      const loginPromise = new Promise((resolve) => {
        resolveLogin = resolve;
      });
      vi.mocked(apiClientMock.post).mockReturnValueOnce(loginPromise as Promise<unknown>);

      const loginOp = session.loginWithCredentials('slow', 'pass');
      session.logout();

      const token = createJwt({ email: 'slow@nanika.test', is_vault_initialized: true });
      resolveLogin({ token });
      const res = await loginOp;

      expect(res.success).toBe(false);
      expect(authState.status.value).toBe('unauthenticated');
      expect(session.getToken()).toBeNull();
    });
  });

  describe('session-bound 401 unauthorized handling', () => {
    it('does NOT invalidate newer session B when delayed 401 from session A arrives', async () => {
      let resolveProtectedRequest: (res: Response) => void = () => {};
      const protectedPromise = new Promise<Response>((resolve) => {
        resolveProtectedRequest = resolve;
      });

      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('/login')) {
          const isAlice = mockFetch.mock.calls.length <= 1;
          const token = createJwt({
            email: isAlice ? 'alice@nanika.test' : 'bob@nanika.test',
            is_vault_initialized: true,
          });
          return Promise.resolve(
            new Response(JSON.stringify({ token }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        if (url.includes('/api/protected')) {
          return protectedPromise;
        }
        if (url.includes('/logout')) {
          return Promise.resolve(
            new Response(JSON.stringify({ message: 'ok' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        return Promise.reject(new Error(`Unhandled URL: ${url}`));
      });

      const integratedSession = createAuthSession({
        authState,
        fetchFn: mockFetch as unknown as typeof fetch,
        apiBaseUrl: 'http://localhost:8080',
      });

      // 1. Session A (Alice) logs in
      await integratedSession.loginWithCredentials('alice', 'passA');
      expect(authState.user.value?.email).toBe('alice@nanika.test');

      // 2. Session A starts an authenticated request
      const inFlightReq = integratedSession.getApiClient().get('/api/protected');

      // 3. User logs out of Session A and logs in as Session B (Bob)
      await integratedSession.logout();
      await integratedSession.loginWithCredentials('bob', 'passB');
      expect(authState.user.value?.email).toBe('bob@nanika.test');

      // 4. In-flight request from Session A now completes with 401
      resolveProtectedRequest(
        new Response(JSON.stringify({ error: 'Token expired' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await expect(inFlightReq).rejects.toThrow();

      // 5. Session B MUST STILL BE AUTHENTICATED
      expect(authState.isAuthenticated.value).toBe(true);
      expect(authState.user.value?.email).toBe('bob@nanika.test');
      expect(authState.status.value).toBe('locked');
    });

    it('clears local state without dispatching POST /logout when 401 belongs to active session', async () => {
      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('/login')) {
          const token = createJwt({
            email: 'alice@nanika.test',
            is_vault_initialized: true,
          });
          return Promise.resolve(
            new Response(JSON.stringify({ token }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        if (url.includes('/api/protected')) {
          return Promise.resolve(
            new Response(JSON.stringify({ error: 'Token expired' }), {
              status: 401,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        return Promise.reject(new Error(`Unhandled URL: ${url}`));
      });

      const integratedSession = createAuthSession({
        authState,
        fetchFn: mockFetch as unknown as typeof fetch,
        apiBaseUrl: 'http://localhost:8080',
      });

      await integratedSession.loginWithCredentials('alice', 'pass');
      expect(authState.isAuthenticated.value).toBe(true);

      // Protected request returns 401
      await expect(integratedSession.getApiClient().get('/api/protected')).rejects.toThrow();

      // Local state is cleared
      expect(authState.isAuthenticated.value).toBe(false);
      expect(authState.status.value).toBe('unauthenticated');
      expect(integratedSession.getToken()).toBeNull();

      // Crucial: No request to /logout was dispatched!
      const logoutCalls = mockFetch.mock.calls.filter(
        (call: unknown[]) => typeof call[0] === 'string' && (call[0] as string).includes('/logout'),
      );
      expect(logoutCalls.length).toBe(0);
    });
  });
  describe('logout and logoutGlobal', () => {
    it('revokes local session immediately and resolves success when backend confirms', async () => {
      const token = createJwt({ email: 'user@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });
      await session.loginWithCredentials('user', 'pass');
      expect(session.getToken()).toBe(token);

      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ message: 'Logout realizado' });
      const result = await session.logout();

      expect(result.success).toBe(true);
      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');
      expect(apiClientMock.post).toHaveBeenCalledWith(
        '/logout',
        {},
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
          withCredentials: true,
          bypassLogout: true,
        }),
      );
    });

    it('returns success: false with error message when backend revocation fails, keeping local state unauthenticated', async () => {
      const token = createJwt({ email: 'user@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });
      await session.loginWithCredentials('user', 'pass');

      vi.mocked(apiClientMock.post).mockRejectedValueOnce(
        new ApiError(500, { error: 'Server error' }),
      );
      const result = await session.logout();

      expect(result.success).toBe(false);
      expect(result.error).toBeTruthy();
      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');
    });

    it('coordinates rapid login after logout: awaits remote logout before completing new login', async () => {
      const tokenA = createJwt({ email: 'user-a@nanika.test', is_vault_initialized: true });
      const tokenB = createJwt({ email: 'user-b@nanika.test', is_vault_initialized: true });

      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token: tokenA });
      await session.loginWithCredentials('user-a', 'passA');

      let resolveRemoteLogout: () => void = () => {};
      const logoutPostPromise = new Promise<{ message: string }>((resolve) => {
        resolveRemoteLogout = () => resolve({ message: 'Logout OK' });
      });
      vi.mocked(apiClientMock.post).mockReturnValueOnce(logoutPostPromise as Promise<unknown>);

      const logoutPromise = session.logout();

      // Trigger new login while logout is still in flight
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token: tokenB });
      const loginPromise = session.loginWithCredentials('user-b', 'passB');

      // Login must NOT complete before logout resolves
      let loginCompleted = false;
      loginPromise.then(() => {
        loginCompleted = true;
      });

      await new Promise((r) => setTimeout(r, 10));
      expect(loginCompleted).toBe(false);

      // Now resolve the remote logout
      resolveRemoteLogout();
      const logoutResult = await logoutPromise;
      expect(logoutResult.success).toBe(true);

      const loginResult = await loginPromise;
      expect(loginResult.success).toBe(true);
      expect(session.getToken()).toBe(tokenB);
      expect(authState.user.value?.email).toBe('user-b@nanika.test');
    });

    it('logoutGlobal sends token to /logout/global and invalidates locally', async () => {
      const token = createJwt({ email: 'user@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });
      await session.loginWithCredentials('user', 'pass');

      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ message: 'Logout global realizado' });
      const res = await session.logoutGlobal();

      expect(res.success).toBe(true);
      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');
      expect(apiClientMock.post).toHaveBeenCalledWith(
        '/logout/global',
        {},
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
          withCredentials: true,
          bypassLogout: true,
        }),
      );
    });
  });

  describe('session listing and revocation', () => {
    it('loads sessions with credentials and maps the response', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({
        sessions: [
          { id: 'jti-1', created_at: '2026-11-16T20:34:00Z', current: true },
          { id: 'jti-2', created_at: '2026-11-16T20:35:00Z', current: false },
        ],
      });

      const sessions = await session.getSessions();

      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/sessions',
        expect.objectContaining({ withCredentials: true }),
      );
      expect(sessions).toHaveLength(2);
      expect(sessions[0]).toMatchObject({ id: 'jti-1', current: true });
      expect(sessions[1]).toMatchObject({ id: 'jti-2', current: false });
    });

    it('returns an empty list when the response omits sessions', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({});
      await expect(session.getSessions()).resolves.toEqual([]);
    });

    it('revokes a session by URL-encoded id with credentials', async () => {
      vi.mocked(apiClientMock.delete).mockResolvedValueOnce(undefined);

      await session.revokeSession('jti/with space');

      expect(apiClientMock.delete).toHaveBeenCalledWith(
        '/sessions/jti%2Fwith%20space',
        expect.objectContaining({ withCredentials: true }),
      );
    });
  });

  describe('Google OAuth integration', () => {
    it('handles valid OAuth callback and exchanges token with backend', async () => {
      vi.mocked(oauthFlowMock.processOAuthCallback).mockReturnValueOnce({
        success: true,
        idToken: 'google-id-token',
        nonce: 'stored-nonce',
      });
      const nanikaToken = createJwt({ email: 'google@nanika.test', is_vault_initialized: false });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token: nanikaToken });

      const res = await session.handleOAuthCallback({ fragment: '#id_token=...&state=...' });

      expect(res.success).toBe(true);
      expect(res.isVaultInitialized).toBe(false);
      expect(oauthFlowMock.stripFragment).toHaveBeenCalledOnce();
      expect(apiClientMock.post).toHaveBeenCalledWith(
        '/api/auth/google',
        { id_token: 'google-id-token', nonce: 'stored-nonce' },
        expect.objectContaining({ withCredentials: true, bypassLogout: true }),
      );
      expect(session.getToken()).toBe(nanikaToken);
      expect(authState.status.value).toBe('onboarding');
    });

    it('links Google Drive by exchanging code and state with the backend', async () => {
      vi.mocked(oauthFlowMock.processOAuthCallback).mockReturnValueOnce({
        success: true,
        driveLink: { code: 'code', state: 'state' },
      });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ success: true });

      const res = await session.handleOAuthCallback({
        queryCode: 'code',
        queryState: 'state',
      });

      expect(res).toEqual({ success: true, isDriveLink: true });
      expect(apiClientMock.post).toHaveBeenCalledWith(
        '/api/storage/google/link',
        { auth_code: 'code', state: 'state' },
        expect.objectContaining({ withCredentials: true, bypassLogout: true }),
      );
      expect(apiClientMock.post).not.toHaveBeenCalledWith(
        '/api/auth/google',
        expect.anything(),
        expect.anything(),
      );
    });

    it('surfaces OAuth server errors and leaves session unauthenticated', async () => {
      vi.mocked(oauthFlowMock.processOAuthCallback).mockReturnValueOnce({
        success: true,
        idToken: 'google-id-token',
        nonce: 'stored-nonce',
      });
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(
        new ApiError(502, { error: 'provider down' }),
      );

      const res = await session.handleOAuthCallback({ fragment: '#id_token=...&state=...' });

      expect(res.success).toBe(false);
      expect(res.error).toBe('provider down');
      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');
    });
  });
  describe('Session identity and invalidation subscribers', () => {
    it('extracts userId and jti into sessionIdentity and exposes it', async () => {
      const token = createJwt({
        email: 'alice@nanika.test',
        is_vault_initialized: true,
        user_id: 'user-42',
        jti: 'jti-token-99',
      });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });

      await session.loginWithCredentials('alice', 'password123');

      expect(session.getSessionIdentity()).toEqual({
        userId: 'user-42',
        jti: 'jti-token-99',
      });
    });

    it('notifies subscribers immediately on logout, 401, or session identity change', async () => {
      const subscriber = vi.fn();
      session.onSessionInvalidated(subscriber);

      const token1 = createJwt({
        email: 'alice@nanika.test',
        is_vault_initialized: true,
        user_id: 'user-42',
        jti: 'jti-1',
      });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token: token1 });
      await session.loginWithCredentials('alice', 'pwd');

      expect(subscriber).not.toHaveBeenCalled();

      // Refresh of the SAME session does NOT notify subscriber
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({ token: token1 });
      await session.restoreSession();
      expect(subscriber).not.toHaveBeenCalled();

      // Refresh returning a DIFFERENT session DOES notify subscriber
      const token2 = createJwt({
        email: 'alice@nanika.test',
        is_vault_initialized: true,
        user_id: 'user-42',
        jti: 'jti-2',
      });
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({ token: token2 });
      await session.restoreSession();
      expect(subscriber).toHaveBeenCalledTimes(1);

      // Logout notifies subscriber
      await session.logout();
      expect(subscriber).toHaveBeenCalledTimes(2);
    });
  });

  describe('local state helpers', () => {
    it('does not expose mutable internal session identity state', async () => {
      const token = createJwt({
        email: 'alice@nanika.test',
        is_vault_initialized: true,
        user_id: 'u1',
        jti: 'j1',
      });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });
      await session.loginWithCredentials('alice', 'pwd');

      const identity = session.getSessionIdentity()!;
      identity.jti = 'mutated';

      expect(session.getSessionIdentity()).toEqual({ userId: 'u1', jti: 'j1' });
    });

    it('stores, exposes and consumes the transient logout warning', () => {
      expect(session.getTransientLogoutWarning()).toBeNull();

      session.setTransientLogoutWarning('Sessão encerrada');
      expect(session.getTransientLogoutWarning()).toBe('Sessão encerrada');

      expect(session.consumeTransientLogoutWarning()).toBe('Sessão encerrada');
      expect(session.getTransientLogoutWarning()).toBeNull();
      expect(session.consumeTransientLogoutWarning()).toBeNull();
    });

    it('synchronizes the vault initialized flag with auth state', () => {
      authState.setAuthenticated({ email: 'a@test.com', name: 'A', picture: '' }, true);
      expect(authState.status.value).toBe('locked');

      session.setIsVaultInitialized(false);
      expect(session.isVaultInitialized()).toBe(false);
      expect(authState.status.value).toBe('onboarding');

      session.setIsVaultInitialized(true);
      expect(session.isVaultInitialized()).toBe(true);
      expect(authState.status.value).toBe('locked');
    });

    it('unsubscribes invalidation callbacks', async () => {
      const subscriber = vi.fn();
      const unsubscribe = session.onSessionInvalidated(subscriber);
      const token = createJwt({ email: 'alice@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });
      await session.loginWithCredentials('alice', 'pwd');

      unsubscribe();
      session.handleUnauthorized();

      expect(subscriber).not.toHaveBeenCalled();
    });

    it('swallows subscriber errors during invalidation', async () => {
      const healthy = vi.fn();
      session.onSessionInvalidated(() => {
        throw new Error('subscriber failed');
      });
      session.onSessionInvalidated(healthy);

      const token = createJwt({ email: 'alice@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });
      await session.loginWithCredentials('alice', 'pwd');

      expect(() => session.handleUnauthorized()).not.toThrow();
      expect(healthy).toHaveBeenCalledTimes(1);
      expect(authState.status.value).toBe('unauthenticated');
    });
  });

  describe('handleUnauthorized context handling', () => {
    it('does nothing when there is no active session', () => {
      const subscriber = vi.fn();
      session.onSessionInvalidated(subscriber);

      session.handleUnauthorized();

      expect(subscriber).not.toHaveBeenCalled();
      expect(session.getToken()).toBeNull();
    });

    it('ignores stale generation and token contexts', async () => {
      const token = createJwt({ email: 'alice@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });
      await session.loginWithCredentials('alice', 'pwd');
      const subscriber = vi.fn();
      session.onSessionInvalidated(subscriber);

      session.handleUnauthorized({ generation: 999 });
      session.handleUnauthorized({ token: 'stale-token' });

      expect(subscriber).not.toHaveBeenCalled();
      expect(session.getToken()).toBe(token);
      expect(authState.isAuthenticated.value).toBe(true);
    });

    it('clears an active session, pending OAuth attempt and subscribers for a matching token context', async () => {
      const token = createJwt({ email: 'alice@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });
      await session.loginWithCredentials('alice', 'pwd');
      const subscriber = vi.fn();
      session.onSessionInvalidated(subscriber);

      session.handleUnauthorized({ token });

      expect(subscriber).toHaveBeenCalledTimes(1);
      expect(session.getToken()).toBeNull();
      expect(session.getSessionIdentity()).toBeNull();
      expect(session.isVaultInitialized()).toBe(false);
      expect(authState.status.value).toBe('unauthenticated');
      expect(oauthFlowMock.clearPendingAttempt).toHaveBeenCalled();
    });

    it('clears an active session when no context is provided', async () => {
      const token = createJwt({ email: 'alice@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });
      await session.loginWithCredentials('alice', 'pwd');

      session.handleUnauthorized();

      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');
    });
  });

  describe('login error branches and session replacement', () => {
    it('rejects invalid authentication responses', async () => {
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({});
      await expect(session.loginWithCredentials('alice', 'pwd')).resolves.toEqual({
        success: false,
        error: 'Resposta de autenticação inválida.',
      });

      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token: 42 });
      await expect(session.loginWithCredentials('alice', 'pwd')).resolves.toEqual({
        success: false,
        error: 'Resposta de autenticação inválida.',
      });
      expect(session.getToken()).toBeNull();
    });

    it('surfaces ApiError data and message fallbacks', async () => {
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(
        new ApiError(401, { error: 'Usuário ou senha inválidos' }),
      );
      await expect(session.loginWithCredentials('a', 'b')).resolves.toEqual({
        success: false,
        error: 'Usuário ou senha inválidos',
      });

      vi.mocked(apiClientMock.post).mockRejectedValueOnce(new ApiError(401, 'plain body'));
      await expect(session.loginWithCredentials('a', 'b')).resolves.toEqual({
        success: false,
        error: 'HTTP 401',
      });

      vi.mocked(apiClientMock.post).mockRejectedValueOnce(new ApiError(403, { reason: 'x' }));
      await expect(session.loginWithCredentials('a', 'b')).resolves.toEqual({
        success: false,
        error:
          'Acesso negado pelo servidor (403). Se o site pedir autenticação, reabra a página e entre por ela.',
      });
    });

    it('returns a connection error for non-ApiError failures', async () => {
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(new Error('socket closed'));

      await expect(session.loginWithCredentials('a', 'b')).resolves.toEqual({
        success: false,
        error: 'Erro de conexão com o servidor.',
      });
      expect(authState.status.value).toBe('unauthenticated');
    });

    it('notifies subscribers when replacing an existing session', async () => {
      const tokenA = createJwt({
        email: 'alice@nanika.test',
        is_vault_initialized: true,
        user_id: 'u1',
        jti: 'j1',
      });
      const tokenB = createJwt({
        email: 'bob@nanika.test',
        is_vault_initialized: false,
        user_id: 'u2',
        jti: 'j2',
      });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token: tokenA });
      await session.loginWithCredentials('alice', 'pwd');
      const subscriber = vi.fn();
      session.onSessionInvalidated(subscriber);

      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token: tokenB });
      await session.loginWithCredentials('bob', 'pwd');

      expect(subscriber).toHaveBeenCalledTimes(1);
      expect(session.getToken()).toBe(tokenB);
      expect(authState.user.value?.email).toBe('bob@nanika.test');
    });

    it('continues a new login after the pending remote logout fails', async () => {
      const tokenA = createJwt({ email: 'a@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token: tokenA });
      await session.loginWithCredentials('a', 'pwd');

      let rejectLogout: (error: unknown) => void = () => {};
      vi.mocked(apiClientMock.post).mockReturnValueOnce(
        new Promise((_, reject) => {
          rejectLogout = reject;
        }) as never,
      );
      const logoutPromise = session.logout();

      const tokenB = createJwt({ email: 'b@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token: tokenB });
      const loginPromise = session.loginWithCredentials('b', 'pwd');

      rejectLogout(new ApiError(500, { error: 'down' }));
      await expect(logoutPromise).resolves.toEqual({ success: false, error: 'down' });
      await expect(loginPromise).resolves.toMatchObject({ success: true });
      expect(session.getToken()).toBe(tokenB);
    });
  });

  describe('profile, registration and verification helpers', () => {
    it('updates the profile and uploads a profile picture', async () => {
      vi.mocked(apiClientMock.put).mockResolvedValueOnce({
        full_name: 'New Name',
        avatar_url: 'https://pic/new.png',
      });
      await expect(session.updateProfile('New Name', 'https://pic/new.png')).resolves.toEqual({
        full_name: 'New Name',
        avatar_url: 'https://pic/new.png',
      });
      expect(apiClientMock.put).toHaveBeenCalledWith(
        '/users/me/profile',
        { full_name: 'New Name', avatar_url: 'https://pic/new.png' },
        expect.objectContaining({ withCredentials: true }),
      );

      const file = new File(['avatar'], 'avatar.png', { type: 'image/png' });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ avatar_url: 'https://pic/up.png' });
      await expect(session.uploadProfilePic(file)).resolves.toEqual({
        avatar_url: 'https://pic/up.png',
      });

      const postCall = vi.mocked(apiClientMock.post).mock.calls[0]!;
      expect(postCall[0]).toBe('/users/me/profile-pic');
      const formData = postCall[1] as FormData;
      expect(formData).toBeInstanceOf(FormData);
      expect(formData.get('image')).toBe(file);
    });

    it('reports register success and auto-verification', async () => {
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ auto_verified: true });
      await expect(session.register('u', 'u@test.com', 'pwd')).resolves.toEqual({
        success: true,
        autoVerified: true,
      });

      vi.mocked(apiClientMock.post).mockResolvedValueOnce({});
      await expect(session.register('u', 'u@test.com', 'pwd')).resolves.toEqual({
        success: true,
        autoVerified: false,
      });
    });

    it('surfaces register errors from ApiError and network failures', async () => {
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(new ApiError(409, { error: 'in use' }));
      await expect(session.register('u', 'u@test.com', 'pwd')).resolves.toEqual({
        success: false,
        error: 'in use',
      });

      vi.mocked(apiClientMock.post).mockRejectedValueOnce(new ApiError(500, 'plain'));
      await expect(session.register('u', 'u@test.com', 'pwd')).resolves.toEqual({
        success: false,
        error: 'HTTP 500',
      });

      vi.mocked(apiClientMock.post).mockRejectedValueOnce(new Error('offline'));
      await expect(session.register('u', 'u@test.com', 'pwd')).resolves.toEqual({
        success: false,
        error: 'Erro de conexão com o servidor.',
      });
    });

    it('surfaces verifyEmail errors from ApiError and network failures', async () => {
      vi.mocked(apiClientMock.get).mockRejectedValueOnce(new ApiError(400, { error: 'expired' }));
      await expect(session.verifyEmail('abc')).resolves.toEqual({
        success: false,
        error: 'expired',
      });

      vi.mocked(apiClientMock.get).mockRejectedValueOnce(new ApiError(400, 'plain'));
      await expect(session.verifyEmail('abc')).resolves.toEqual({
        success: false,
        error: 'HTTP 400',
      });

      vi.mocked(apiClientMock.get).mockRejectedValueOnce(new Error('offline'));
      await expect(session.verifyEmail('abc')).resolves.toEqual({
        success: false,
        error: 'Erro de conexão com o servidor.',
      });
    });

    it('starts Google login with explicit or default redirect URIs', () => {
      vi.mocked(oauthFlowMock.startGoogleLogin).mockReturnValueOnce(true);
      expect(session.loginWithGoogle('https://app.test/auth/callback')).toBe(true);
      expect(oauthFlowMock.startGoogleLogin).toHaveBeenLastCalledWith(
        'https://app.test/auth/callback',
      );

      vi.mocked(oauthFlowMock.startGoogleLogin).mockReturnValueOnce(false);
      expect(session.loginWithGoogle()).toBe(false);
      expect(oauthFlowMock.startGoogleLogin).toHaveBeenLastCalledWith(
        `${window.location.origin}/auth/callback`,
      );
    });
  });

  describe('handleOAuthCallback error and concurrency branches', () => {
    it('returns OAuth processing failures without contacting the backend', async () => {
      vi.mocked(oauthFlowMock.processOAuthCallback).mockReturnValueOnce({
        success: false,
        error: 'access_denied',
        isDriveLink: true,
      });

      const res = await session.handleOAuthCallback({ fragment: '#error=access_denied' });

      expect(res).toEqual({ success: false, error: 'access_denied', isDriveLink: true });
      expect(apiClientMock.post).not.toHaveBeenCalled();
      expect(oauthFlowMock.stripFragment).toHaveBeenCalledOnce();
    });

    it('surfaces Google Drive link errors from ApiError and connection failures', async () => {
      vi.mocked(oauthFlowMock.processOAuthCallback).mockReturnValueOnce({
        success: true,
        driveLink: { code: 'code', state: 'state' },
      });
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(new ApiError(400, { error: 'bad code' }));

      await expect(session.handleOAuthCallback({ queryCode: 'code' })).resolves.toEqual({
        success: false,
        isDriveLink: true,
        error: 'bad code',
      });

      vi.mocked(oauthFlowMock.processOAuthCallback).mockReturnValueOnce({
        success: true,
        driveLink: { code: 'code', state: 'state' },
      });
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(new ApiError(500, 'plain'));
      await expect(session.handleOAuthCallback({ queryCode: 'code' })).resolves.toEqual({
        success: false,
        isDriveLink: true,
        error: 'HTTP 500',
      });

      vi.mocked(oauthFlowMock.processOAuthCallback).mockReturnValueOnce({
        success: true,
        driveLink: { code: 'code', state: 'state' },
      });
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(new Error('offline'));
      await expect(session.handleOAuthCallback({ queryCode: 'code' })).resolves.toEqual({
        success: false,
        isDriveLink: true,
        error: 'Falha de conexão ao vincular o Google Drive.',
      });
    });

    it('rejects invalid token responses and malformed JWTs from Google exchange', async () => {
      vi.mocked(oauthFlowMock.processOAuthCallback).mockReturnValueOnce({
        success: true,
        idToken: 'google-id-token',
        nonce: 'nonce',
      });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({});
      await expect(session.handleOAuthCallback({ fragment: '#id_token=x' })).resolves.toEqual({
        success: false,
        error: 'Resposta de autenticação inválida.',
      });

      vi.mocked(oauthFlowMock.processOAuthCallback).mockReturnValueOnce({
        success: true,
        idToken: 'google-id-token',
        nonce: 'nonce',
      });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token: 'not-a-jwt' });
      await expect(session.handleOAuthCallback({ fragment: '#id_token=x' })).resolves.toEqual({
        success: false,
        error: 'Token JWT inválido recebido do servidor.',
      });
      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');
    });

    it('returns a generic error for non-ApiError Google exchange failures', async () => {
      vi.mocked(oauthFlowMock.processOAuthCallback).mockReturnValueOnce({
        success: true,
        idToken: 'google-id-token',
        nonce: 'nonce',
      });
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(new Error('network'));

      await expect(session.handleOAuthCallback({ fragment: '#id_token=x' })).resolves.toEqual({
        success: false,
        error: 'Falha na autenticação com Google.',
      });
      expect(authState.status.value).toBe('unauthenticated');
    });

    it('discards a Google exchange that completes after logout', async () => {
      let resolvePost: (value: unknown) => void = () => {};
      const pendingPost = new Promise((resolve) => {
        resolvePost = resolve;
      });
      vi.mocked(oauthFlowMock.processOAuthCallback).mockReturnValueOnce({
        success: true,
        idToken: 'google-id-token',
        nonce: 'nonce',
      });
      vi.mocked(apiClientMock.post).mockReturnValueOnce(pendingPost as never);

      const callbackPromise = session.handleOAuthCallback({ fragment: '#id_token=x' });
      await Promise.resolve();
      await session.logout();

      const token = createJwt({ email: 'late-google@nanika.test', is_vault_initialized: true });
      resolvePost({ token });
      const res = await callbackPromise;

      expect(res).toEqual({
        success: false,
        error: 'Sessão cancelada por operação posterior.',
      });
      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');
    });

    it('notifies subscribers when OAuth replaces an existing session', async () => {
      const tokenA = createJwt({ email: 'alice@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token: tokenA });
      await session.loginWithCredentials('alice', 'pwd');
      const subscriber = vi.fn();
      session.onSessionInvalidated(subscriber);

      vi.mocked(oauthFlowMock.processOAuthCallback).mockReturnValueOnce({
        success: true,
        idToken: 'google-id-token',
        nonce: 'nonce',
      });
      const tokenB = createJwt({ email: 'google@nanika.test', is_vault_initialized: false });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token: tokenB });

      const res = await session.handleOAuthCallback({ fragment: '#id_token=x' });

      expect(res.success).toBe(true);
      expect(subscriber).toHaveBeenCalledTimes(1);
      expect(session.getToken()).toBe(tokenB);
      expect(authState.status.value).toBe('onboarding');
    });

    it('waits for a pending logout before processing the OAuth callback', async () => {
      const token = createJwt({ email: 'alice@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });
      await session.loginWithCredentials('alice', 'pwd');

      let resolveLogout: (value: unknown) => void = () => {};
      vi.mocked(apiClientMock.post).mockReturnValueOnce(
        new Promise((resolve) => {
          resolveLogout = resolve;
        }) as never,
      );
      const logoutPromise = session.logout();

      vi.mocked(oauthFlowMock.processOAuthCallback).mockReturnValueOnce({
        success: false,
        error: 'access_denied',
      });
      let settled = false;
      const callbackPromise = session.handleOAuthCallback({ fragment: '#error=x' }).then((res) => {
        settled = true;
        return res;
      });

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);

      resolveLogout({ message: 'ok' });
      await logoutPromise;
      await expect(callbackPromise).resolves.toEqual({
        success: false,
        error: 'access_denied',
        isDriveLink: undefined,
      });
    });
  });

  describe('restoreSession error and concurrency branches', () => {
    it('rejects invalid refresh responses', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({});
      await expect(session.restoreSession()).resolves.toBe(false);
      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');

      vi.mocked(apiClientMock.get).mockResolvedValueOnce({ token: 123 });
      await expect(session.restoreSession()).resolves.toBe(false);
    });

    it('rejects malformed refresh tokens', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({ token: 'header.bad.signature' });

      await expect(session.restoreSession()).resolves.toBe(false);
      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');
    });

    it('returns false and unauthenticates on unexpected refresh errors', async () => {
      vi.mocked(apiClientMock.get).mockRejectedValueOnce(new Error('offline'));

      await expect(session.restoreSession()).resolves.toBe(false);
      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');
    });

    it('shares a single in-flight refresh between concurrent callers', async () => {
      const token = createJwt({ email: 'alice@nanika.test', is_vault_initialized: true });
      let resolveRefresh: (value: unknown) => void = () => {};
      const pending = new Promise((resolve) => {
        resolveRefresh = resolve;
      });
      vi.mocked(apiClientMock.get).mockReturnValueOnce(pending as never);

      const first = session.restoreSession();
      const second = session.restoreSession();
      expect(apiClientMock.get).toHaveBeenCalledTimes(1);

      resolveRefresh({ token });
      await expect(first).resolves.toBe(true);
      await expect(second).resolves.toBe(true);
      expect(session.getToken()).toBe(token);
    });

    it('waits for a pending logout before refreshing the session', async () => {
      const tokenA = createJwt({ email: 'alice@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token: tokenA });
      await session.loginWithCredentials('alice', 'pwd');

      let resolveLogout: (value: unknown) => void = () => {};
      vi.mocked(apiClientMock.post).mockReturnValueOnce(
        new Promise((resolve) => {
          resolveLogout = resolve;
        }) as never,
      );
      const logoutPromise = session.logout();
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({ token: tokenA });

      const restore = session.restoreSession();
      expect(apiClientMock.get).not.toHaveBeenCalled();

      resolveLogout({ message: 'ok' });
      await logoutPromise;
      await expect(restore).resolves.toBe(true);
      expect(session.getToken()).toBe(tokenA);
    });

    it('does not publish a refresh failure that arrives after logout', async () => {
      let rejectRefresh: (error: unknown) => void = () => {};
      const pending = new Promise((_, reject) => {
        rejectRefresh = reject;
      });
      vi.mocked(apiClientMock.get).mockReturnValueOnce(pending as never);

      const restore = session.restoreSession();
      await session.logout();
      rejectRefresh(new Error('late failure'));

      await expect(restore).resolves.toBe(false);
      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');
    });
  });

  describe('logout failure branches without tokens', () => {
    it('returns success without a remote call when no token exists', async () => {
      await expect(session.logout()).resolves.toEqual({ success: true });
      await expect(session.logoutGlobal()).resolves.toEqual({ success: true });
      expect(apiClientMock.post).not.toHaveBeenCalled();
    });

    it('returns a generic error when local logout fails unexpectedly', async () => {
      const token = createJwt({ email: 'alice@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });
      await session.loginWithCredentials('alice', 'pwd');
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(new Error('socket closed'));

      await expect(session.logout()).resolves.toEqual({
        success: false,
        error: 'Encerramento remoto da sessão não foi confirmado.',
      });
      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');
    });

    it('reports global logout ApiError messages and unexpected failures', async () => {
      const token = createJwt({ email: 'alice@nanika.test', is_vault_initialized: true });
      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });
      await session.loginWithCredentials('alice', 'pwd');
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(
        new ApiError(503, { error: 'maintenance' }),
      );
      await expect(session.logoutGlobal()).resolves.toEqual({
        success: false,
        error: 'maintenance',
      });

      vi.mocked(apiClientMock.post).mockResolvedValueOnce({ token });
      await session.loginWithCredentials('alice', 'pwd');
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(new Error('offline'));
      await expect(session.logoutGlobal()).resolves.toEqual({
        success: false,
        error: 'Encerramento remoto da sessão não foi confirmado.',
      });
      expect(session.getToken()).toBeNull();
      expect(authState.status.value).toBe('unauthenticated');
    });

    it('refreshes JWT transparently on authenticated 401 while keeping session valid for same identity', async () => {
      const initialJwt = createJwt({
        sub: 'user-1',
        jti: 'jti-1',
        email: 'alice@nanika.test',
        is_vault_initialized: true,
      });
      const refreshedJwt = createJwt({
        sub: 'user-1',
        jti: 'jti-1',
        email: 'alice@nanika.test',
        is_vault_initialized: true,
      });
      let vaultUnlocked = true;
      const localAuthState = createAuthState();
      localAuthState.bindVaultUnlocked(() => vaultUnlocked);

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ token: initialJwt }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: 'expired' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ token: refreshedJwt }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );

      const realSession = createAuthSession({
        authState: localAuthState,
        apiBaseUrl: '/backend',
        fetchFn: fetchMock as unknown as typeof fetch,
        oauthFlow: oauthFlowMock,
      });
      const invalidated = vi.fn();
      realSession.onSessionInvalidated(invalidated);

      await realSession.loginWithCredentials('alice', 'pwd');
      expect(localAuthState.status.value).toBe('unlocked');

      const result = await realSession.getApiClient().get<{ ok: boolean }>('/tree');
      expect(result).toEqual({ ok: true });
      expect(realSession.getToken()).toBe(refreshedJwt);
      expect(localAuthState.status.value).toBe('unlocked');
      expect(invalidated).not.toHaveBeenCalled();
      vaultUnlocked = false;
    });
  });
});
