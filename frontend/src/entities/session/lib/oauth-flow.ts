import { appConfig } from '@/shared/config/app-config';

export const GOOGLE_LOGIN_ATTEMPT_KEY = 'nanika.google-login-attempt';
export const GOOGLE_LOGIN_ATTEMPT_MAX_AGE_MS = 10 * 60 * 1000;

export interface GoogleLoginAttempt {
  state: string;
  nonce: string;
  createdAt: number;
}

export interface OAuthFlowOptions {
  googleClientId?: string;
  sessionStorage?: Storage;
  redirectFn?: (url: string) => void;
}

export interface ProcessOAuthCallbackParams {
  fragment?: string;
  queryCode?: string | null;
  queryState?: string | null;
  queryError?: string | null;
}

export type ProcessOAuthCallbackResult =
  | { success: true; idToken: string; nonce: string }
  | { success: true; driveLink: { code: string; state: string } }
  | { success: false; error: string; isDriveLink?: boolean };

export interface OAuthFlow {
  startGoogleLogin: (redirectUri: string) => boolean;
  processOAuthCallback: (params: ProcessOAuthCallbackParams) => ProcessOAuthCallbackResult;
  clearPendingAttempt?: () => void;
  stripFragment: () => void;
  stripOAuthQueryParams?: () => void;
  captureAndStripOAuthFragment: () => string | null;
  consumeCapturedOAuthFragment: () => string | null;
}

export function createOAuthFlow(options: OAuthFlowOptions = {}): OAuthFlow {
  let capturedTransitFragment: string | null = null;
  const storage =
    options.sessionStorage ?? (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
  const redirectFn =
    options.redirectFn ??
    ((url: string) => {
      if (typeof window !== 'undefined') {
        window.location.href = url;
      }
    });

  function startGoogleLogin(redirectUri: string): boolean {
    const googleClientId = options.googleClientId ?? appConfig.googleClientId;
    if (!storage || !googleClientId) {
      return false;
    }

    let state: string;
    let nonce: string;
    try {
      state = crypto.randomUUID();
      nonce = crypto.randomUUID();
    } catch {
      return false;
    }

    const attempt: GoogleLoginAttempt = {
      state,
      nonce,
      createdAt: Date.now(),
    };

    try {
      storage.removeItem(GOOGLE_LOGIN_ATTEMPT_KEY);
      storage.setItem(GOOGLE_LOGIN_ATTEMPT_KEY, JSON.stringify(attempt));
    } catch {
      try {
        storage.removeItem(GOOGLE_LOGIN_ATTEMPT_KEY);
      } catch {
        // storage completely unusable
      }
      return false;
    }

    const params = new URLSearchParams({
      client_id: googleClientId,
      redirect_uri: redirectUri,
      response_type: 'id_token token',
      scope: 'openid email profile https://www.googleapis.com/auth/drive.file',
      nonce: attempt.nonce,
      state: attempt.state,
      prompt: 'select_account',
    });

    redirectFn(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
    return true;
  }

  function consumeAttempt(): GoogleLoginAttempt | null {
    if (!storage) return null;
    let raw: string | null = null;
    try {
      raw = storage.getItem(GOOGLE_LOGIN_ATTEMPT_KEY);
      storage.removeItem(GOOGLE_LOGIN_ATTEMPT_KEY);
    } catch {
      return null;
    }

    if (!raw) return null;

    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      const candidate = parsed as Partial<GoogleLoginAttempt>;
      const now = Date.now();
      if (
        typeof candidate.state !== 'string' ||
        candidate.state.length === 0 ||
        typeof candidate.nonce !== 'string' ||
        candidate.nonce.length === 0 ||
        typeof candidate.createdAt !== 'number' ||
        !Number.isFinite(candidate.createdAt) ||
        candidate.createdAt > now ||
        now - candidate.createdAt > GOOGLE_LOGIN_ATTEMPT_MAX_AGE_MS
      ) {
        return null;
      }

      return {
        state: candidate.state,
        nonce: candidate.nonce,
        createdAt: candidate.createdAt,
      };
    } catch {
      return null;
    }
  }

  function stripFragment(): void {
    if (typeof window !== 'undefined' && typeof history !== 'undefined') {
      try {
        history.replaceState(null, '', window.location.pathname + window.location.search);
      } catch {
        // fail silent if history unavailable
      }
    }
  }

  function stripOAuthQueryParams(): void {
    if (typeof window === 'undefined' || typeof history === 'undefined') return;
    try {
      const url = new URL(window.location.href);
      let mutated = false;
      for (const param of ['code', 'state', 'error', 'scope']) {
        if (url.searchParams.has(param)) {
          url.searchParams.delete(param);
          mutated = true;
        }
      }
      if (mutated) {
        const nextSearch = url.searchParams.toString();
        history.replaceState(
          null,
          '',
          url.pathname + (nextSearch ? `?${nextSearch}` : '') + url.hash,
        );
      }
    } catch {
      // fail silent if history unavailable
    }
  }

  function captureAndStripOAuthFragment(): string | null {
    if (typeof window !== 'undefined' && window.location && window.location.hash) {
      const fragment = window.location.hash;
      if (fragment.length > 1) {
        capturedTransitFragment = fragment;
        stripFragment();
        return fragment;
      }
    }
    return null;
  }

  function consumeCapturedOAuthFragment(): string | null {
    const fragment = capturedTransitFragment;
    capturedTransitFragment = null;
    return fragment;
  }

  function processOAuthCallback(params: ProcessOAuthCallbackParams): ProcessOAuthCallbackResult {
    // 1. Google Drive storage linking uses the authorization-code flow.
    if (params.queryCode) {
      if (!params.queryState) {
        return {
          success: false,
          error: 'Estado de vinculação do Google Drive ausente.',
          isDriveLink: true,
        };
      }
      return {
        success: true,
        driveLink: { code: params.queryCode, state: params.queryState },
      };
    }

    // 2. Consume attempt immediately to prevent replay
    const attempt = consumeAttempt();

    const cleanFragment = (params.fragment || '').replace(/^#/, '');
    const fragmentParams = new URLSearchParams(cleanFragment);

    const idToken = fragmentParams.get('id_token');
    // State for Google Login MUST strictly come from fragment
    const returnedState = fragmentParams.get('state');
    const providerError = fragmentParams.get('error') || params.queryError;

    if (!attempt || !returnedState || returnedState !== attempt.state) {
      return {
        success: false,
        error: 'Tentativa de login inválida ou expirada.',
      };
    }

    if (providerError) {
      return {
        success: false,
        error:
          providerError === 'access_denied'
            ? 'Acesso negado. Tente novamente.'
            : 'Falha na autenticação com Google.',
      };
    }

    if (!idToken) {
      return {
        success: false,
        error: 'Falha na autenticação: token não recebido.',
      };
    }

    return {
      success: true,
      idToken,
      nonce: attempt.nonce,
    };
  }

  function clearPendingAttempt(): void {
    try {
      storage?.removeItem(GOOGLE_LOGIN_ATTEMPT_KEY);
    } catch {
      // ignore storage errors
    }
  }

  return {
    startGoogleLogin,
    processOAuthCallback,
    clearPendingAttempt,
    stripFragment,
    stripOAuthQueryParams,
    captureAndStripOAuthFragment,
    consumeCapturedOAuthFragment,
  };
}

export const oauthFlow = createOAuthFlow();
