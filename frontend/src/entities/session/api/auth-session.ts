import {
  authState as defaultAuthState,
  type AuthState,
  type UserInfo,
} from '@/entities/session/model/auth-state';
import {
  createApiClient,
  type ApiClient,
  type ApiSessionContext,
  ApiError,
} from '@/shared/api/api-client';
import {
  oauthFlow as defaultOAuthFlow,
  type OAuthFlow,
  type ProcessOAuthCallbackParams,
} from '@/entities/session/lib/oauth-flow';
import {
  parseWithSchema,
  safeParseWithSchema,
  SchemaValidationError,
} from '@/shared/lib/validation';
import { jwtClaimsSchema, sessionsResponseSchema } from './session-schemas';

export interface AuthSessionOptions {
  authState?: AuthState;
  apiClient?: ApiClient;
  oauthFlow?: OAuthFlow;
  fetchFn?: typeof fetch;
  apiBaseUrl?: string;
}

export interface AuthResult {
  success: boolean;
  isVaultInitialized?: boolean;
  isUnverified?: boolean;
  isDriveLink?: boolean;
  autoVerified?: boolean;
  error?: string;
}

export interface LogoutResult {
  success: boolean;
  error?: string;
}

export interface SessionInfo {
  id: string;
  created_at: string;
  current: boolean;
  device_label?: string;
}

export interface SessionIdentity {
  userId: string;
  jti: string;
}

export interface ParsedTokenClaims {
  user: UserInfo;
  isVaultInitialized: boolean;
  sessionIdentity: SessionIdentity;
}

export function parseAndValidateTokenClaims(token: string): ParsedTokenClaims {
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('Token JWT ausente ou vazio.');
  }

  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error(
      'Estrutura de token JWT inválida: devem existir exatamente 3 partes delimitadas por ponto.',
    );
  }

  let payloadJson: string;
  try {
    let base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4) {
      base64 += '=';
    }
    payloadJson = decodeURIComponent(
      atob(base64)
        .split('')
        .map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
        .join(''),
    );
  } catch {
    throw new Error('Falha ao decodificar payload base64url do token JWT.');
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(payloadJson);
  } catch {
    throw new Error('Payload do token JWT não é um JSON válido.');
  }

  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error('Payload do token JWT deve ser um objeto JSON.');
  }

  const parsed = safeParseWithSchema(jwtClaimsSchema, decoded);
  if (!parsed.success) {
    const failedField = parsed.error.issues[0]?.path[0];
    if (failedField === 'email') {
      throw new Error('Token JWT inválido: campo email ausente ou vazio.');
    }
    if (failedField === 'is_vault_initialized') {
      throw new Error(
        'Token JWT inválido: campo is_vault_initialized ausente ou com tipo não booleano.',
      );
    }
    throw new SchemaValidationError(
      'JWT claims',
      parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    );
  }

  return {
    user: {
      email: parsed.data.email,
      name: parsed.data.name,
      picture: parsed.data.picture,
    },
    isVaultInitialized: parsed.data.is_vault_initialized,
    sessionIdentity: {
      userId: parsed.data.user_id,
      jti: parsed.data.jti,
    },
  };
}

export interface AuthSession {
  getToken: () => string | null;
  loginWithCredentials: (username: string, password: string) => Promise<AuthResult>;
  register: (username: string, email: string, password: string) => Promise<AuthResult>;
  verifyEmail: (token: string) => Promise<AuthResult>;
  loginWithGoogle: (redirectUri?: string) => boolean;
  handleOAuthCallback: (params: ProcessOAuthCallbackParams) => Promise<AuthResult>;
  restoreSession: () => Promise<boolean>;
  getSessions: () => Promise<SessionInfo[]>;
  updateProfile: (
    name: string,
    avatarUrl: string,
  ) => Promise<{ full_name?: string; avatar_url?: string }>;
  uploadProfilePic: (file: File) => Promise<{ avatar_url?: string }>;
  revokeSession: (sessionId: string) => Promise<void>;
  logout: () => Promise<LogoutResult>;
  logoutGlobal: () => Promise<LogoutResult>;
  handleUnauthorized: (context?: ApiSessionContext) => void;
  getApiClient: () => ApiClient;
  setTransientLogoutWarning: (message: string | null) => void;
  getTransientLogoutWarning: () => string | null;
  consumeTransientLogoutWarning: () => string | null;
  getSessionIdentity: () => SessionIdentity | null;
  isVaultInitialized: () => boolean;
  setIsVaultInitialized: (val: boolean) => void;
  onSessionInvalidated: (cb: () => void) => () => void;
}

export function createAuthSession(options: AuthSessionOptions = {}): AuthSession {
  const authState = options.authState ?? defaultAuthState;
  const oauthFlow = options.oauthFlow ?? defaultOAuthFlow;

  let inMemoryJwt: string | null = null;
  let generation = 0;
  let currentSessionIdentity: SessionIdentity | null = null;
  let isVaultInitializedVal = false;
  let sessionInvalidatedCallbacks: Array<() => void> = [];
  let restorePromise: Promise<boolean> | null = null;
  let pendingLogoutPromise: Promise<LogoutResult> | null = null;
  let transientLogoutWarning: string | null = null;

  function notifySessionInvalidated(): void {
    for (const cb of sessionInvalidatedCallbacks) {
      try {
        cb();
      } catch {
        // Prevent subscriber errors from bubbling
      }
    }
  }

  function onSessionInvalidated(cb: () => void): () => void {
    sessionInvalidatedCallbacks.push(cb);
    return () => {
      sessionInvalidatedCallbacks = sessionInvalidatedCallbacks.filter((c) => c !== cb);
    };
  }

  function getSessionIdentity(): SessionIdentity | null {
    return currentSessionIdentity ? { ...currentSessionIdentity } : null;
  }

  function isVaultInitialized(): boolean {
    return isVaultInitializedVal;
  }

  function setIsVaultInitialized(val: boolean): void {
    isVaultInitializedVal = val;
    authState.setVaultInitialized(val);
  }

  function setTransientLogoutWarning(message: string | null): void {
    transientLogoutWarning = message;
  }

  function getTransientLogoutWarning(): string | null {
    return transientLogoutWarning;
  }

  function consumeTransientLogoutWarning(): string | null {
    const warning = transientLogoutWarning;
    transientLogoutWarning = null;
    return warning;
  }

  function handleUnauthorized(context?: ApiSessionContext): void {
    if (context) {
      if (context.generation !== undefined && context.generation !== generation) {
        return;
      }
      if (context.token !== undefined && context.token !== inMemoryJwt) {
        return;
      }
    }
    if (inMemoryJwt === null && !authState.isAuthenticated.value) {
      return;
    }
    generation++;
    inMemoryJwt = null;
    currentSessionIdentity = null;
    isVaultInitializedVal = false;
    oauthFlow.clearPendingAttempt?.();
    notifySessionInvalidated();
    authState.setUnauthenticated();
  }

  const apiClient: ApiClient =
    options.apiClient ??
    createApiClient({
      apiBaseUrl: options.apiBaseUrl,
      fetchFn: options.fetchFn,
      getToken: () => inMemoryJwt,
      getSessionContext: () => ({ generation, token: inMemoryJwt }),
      refreshAuth: async (context) => {
        if (context) {
          if (context.generation !== undefined && context.generation !== generation) {
            return null;
          }
          if (context.token !== undefined && context.token !== inMemoryJwt) {
            return inMemoryJwt;
          }
        }
        const ok = await restoreSession();
        return ok ? inMemoryJwt : null;
      },
      onUnauthorized: (context) => {
        handleUnauthorized(context);
      },
      onForbidden: (context) => {
        if (context) {
          if (context.generation !== undefined && context.generation !== generation) {
            return;
          }
          if (context.token !== undefined && context.token !== inMemoryJwt) {
            return;
          }
        }
        authState.lock();
      },
    });

  function getToken(): string | null {
    return inMemoryJwt;
  }

  function getApiClient(): ApiClient {
    return apiClient;
  }

  async function loginWithCredentials(username: string, password: string): Promise<AuthResult> {
    if (pendingLogoutPromise) {
      try {
        await pendingLogoutPromise;
      } catch {
        // Continue even if remote logout failed
      }
    }

    const currentGen = ++generation;
    try {
      const res = await apiClient.post<{ token: string }>(
        '/login',
        { username, password },
        { withCredentials: true, bypassLogout: true },
      );

      if (currentGen !== generation) {
        return { success: false, error: 'Sessão cancelada por operação posterior.' };
      }

      if (!res || typeof res.token !== 'string') {
        return { success: false, error: 'Resposta de autenticação inválida.' };
      }

      let claims: ParsedTokenClaims;
      try {
        claims = parseAndValidateTokenClaims(res.token);
      } catch {
        inMemoryJwt = null;
        currentSessionIdentity = null;
        isVaultInitializedVal = false;
        notifySessionInvalidated();
        authState.setUnauthenticated();
        return { success: false, error: 'Token JWT inválido recebido do servidor.' };
      }

      if (currentSessionIdentity) {
        notifySessionInvalidated();
      }

      inMemoryJwt = res.token;
      currentSessionIdentity = claims.sessionIdentity;
      isVaultInitializedVal = claims.isVaultInitialized;
      oauthFlow.clearPendingAttempt?.();
      authState.setAuthenticated(claims.user, claims.isVaultInitialized);
      return { success: true, isVaultInitialized: claims.isVaultInitialized };
    } catch (err: unknown) {
      if (currentGen === generation) {
        inMemoryJwt = null;
        currentSessionIdentity = null;
        isVaultInitializedVal = false;
        notifySessionInvalidated();
        authState.setUnauthenticated();
      }

      if (err instanceof ApiError) {
        const data = err.data as { code?: unknown; error?: unknown } | null;
        if (
          err.status === 403 &&
          (data?.code === 'EMAIL_NOT_VERIFIED' ||
            data?.error === 'Conta nao verificada. Verifique seu e-mail')
        ) {
          return {
            success: false,
            isUnverified: true,
            error: 'Conta não verificada. Verifique seu e-mail.',
          };
        }
        if (err.status === 403 && typeof data?.error !== 'string') {
          return {
            success: false,
            error:
              'Acesso negado pelo servidor (403). Se o site pedir autenticação, reabra a página e entre por ela.',
          };
        }
        if (err.status >= 500) {
          return {
            success: false,
            error: 'O serviço de login está indisponível. Tente novamente em instantes.',
          };
        }
        return {
          success: false,
          error:
            typeof err.data === 'object' && err.data && 'error' in err.data
              ? String((err.data as { error: unknown }).error)
              : err.message || 'Credenciais inválidas.',
        };
      }
      return { success: false, error: 'Erro de conexão com o servidor.' };
    }
  }

  async function updateProfile(
    name: string,
    avatarUrl: string,
  ): Promise<{ full_name?: string; avatar_url?: string }> {
    return apiClient.put<{ full_name?: string; avatar_url?: string }>(
      '/users/me/profile',
      { full_name: name, avatar_url: avatarUrl },
      { withCredentials: true },
    );
  }

  async function uploadProfilePic(file: File): Promise<{ avatar_url?: string }> {
    const formData = new FormData();
    formData.append('image', file);
    return apiClient.post<{ avatar_url?: string }>('/users/me/profile-pic', formData, {
      withCredentials: true,
    });
  }

  async function register(username: string, email: string, password: string): Promise<AuthResult> {
    try {
      const res = await apiClient.post<{ auto_verified?: boolean }>(
        '/register',
        {
          username,
          email,
          password,
        },
        { withCredentials: true },
      );
      return { success: true, autoVerified: res?.auto_verified === true };
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        return {
          success: false,
          error:
            typeof err.data === 'object' && err.data && 'error' in err.data
              ? String((err.data as { error: unknown }).error)
              : err.message || 'Erro ao registrar.',
        };
      }
      return { success: false, error: 'Erro de conexão com o servidor.' };
    }
  }

  async function verifyEmail(token: string): Promise<AuthResult> {
    try {
      await apiClient.get(`/verify?token=${encodeURIComponent(token)}`, {
        withCredentials: true,
      });
      return { success: true };
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        return {
          success: false,
          error:
            typeof err.data === 'object' && err.data && 'error' in err.data
              ? String((err.data as { error: unknown }).error)
              : err.message || 'Código inválido ou expirado.',
        };
      }
      return { success: false, error: 'Erro de conexão com o servidor.' };
    }
  }

  function loginWithGoogle(redirectUri?: string): boolean {
    const defaultUri =
      typeof window !== 'undefined'
        ? `${window.location.origin}/auth/callback`
        : 'http://localhost:5173/auth/callback';
    return oauthFlow.startGoogleLogin(redirectUri || defaultUri);
  }

  async function handleOAuthCallback(params: ProcessOAuthCallbackParams): Promise<AuthResult> {
    if (pendingLogoutPromise) {
      try {
        await pendingLogoutPromise;
      } catch {
        // Continue even if remote logout failed
      }
    }

    oauthFlow.stripFragment();

    const oauthResult = oauthFlow.processOAuthCallback(params);
    if (!oauthResult.success) {
      return {
        success: false,
        error: oauthResult.error,
        isDriveLink: oauthResult.isDriveLink,
      };
    }

    if ('driveLink' in oauthResult) {
      try {
        await apiClient.post(
          '/api/storage/google/link',
          {
            auth_code: oauthResult.driveLink.code,
            state: oauthResult.driveLink.state,
          },
          { withCredentials: true, bypassLogout: true },
        );
        return { success: true, isDriveLink: true };
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          return {
            success: false,
            isDriveLink: true,
            error:
              typeof err.data === 'object' && err.data && 'error' in err.data
                ? String((err.data as { error: unknown }).error)
                : err.message || 'Falha ao vincular o Google Drive.',
          };
        }
        return {
          success: false,
          isDriveLink: true,
          error: 'Falha de conexão ao vincular o Google Drive.',
        };
      }
    }

    const currentGen = ++generation;
    try {
      const res = await apiClient.post<{ token: string }>(
        '/api/auth/google',
        {
          id_token: oauthResult.idToken,
          nonce: oauthResult.nonce,
        },
        { withCredentials: true, bypassLogout: true },
      );

      if (currentGen !== generation) {
        return { success: false, error: 'Sessão cancelada por operação posterior.' };
      }

      if (!res || typeof res.token !== 'string') {
        return { success: false, error: 'Resposta de autenticação inválida.' };
      }

      let claims: ParsedTokenClaims;
      try {
        claims = parseAndValidateTokenClaims(res.token);
      } catch {
        inMemoryJwt = null;
        currentSessionIdentity = null;
        isVaultInitializedVal = false;
        notifySessionInvalidated();
        authState.setUnauthenticated();
        return { success: false, error: 'Token JWT inválido recebido do servidor.' };
      }

      if (currentSessionIdentity) {
        notifySessionInvalidated();
      }

      inMemoryJwt = res.token;
      currentSessionIdentity = claims.sessionIdentity;
      isVaultInitializedVal = claims.isVaultInitialized;
      oauthFlow.clearPendingAttempt?.();
      authState.setAuthenticated(claims.user, claims.isVaultInitialized);
      return { success: true, isVaultInitialized: claims.isVaultInitialized };
    } catch (err: unknown) {
      if (currentGen === generation) {
        inMemoryJwt = null;
        currentSessionIdentity = null;
        isVaultInitializedVal = false;
        notifySessionInvalidated();
        authState.setUnauthenticated();
      }

      if (err instanceof ApiError) {
        return {
          success: false,
          error:
            typeof err.data === 'object' && err.data && 'error' in err.data
              ? String((err.data as { error: unknown }).error)
              : err.message || 'Falha na autenticação com Google.',
        };
      }
      return { success: false, error: 'Falha na autenticação com Google.' };
    }
  }

  async function restoreSession(): Promise<boolean> {
    if (pendingLogoutPromise) {
      try {
        await pendingLogoutPromise;
      } catch {
        // Continue even if remote logout failed
      }
    }

    if (restorePromise) {
      return restorePromise;
    }

    const currentGen = generation;
    restorePromise = (async () => {
      try {
        const res = await apiClient.get<{ token: string }>('/api/auth/refresh', {
          withCredentials: true,
          bypassLogout: true,
        });

        if (currentGen !== generation) {
          return false;
        }

        if (!res || typeof res.token !== 'string') {
          inMemoryJwt = null;
          currentSessionIdentity = null;
          isVaultInitializedVal = false;
          notifySessionInvalidated();
          authState.setUnauthenticated();
          return false;
        }

        let claims: ParsedTokenClaims;
        try {
          claims = parseAndValidateTokenClaims(res.token);
        } catch {
          inMemoryJwt = null;
          currentSessionIdentity = null;
          isVaultInitializedVal = false;
          notifySessionInvalidated();
          authState.setUnauthenticated();
          return false;
        }

        const isSameSession =
          currentSessionIdentity !== null &&
          currentSessionIdentity.userId === claims.sessionIdentity.userId &&
          currentSessionIdentity.jti === claims.sessionIdentity.jti;

        if (!isSameSession && currentSessionIdentity !== null) {
          notifySessionInvalidated();
        }

        inMemoryJwt = res.token;
        currentSessionIdentity = claims.sessionIdentity;
        isVaultInitializedVal = claims.isVaultInitialized;
        authState.setAuthenticated(claims.user, claims.isVaultInitialized);
        return true;
      } catch {
        if (currentGen === generation) {
          inMemoryJwt = null;
          currentSessionIdentity = null;
          isVaultInitializedVal = false;
          notifySessionInvalidated();
          authState.setUnauthenticated();
        }
        return false;
      } finally {
        restorePromise = null;
      }
    })();

    return restorePromise;
  }

  async function getSessions(): Promise<SessionInfo[]> {
    const res = await apiClient.get<{ sessions?: SessionInfo[] }>('/sessions', {
      withCredentials: true,
    });
    return parseWithSchema(sessionsResponseSchema, res ?? {}, 'GET /sessions').sessions ?? [];
  }

  async function revokeSession(sessionId: string): Promise<void> {
    await apiClient.delete(`/sessions/${encodeURIComponent(sessionId)}`, {
      withCredentials: true,
    });
  }

  async function logout(): Promise<LogoutResult> {
    const token = inMemoryJwt;
    generation++;
    inMemoryJwt = null;
    currentSessionIdentity = null;
    isVaultInitializedVal = false;
    oauthFlow.clearPendingAttempt?.();
    notifySessionInvalidated();
    authState.setUnauthenticated();

    if (!token) {
      return { success: true };
    }

    const logoutOp = (async (): Promise<LogoutResult> => {
      try {
        await apiClient.post(
          '/logout',
          {},
          {
            headers: { Authorization: `Bearer ${token}` },
            withCredentials: true,
            bypassLogout: true,
          },
        );
        return { success: true };
      } catch (err: unknown) {
        const errorMsg =
          err instanceof ApiError
            ? err.message
            : 'Encerramento remoto da sessão não foi confirmado.';
        return { success: false, error: errorMsg };
      }
    })();

    pendingLogoutPromise = logoutOp;
    logoutOp.finally(() => {
      if (pendingLogoutPromise === logoutOp) {
        pendingLogoutPromise = null;
      }
    });

    return logoutOp;
  }

  async function logoutGlobal(): Promise<LogoutResult> {
    const token = inMemoryJwt;
    generation++;
    inMemoryJwt = null;
    currentSessionIdentity = null;
    isVaultInitializedVal = false;
    oauthFlow.clearPendingAttempt?.();
    notifySessionInvalidated();
    authState.setUnauthenticated();

    if (!token) {
      return { success: true };
    }

    const logoutOp = (async (): Promise<LogoutResult> => {
      try {
        await apiClient.post(
          '/logout/global',
          {},
          {
            headers: { Authorization: `Bearer ${token}` },
            withCredentials: true,
            bypassLogout: true,
          },
        );
        return { success: true };
      } catch (err: unknown) {
        const errorMsg =
          err instanceof ApiError
            ? err.message
            : 'Encerramento remoto da sessão não foi confirmado.';
        return { success: false, error: errorMsg };
      }
    })();

    pendingLogoutPromise = logoutOp;
    logoutOp.finally(() => {
      if (pendingLogoutPromise === logoutOp) {
        pendingLogoutPromise = null;
      }
    });

    return logoutOp;
  }

  return {
    getToken,
    loginWithCredentials,
    updateProfile,
    uploadProfilePic,
    register,
    verifyEmail,
    loginWithGoogle,
    handleOAuthCallback,
    restoreSession,
    getSessions,
    revokeSession,
    logout,
    logoutGlobal,
    handleUnauthorized,
    getApiClient,
    setTransientLogoutWarning,
    getTransientLogoutWarning,
    consumeTransientLogoutWarning,
    getSessionIdentity,
    isVaultInitialized,
    setIsVaultInitialized,
    onSessionInvalidated,
  };
}

export const authSession = createAuthSession();
