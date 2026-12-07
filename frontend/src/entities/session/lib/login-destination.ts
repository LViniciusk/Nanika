import type { Router } from 'vue-router';

const RETURN_KEY = 'nanika.login-return';

export function loginDestination(router: Router, candidate: unknown): string {
  if (
    typeof candidate !== 'string' ||
    !/^\/(?!\/)/.test(candidate) ||
    candidate.includes('\\') ||
    [...candidate].some((character) => character < ' ')
  ) {
    return '/drive/home';
  }
  const resolved = router.resolve(candidate);
  return resolved.matched.some((record) => record.meta.requiresAuth)
    ? resolved.fullPath
    : '/drive/home';
}

export function rememberGoogleLoginDestination(path: string): void {
  try {
    sessionStorage.setItem(RETURN_KEY, path);
  } catch {
    /* Storage is optional. */
  }
}

export function consumeGoogleLoginDestination(router: Router): string {
  try {
    const path = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
    return loginDestination(router, path);
  } catch {
    return '/drive/home';
  }
}
