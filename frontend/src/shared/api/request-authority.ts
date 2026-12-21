export function isUrlWithinBase(
  requestUrl: string,
  configuredBase: string,
  browserOrigin?: string,
): boolean {
  if (!configuredBase || typeof configuredBase !== 'string') {
    return false;
  }

  const trimmedBase = configuredBase.trim();
  if (trimmedBase === '' || trimmedBase === '/') {
    return false;
  }

  const origin =
    browserOrigin !== undefined
      ? browserOrigin
      : typeof globalThis !== 'undefined' && globalThis.location?.origin
        ? globalThis.location.origin
        : undefined;

  if (!origin) {
    return false;
  }

  try {
    const request = new URL(requestUrl, origin);
    const base = new URL(trimmedBase, origin);

    if (request.origin !== base.origin) return false;

    const basePath = base.pathname.replace(/\/+$/, '') || '/';
    if (basePath === '/' && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmedBase)) {
      return false;
    }

    return (
      basePath === '/' ||
      request.pathname === basePath ||
      request.pathname.startsWith(`${basePath}/`)
    );
  } catch {
    return false;
  }
}
