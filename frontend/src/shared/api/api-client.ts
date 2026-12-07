import { acceptTelemetryCapability } from '@/shared/lib/observability/browser-telemetry';
import { isUrlWithinBase } from './request-authority';
import { appConfig } from '@/shared/config/app-config';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly data: unknown,
    message?: string,
  ) {
    super(
      message ||
        (typeof data === 'object' && data && 'error' in data
          ? String((data as { error: unknown }).error)
          : `HTTP ${status}`),
    );
    this.name = 'ApiError';
  }
}

export interface RequestOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  withCredentials?: boolean;
  bypassLogout?: boolean;
  responseType?: 'json' | 'text' | 'blob' | 'arrayBuffer';
}

export interface ApiSessionContext {
  generation?: number;
  token?: string | null;
}

export interface ApiClientOptions {
  apiBaseUrl?: string;
  uploadApiUrl?: string;
  getToken?: () => string | null;
  getSessionContext?: () => ApiSessionContext;
  refreshAuth?: (context?: ApiSessionContext) => Promise<string | null>;
  onUnauthorized?: (context?: ApiSessionContext) => void;
  onForbidden?: (context?: ApiSessionContext) => void;
  fetchFn?: typeof fetch;
}

export interface ApiClient {
  request<T = unknown>(pathOrUrl: string, options?: RequestOptions): Promise<T>;
  get<T = unknown>(pathOrUrl: string, options?: RequestOptions): Promise<T>;
  post<T = unknown>(pathOrUrl: string, body?: unknown, options?: RequestOptions): Promise<T>;
  put<T = unknown>(pathOrUrl: string, body?: unknown, options?: RequestOptions): Promise<T>;
  delete<T = unknown>(pathOrUrl: string, options?: RequestOptions): Promise<T>;
}

export function createApiClient(clientOptions: ApiClientOptions = {}): ApiClient {
  const rawApiBase = clientOptions.apiBaseUrl ?? appConfig.apiUrl;
  const apiBaseUrl =
    typeof rawApiBase === 'string' && rawApiBase.trim().length > 0 && rawApiBase.trim() !== '/'
      ? rawApiBase.trim()
      : '/backend';
  const getToken = clientOptions.getToken ?? (() => null);
  const refreshAuth = clientOptions.refreshAuth;
  const onUnauthorized = clientOptions.onUnauthorized;
  const onForbidden = clientOptions.onForbidden;
  const fetchFn = clientOptions.fetchFn ?? globalThis.fetch.bind(globalThis);

  function isNanikaAuthority(url: string): boolean {
    const uploadApiUrl = (
      clientOptions.uploadApiUrl ?? (clientOptions.apiBaseUrl ? null : appConfig.uploadApiUrl)
    )?.trim();
    return (
      isUrlWithinBase(url, apiBaseUrl) ||
      Boolean(uploadApiUrl && uploadApiUrl !== '/' && isUrlWithinBase(url, uploadApiUrl))
    );
  }

  function extractPathname(url: string): string {
    try {
      const origin =
        typeof globalThis !== 'undefined' && globalThis.location?.origin
          ? globalThis.location.origin
          : 'http://localhost';
      return new URL(url, origin).pathname;
    } catch {
      return url;
    }
  }

  function isPublicNanikaEndpoint(url: string): boolean {
    const pathname = extractPathname(url);
    return pathname.includes('/share/') || pathname.includes('/pubshare');
  }

  function isAuthCredentialEndpoint(url: string): boolean {
    const pathname = extractPathname(url);
    return pathname.endsWith('/login') || pathname.endsWith('/register');
  }

  function resolveUrl(pathOrUrl: string): string {
    if (/^[a-z][a-z0-9+.-]*:/i.test(pathOrUrl)) {
      return pathOrUrl;
    }
    const base = apiBaseUrl.replace(/\/+$/, '');
    const cleanPath = pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`;
    if (cleanPath === base || cleanPath.startsWith(`${base}/`)) {
      return cleanPath;
    }
    return `${base}${cleanPath}`;
  }

  async function request<T = unknown>(pathOrUrl: string, options: RequestOptions = {}): Promise<T> {
    const {
      body: rawBody,
      withCredentials,
      bypassLogout,
      responseType,
      headers: optionHeaders,
      redirect: optionRedirect,
      ...restOptions
    } = options;
    const targetUrl = resolveUrl(pathOrUrl);
    const isNanika = isNanikaAuthority(targetUrl);

    const headers = new Headers(optionHeaders);

    let body: BodyInit | null | undefined;
    if (rawBody !== undefined && rawBody !== null) {
      if (
        typeof rawBody === 'string' ||
        rawBody instanceof Blob ||
        rawBody instanceof ArrayBuffer ||
        ArrayBuffer.isView(rawBody) ||
        rawBody instanceof FormData ||
        rawBody instanceof URLSearchParams ||
        (typeof ReadableStream !== 'undefined' && rawBody instanceof ReadableStream)
      ) {
        body = rawBody as BodyInit;
      } else {
        body = JSON.stringify(rawBody);
        if (!headers.has('Content-Type')) {
          headers.set('Content-Type', 'application/json');
        }
      }
    }

    const sessionContext: ApiSessionContext = clientOptions.getSessionContext
      ? clientOptions.getSessionContext()
      : { token: getToken() };

    if (isNanika) {
      const token = sessionContext.token ?? getToken();
      if (token && !headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${token}`);
      }
    }

    const credentials: RequestCredentials = isNanika && withCredentials ? 'include' : 'omit';

    const redirect: RequestRedirect = isNanika ? 'error' : (optionRedirect ?? 'follow');

    const isReplayableBody = !(
      typeof ReadableStream !== 'undefined' && rawBody instanceof ReadableStream
    );

    let activeSessionContext = sessionContext;
    let retriedAuth = false;
    let response: Response;

    while (true) {
      const init: RequestInit = {
        ...restOptions,
        headers,
        body,
        credentials,
        redirect,
      };

      response = await fetchFn(targetUrl, init);

      if (isNanika && response.redirected && !isNanikaAuthority(response.url)) {
        throw new ApiError(0, null, 'Unauthorized redirect destination');
      }

      if (
        response.status === 401 &&
        !retriedAuth &&
        isReplayableBody &&
        refreshAuth &&
        isNanika &&
        !bypassLogout &&
        !isPublicNanikaEndpoint(targetUrl) &&
        !isAuthCredentialEndpoint(targetUrl) &&
        !restOptions.signal?.aborted
      ) {
        retriedAuth = true;
        const refreshedToken = await refreshAuth(activeSessionContext);
        if (refreshedToken) {
          headers.set('Authorization', `Bearer ${refreshedToken}`);
          activeSessionContext = clientOptions.getSessionContext
            ? clientOptions.getSessionContext()
            : { ...activeSessionContext, token: refreshedToken };
          continue;
        }
      }
      break;
    }

    if (isNanika) acceptTelemetryCapability(response);

    if (!response.ok) {
      let errorData: unknown = null;
      try {
        const text = await response.text();
        try {
          errorData = JSON.parse(text);
        } catch {
          errorData = text;
        }
      } catch {
        errorData = null;
      }

      if (isNanika && !bypassLogout && !isPublicNanikaEndpoint(targetUrl)) {
        if (response.status === 401) {
          onUnauthorized?.(activeSessionContext);
        } else if (response.status === 403 && !isAuthCredentialEndpoint(targetUrl)) {
          onForbidden?.(activeSessionContext);
        }
      }

      throw new ApiError(response.status, errorData);
    }

    if (response.status === 204) {
      return undefined as unknown as T;
    }

    if (responseType === 'blob') {
      return (await response.blob()) as unknown as T;
    }

    if (responseType === 'arrayBuffer') {
      return (await response.arrayBuffer()) as unknown as T;
    }

    if (responseType === 'text') {
      return (await response.text()) as unknown as T;
    }

    const contentType = response.headers.get('Content-Type') || '';
    if (contentType.includes('application/json')) {
      const text = await response.text();
      return text.length > 0 ? (JSON.parse(text) as T) : (null as unknown as T);
    }

    const text = await response.text();
    return text as unknown as T;
  }

  return {
    request,
    get<T = unknown>(pathOrUrl: string, options?: RequestOptions): Promise<T> {
      return request<T>(pathOrUrl, { ...options, method: 'GET' });
    },
    post<T = unknown>(pathOrUrl: string, body?: unknown, options?: RequestOptions): Promise<T> {
      return request<T>(pathOrUrl, { ...options, method: 'POST', body });
    },
    put<T = unknown>(pathOrUrl: string, body?: unknown, options?: RequestOptions): Promise<T> {
      return request<T>(pathOrUrl, { ...options, method: 'PUT', body });
    },
    delete<T = unknown>(pathOrUrl: string, options?: RequestOptions): Promise<T> {
      return request<T>(pathOrUrl, { ...options, method: 'DELETE' });
    },
  };
}
