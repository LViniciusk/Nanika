import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import AuthCallbackPage from './AuthCallbackPage.vue';
import { authSession } from '@/entities/session/api/auth-session';

describe('AuthCallbackPage.vue', () => {
  let router: ReturnType<typeof createRouter>;

  beforeEach(() => {
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/auth/callback', component: AuthCallbackPage },
        { path: '/login', component: { template: '<div>Login</div>' } },
        { path: '/drive/home', component: { template: '<div>Drive Home</div>' } },
        { path: '/drive/setup', component: { template: '<div>Drive Setup</div>' } },
      ],
    });
  });

  it('handles successful Google OAuth login and redirects to /drive/home', async () => {
    vi.spyOn(authSession, 'handleOAuthCallback').mockResolvedValueOnce({
      success: true,
      isVaultInitialized: true,
    });

    router.push('/auth/callback#id_token=mock&state=mock');
    await router.isReady();

    mount(AuthCallbackPage, {
      global: { plugins: [router] },
    });
    await flushPromises();

    expect(authSession.handleOAuthCallback).toHaveBeenCalledOnce();
    expect(router.currentRoute.value.path).toBe('/drive/home');
  });

  it('redirects to /drive/setup when vault is uninitialized', async () => {
    vi.spyOn(authSession, 'handleOAuthCallback').mockResolvedValueOnce({
      success: true,
      isVaultInitialized: false,
    });

    router.push('/auth/callback#id_token=mock&state=mock');
    await router.isReady();

    mount(AuthCallbackPage, {
      global: { plugins: [router] },
    });
    await flushPromises();

    expect(router.currentRoute.value.path).toBe('/drive/setup');
  });

  it('displays error message and allows returning to login on failure', async () => {
    vi.spyOn(authSession, 'handleOAuthCallback').mockResolvedValueOnce({
      success: false,
      error: 'Tentativa de login inválida ou expirada.',
    });

    router.push('/auth/callback');
    await router.isReady();

    const wrapper = mount(AuthCallbackPage, {
      global: { plugins: [router] },
    });
    await flushPromises();

    expect(wrapper.text()).toContain('Tentativa de login inválida ou expirada.');
    const retryBtn = wrapper.find('.retry-btn');
    expect(retryBtn.exists()).toBe(true);

    await retryBtn.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/login');
  });

  it('redirects to the drive after a successful Google Drive link callback', async () => {
    vi.spyOn(authSession, 'handleOAuthCallback').mockResolvedValueOnce({
      success: true,
      isDriveLink: true,
    });

    router.push('/auth/callback?code=mock-code&state=mock-state');
    await router.isReady();

    mount(AuthCallbackPage, {
      global: { plugins: [router] },
    });
    await flushPromises();

    expect(router.currentRoute.value.path).toBe('/drive/home');
    expect(router.currentRoute.value.query['drive_linked']).toBe('success');
  });
});
