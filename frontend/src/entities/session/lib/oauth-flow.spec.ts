import { describe, it, expect, vi, beforeEach } from 'vitest';
import { appConfig } from '@/shared/config/app-config';
import {
  createOAuthFlow,
  GOOGLE_LOGIN_ATTEMPT_KEY,
  GOOGLE_LOGIN_ATTEMPT_MAX_AGE_MS,
  type GoogleLoginAttempt,
} from './oauth-flow';

describe('OAuthFlow', () => {
  let mockStorage: Record<string, string>;
  let sessionStorageMock: Storage;

  beforeEach(() => {
    mockStorage = {};
    sessionStorageMock = {
      getItem: vi.fn((key: string) => mockStorage[key] ?? null),
      setItem: vi.fn((key: string, value: string) => {
        mockStorage[key] = value;
      }),
      removeItem: vi.fn((key: string) => {
        delete mockStorage[key];
      }),
      clear: vi.fn(() => {
        mockStorage = {};
      }),
      length: 0,
      key: vi.fn(),
    };
  });

  const getFlow = (redirectFn = vi.fn()) =>
    createOAuthFlow({
      googleClientId: 'test-google-client-id',
      sessionStorage: sessionStorageMock,
      redirectFn,
    });

  it('only starts Google login after a client ID becomes available', () => {
    const initialId = appConfig.googleClientId;
    const redirectFn = vi.fn();
    const flow = createOAuthFlow({ sessionStorage: sessionStorageMock, redirectFn });

    try {
      appConfig.googleClientId = null;
      expect(flow.startGoogleLogin('https://app.example.test/auth/callback')).toBe(false);
      expect(sessionStorageMock.setItem).not.toHaveBeenCalled();
      expect(redirectFn).not.toHaveBeenCalled();

      appConfig.googleClientId = 'instance-login-client-id';
      expect(flow.startGoogleLogin('https://app.example.test/auth/callback')).toBe(true);
      const target = new URL(redirectFn.mock.calls[0]?.[0] ?? '');
      expect(target.searchParams.get('client_id')).toBe('instance-login-client-id');
    } finally {
      appConfig.googleClientId = initialId;
    }
  });

  it('generates independent state and nonce and stores attempt with timestamp', () => {
    const redirectFn = vi.fn();
    const flow = getFlow(redirectFn);

    const success = flow.startGoogleLogin('http://localhost:5173/auth/callback');

    expect(success).toBe(true);
    expect(redirectFn).toHaveBeenCalledOnce();
    const call = redirectFn.mock.calls[0];
    expect(call).toBeDefined();
    const targetUrl = new URL(call![0]);
    expect(targetUrl.origin).toBe('https://accounts.google.com');
    expect(targetUrl.pathname).toBe('/o/oauth2/v2/auth');
    expect(targetUrl.searchParams.get('client_id')).toBe('test-google-client-id');
    expect(targetUrl.searchParams.get('redirect_uri')).toBe('http://localhost:5173/auth/callback');
    expect(targetUrl.searchParams.get('response_type')).toBe('id_token token');
    expect(targetUrl.searchParams.get('scope')).toBe(
      'openid email profile https://www.googleapis.com/auth/drive.file',
    );
    expect(targetUrl.searchParams.get('prompt')).toBe('select_account');

    const state = targetUrl.searchParams.get('state');
    const nonce = targetUrl.searchParams.get('nonce');
    expect(state).toBeTruthy();
    expect(nonce).toBeTruthy();
    expect(state).not.toBe(nonce);

    const storedRaw = mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY];
    expect(storedRaw).toBeDefined();
    const stored: GoogleLoginAttempt = JSON.parse(storedRaw!);
    expect(stored.state).toBe(state);
    expect(stored.nonce).toBe(nonce);
    expect(Date.now() - stored.createdAt).toBeLessThan(1000);
  });

  it('fails closed when sessionStorage throws SecurityError or quota exceeded', () => {
    const redirectFn = vi.fn();
    sessionStorageMock.setItem = vi.fn(() => {
      throw new Error('QuotaExceededError');
    });
    const flow = getFlow(redirectFn);

    const success = flow.startGoogleLogin('http://localhost:5173/auth/callback');

    expect(success).toBe(false);
    expect(redirectFn).not.toHaveBeenCalled();
    expect(mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY]).toBeUndefined();
  });

  it('consumes attempt on parse and rejects second consumption (replay)', () => {
    const flow = getFlow();
    const attempt: GoogleLoginAttempt = {
      state: 'valid-state',
      nonce: 'valid-nonce',
      createdAt: Date.now(),
    };
    mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY] = JSON.stringify(attempt);

    const firstResult = flow.processOAuthCallback({
      fragment: 'id_token=mock-id-token&state=valid-state',
    });

    expect(mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY]).toBeUndefined();
    expect(firstResult).toEqual({
      success: true,
      idToken: 'mock-id-token',
      nonce: 'valid-nonce',
    });

    // Replay attempt
    const replayResult = flow.processOAuthCallback({
      fragment: 'id_token=mock-id-token&state=valid-state',
    });
    expect(replayResult).toEqual({
      success: false,
      error: 'Tentativa de login inválida ou expirada.',
    });
  });

  it('rejects callback when state does not match pending attempt', () => {
    const flow = getFlow();
    const attempt: GoogleLoginAttempt = {
      state: 'expected-state',
      nonce: 'valid-nonce',
      createdAt: Date.now(),
    };
    mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY] = JSON.stringify(attempt);

    const result = flow.processOAuthCallback({
      fragment: 'id_token=mock-id-token&state=attacker-state',
    });

    expect(result).toEqual({
      success: false,
      error: 'Tentativa de login inválida ou expirada.',
    });
    expect(mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY]).toBeUndefined();
  });

  it('rejects expired attempt exceeding 10 minutes', () => {
    const flow = getFlow();
    const attempt: GoogleLoginAttempt = {
      state: 'my-state',
      nonce: 'my-nonce',
      createdAt: Date.now() - (GOOGLE_LOGIN_ATTEMPT_MAX_AGE_MS + 5000),
    };
    mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY] = JSON.stringify(attempt);

    const result = flow.processOAuthCallback({
      fragment: 'id_token=mock-id-token&state=my-state',
    });

    expect(result).toEqual({
      success: false,
      error: 'Tentativa de login inválida ou expirada.',
    });
  });

  it('rejects attempt with future timestamp', () => {
    const flow = getFlow();
    const attempt: GoogleLoginAttempt = {
      state: 'my-state',
      nonce: 'my-nonce',
      createdAt: Date.now() + 60_000,
    };
    mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY] = JSON.stringify(attempt);

    const result = flow.processOAuthCallback({
      fragment: 'id_token=mock-id-token&state=my-state',
    });

    expect(result).toEqual({
      success: false,
      error: 'Tentativa de login inválida ou expirada.',
    });
  });

  it('rejects malformed JSON or corrupted storage records', () => {
    const flow = getFlow();
    const corruptedValues = [
      'invalid-json',
      'null',
      '123',
      '{}',
      JSON.stringify({ state: 's' }),
      JSON.stringify({ nonce: 'n' }),
      JSON.stringify({ state: '', nonce: 'n', createdAt: Date.now() }),
      JSON.stringify({ state: 's', nonce: 'n', createdAt: 'invalid' }),
    ];

    for (const val of corruptedValues) {
      mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY] = val;
      const result = flow.processOAuthCallback({
        fragment: 'id_token=tok&state=s',
      });
      expect(result.success).toBe(false);
      expect(mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY]).toBeUndefined();
    }
  });

  it('handles provider error: access_denied vs generic error', () => {
    const flow = getFlow();
    const attempt: GoogleLoginAttempt = {
      state: 'my-state',
      nonce: 'my-nonce',
      createdAt: Date.now(),
    };

    mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY] = JSON.stringify(attempt);
    const denied = flow.processOAuthCallback({
      fragment: 'error=access_denied&state=my-state',
    });
    expect(denied).toEqual({
      success: false,
      error: 'Acesso negado. Tente novamente.',
    });

    mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY] = JSON.stringify(attempt);
    const otherError = flow.processOAuthCallback({
      fragment: 'error=server_error&state=my-state',
    });
    expect(otherError).toEqual({
      success: false,
      error: 'Falha na autenticação com Google.',
    });
  });

  it('rejects missing id_token when state is valid', () => {
    const flow = getFlow();
    const attempt: GoogleLoginAttempt = {
      state: 'my-state',
      nonce: 'my-nonce',
      createdAt: Date.now(),
    };
    mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY] = JSON.stringify(attempt);

    const result = flow.processOAuthCallback({
      fragment: 'state=my-state',
    });

    expect(result).toEqual({
      success: false,
      error: 'Falha na autenticação: token não recebido.',
    });
  });

  it('returns Google Drive link code + state for backend exchange', () => {
    const flow = getFlow();
    const result = flow.processOAuthCallback({
      queryCode: 'drive-link-code',
      queryState: 'drive-link-state',
      fragment: '',
    });

    expect(result).toEqual({
      success: true,
      driveLink: { code: 'drive-link-code', state: 'drive-link-state' },
    });
  });

  it('rejects Google login when state is provided only via queryState instead of fragment', () => {
    const flow = getFlow();
    const attempt: GoogleLoginAttempt = {
      state: 'pending-state',
      nonce: 'pending-nonce',
      createdAt: Date.now(),
    };
    mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY] = JSON.stringify(attempt);

    // State is only in queryState, missing from fragment
    const result = flow.processOAuthCallback({
      fragment: 'id_token=valid-id-token',
      queryState: 'pending-state',
    });

    expect(result).toEqual({
      success: false,
      error: 'Tentativa de login inválida ou expirada.',
    });
    expect(mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY]).toBeUndefined();
  });

  it('replaces an older pending attempt when a new login starts', () => {
    const redirectFn = vi.fn();
    const flow = getFlow(redirectFn);

    flow.startGoogleLogin('http://localhost:5173/auth/callback');
    const firstAttempt: GoogleLoginAttempt = JSON.parse(mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY]!);

    flow.startGoogleLogin('http://localhost:5173/auth/callback');
    const secondAttempt: GoogleLoginAttempt = JSON.parse(mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY]!);

    expect(secondAttempt.state).not.toBe(firstAttempt.state);
    expect(secondAttempt.nonce).not.toBe(firstAttempt.nonce);
  });

  it('gives code and state precedence over a simultaneous login fragment', () => {
    const flow = getFlow();
    const attempt: GoogleLoginAttempt = {
      state: 'pending-state',
      nonce: 'pending-nonce',
      createdAt: Date.now(),
    };
    mockStorage[GOOGLE_LOGIN_ATTEMPT_KEY] = JSON.stringify(attempt);

    const result = flow.processOAuthCallback({
      queryCode: 'drive-code',
      queryState: 'drive-state',
      fragment: 'id_token=valid-id-token&state=pending-state',
    });

    expect(result).toEqual({
      success: true,
      driveLink: { code: 'drive-code', state: 'drive-state' },
    });
  });

  it('does not treat a provider error without code as Drive linking and rejects login', () => {
    const flow = getFlow();
    const result = flow.processOAuthCallback({
      queryError: 'access_denied',
      fragment: '',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.isDriveLink).toBeUndefined();
    }
  });

  it('captures and strips hash fragment synchronously and provides one-time transit consumption', () => {
    const replaceStateSpy = vi.spyOn(history, 'replaceState');
    window.location.hash = '#id_token=tok123&state=st456';

    const flow = getFlow();
    const captured = flow.captureAndStripOAuthFragment();

    expect(captured).toBe('#id_token=tok123&state=st456');
    expect(replaceStateSpy).toHaveBeenCalledWith(
      null,
      '',
      window.location.pathname + window.location.search,
    );

    // First consumption retrieves it
    expect(flow.consumeCapturedOAuthFragment()).toBe('#id_token=tok123&state=st456');
    // Subsequent consumption returns null (one-time use)
    expect(flow.consumeCapturedOAuthFragment()).toBeNull();

    replaceStateSpy.mockRestore();
  });

  it('strips sensitive hash fragment via history.replaceState immediately', () => {
    const replaceStateSpy = vi.spyOn(history, 'replaceState');
    const flow = getFlow();

    flow.stripFragment();

    expect(replaceStateSpy).toHaveBeenCalledWith(
      null,
      '',
      window.location.pathname + window.location.search,
    );
  });
});
