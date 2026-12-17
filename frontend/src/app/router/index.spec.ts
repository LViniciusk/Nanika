import { describe, expect, it, beforeEach, vi } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import { createAppRouter } from './index';
import { authState } from '@/entities/session/model/auth-state';
import { authSession } from '@/entities/session/api/auth-session';
import * as appConfigModule from '@/shared/config/app-config';

describe('Vue Router Configuration & Security Guards', () => {
  beforeEach(() => {
    appConfigModule.appConfig.pubshareEnabled = true;
    authState.setUnauthenticated();
    // `setUnauthenticated` does not clear a previous vault-unlocked binder.
    authState.bindVaultUnlocked(() => false);
    vi.spyOn(authSession, 'restoreSession').mockResolvedValue(false);
    vi.spyOn(appConfigModule, 'loadRuntimeConfig').mockResolvedValue();
  });

  it('redirects root (/) to /login when unauthenticated and to /drive/home when authenticated', async () => {
    const router = createAppRouter(createMemoryHistory());
    await router.push('/');
    await router.isReady();

    expect(router.currentRoute.value.path).toBe('/login');
    expect(router.currentRoute.value.name).toBe('login');

    authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);
    await router.push('/');
    expect(router.currentRoute.value.path).toBe('/drive/home');
  });

  it('redirects unauthenticated users from /drive/home to /login', async () => {
    const router = createAppRouter(createMemoryHistory());
    await router.push('/drive/home');
    await router.isReady();

    expect(router.currentRoute.value.path).toBe('/login');
  });

  it('preserves a protected destination across login and rejects an external destination', async () => {
    const router = createAppRouter(createMemoryHistory());
    await router.push('/drive/home/42');
    expect(router.currentRoute.value.query.redirect).toBe('/drive/home/42');
    authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);
    await router.push({ path: '/login', query: { redirect: '/drive/trash' } });
    expect(router.currentRoute.value.path).toBe('/drive/trash');
    await router.push({ path: '/login', query: { redirect: '//example.invalid' } });
    expect(router.currentRoute.value.path).toBe('/drive/home');
  });

  it('redirects unauthenticated users from /drive to /login', async () => {
    const router = createAppRouter(createMemoryHistory());
    await router.push('/drive');
    await router.isReady();

    expect(router.currentRoute.value.path).toBe('/login');
  });

  it('redirects onboarding users to /drive/setup when accessing /drive/home', async () => {
    authState.setAuthenticated({ email: 'bob@nanika.test', name: 'Bob', picture: '' }, false);

    const router = createAppRouter(createMemoryHistory());
    await router.push('/drive/home');
    await router.isReady();

    expect(router.currentRoute.value.path).toBe('/drive/setup');
  });

  it('allows onboarding users to access /drive/setup directly', async () => {
    authState.setAuthenticated({ email: 'bob@nanika.test', name: 'Bob', picture: '' }, false);

    const router = createAppRouter(createMemoryHistory());
    await router.push('/drive/setup');
    await router.isReady();

    expect(router.currentRoute.value.path).toBe('/drive/setup');
  });

  it('redirects locked users to /drive/home when accessing /drive/setup', async () => {
    authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

    const router = createAppRouter(createMemoryHistory());
    await router.push('/drive/setup');
    await router.isReady();

    expect(router.currentRoute.value.path).toBe('/drive/home');
  });

  it('allows locked users to access /drive/home for unlocking', async () => {
    authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);
    expect(authState.status.value).toBe('locked');

    const router = createAppRouter(createMemoryHistory());
    await router.push('/drive/home');
    await router.isReady();

    expect(router.currentRoute.value.path).toBe('/drive/home');
  });

  it('redirects unlocked users to /drive/home when accessing /drive/setup', async () => {
    authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);
    authState.bindVaultUnlocked(() => true);
    expect(authState.status.value).toBe('unlocked');

    const router = createAppRouter(createMemoryHistory());
    await router.push('/drive/setup');
    await router.isReady();

    expect(router.currentRoute.value.path).toBe('/drive/home');
  });

  it('allows unlocked users to access /drive/home directly', async () => {
    authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);
    authState.bindVaultUnlocked(() => true);
    expect(authState.status.value).toBe('unlocked');

    const router = createAppRouter(createMemoryHistory());
    await router.push('/drive/home');
    await router.isReady();

    expect(router.currentRoute.value.path).toBe('/drive/home');
  });

  it('redirects authenticated users away from /login to their landing page', async () => {
    authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

    const router = createAppRouter(createMemoryHistory());
    await router.push('/login');
    await router.isReady();

    expect(router.currentRoute.value.path).toBe('/drive/home');
  });

  it('allows access to public /login and /verify for unauthenticated users', async () => {
    const router = createAppRouter(createMemoryHistory());
    await router.push('/login');
    await router.isReady();

    expect(router.currentRoute.value.path).toBe('/login');
    expect(router.currentRoute.value.name).toBe('login');

    await router.push('/verify');
    expect(router.currentRoute.value.path).toBe('/verify');
  });

  it('captures and strips OAuth fragment synchronously in router guard before any async restoreSession await', async () => {
    const { oauthFlow } = await import('@/entities/session/lib/oauth-flow');
    const captureSpy = vi.spyOn(oauthFlow, 'captureAndStripOAuthFragment');

    // Make restoreSession slow/delayed
    let resolveRestore: () => void = () => {};
    vi.spyOn(authSession, 'restoreSession').mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveRestore = () => resolve(false);
        }),
    );

    // Reset status to loading to trigger guard restore
    authState.setLoading();

    const router = createAppRouter(createMemoryHistory());
    const navPromise = router.push('/auth/callback');
    await new Promise((r) => setTimeout(r, 10)); // allow router navigation to trigger guard

    // Synchronously before restoreSession settles:
    expect(captureSpy).toHaveBeenCalledOnce();

    resolveRestore();
    await navPromise;
    await router.isReady();

    expect(router.currentRoute.value.path).toBe('/auth/callback');
    captureSpy.mockRestore();
  });

  it('handles unknown nonexistent routes with not-found fallback', async () => {
    const router = createAppRouter(createMemoryHistory());
    await router.push('/random-unmapped-path');
    await router.isReady();

    expect(router.currentRoute.value.name).toBe('not-found');
    expect(router.currentRoute.value.path).toBe('/random-unmapped-path');
  });

  it('allows or blocks /pubshare and /drive/pubshare routes according to pubshareEnabled', async () => {
    const router = createAppRouter(createMemoryHistory());
    await router.push('/pubshare');
    expect(router.currentRoute.value.name).toBe('pubshare');

    await router.push('/login');
    appConfigModule.appConfig.pubshareEnabled = false;
    await router.push('/pubshare');
    expect(router.currentRoute.value.name).toBe('unimplemented');

    authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);
    await router.push('/drive/pubshare');
    expect(router.currentRoute.value.path).toBe('/drive/home');
  });
});
