import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import LoginPage from './LoginPage.vue';
import { authSession } from '@/entities/session/api/auth-session';
import { authState } from '@/entities/session/model/auth-state';
import { appConfig } from '@/shared/config/app-config';

describe('LoginPage.vue', () => {
  let router: ReturnType<typeof createRouter>;

  afterEach(() => {
    appConfig.googleClientId = null;
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  beforeEach(() => {
    appConfig.googleClientId = 'test-google-client-id';
    authState.setUnauthenticated();
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/login', component: LoginPage },
        { path: '/register', component: LoginPage },
        { path: '/verify', component: LoginPage },
        { path: '/drive/home', component: { template: '<div>Drive Home</div>' } },
        { path: '/drive/setup', component: { template: '<div>Drive Setup</div>' } },
      ],
    });
  });

  it('adds Google login when the instance supplies its Client ID', async () => {
    appConfig.googleClientId = null;
    router.push('/login');
    await router.isReady();

    const wrapper = mount(LoginPage, {
      global: { plugins: [router] },
    });

    expect(wrapper.find('input[placeholder="E-mail ou Usuário"]').exists()).toBe(true);
    expect(wrapper.find('input[placeholder="Senha"]').exists()).toBe(true);
    expect(wrapper.find('button.primary-btn').text()).toContain('Fazer Login');
    expect(wrapper.find('button.google-signin-btn').exists()).toBe(false);

    appConfig.googleClientId = 'instance-google-client-id';
    await flushPromises();
    expect(wrapper.find('button.google-signin-btn').text()).toContain('Entrar com Google');
    wrapper.unmount();
  });

  it.each(['alice', 'alice@example.test'])(
    'enables login with %s and a password',
    async (identifier) => {
      await router.push('/login');
      const wrapper = mount(LoginPage, { global: { plugins: [router] } });
      const submit = wrapper.get<HTMLButtonElement>('button[type="submit"]');
      const login = wrapper.get('input[autocomplete="username"]');

      await login.setValue(identifier);
      expect(submit.element.disabled).toBe(true);
      await wrapper.get('input[autocomplete="current-password"]').setValue('temporary-pass');
      expect(submit.element.disabled).toBe(false);
      await login.setValue('');
      expect(submit.element.disabled).toBe(true);
      wrapper.unmount();
    },
  );

  it('opens registration on its own URL and only prefills the matching e-mail field', async () => {
    await router.push('/login');
    const wrapper = mount(LoginPage, { global: { plugins: [router] } });
    await wrapper.get('input[placeholder="E-mail ou Usuário"]').setValue('alice@example.test');
    await wrapper.get('#link-register').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/register');
    expect(
      wrapper.get<HTMLInputElement>('input[placeholder="Nome de usuário"]').element.value,
    ).toBe('');
    expect(wrapper.get<HTMLInputElement>('input[placeholder="E-mail"]').element.value).toBe(
      'alice@example.test',
    );

    await wrapper.get('input[placeholder="Nome de usuário"]').setValue('alice');
    await wrapper.get('input[placeholder="Senha"]').setValue('temporary-pass');
    const reloaded = mount(LoginPage, { global: { plugins: [router] } });
    expect(reloaded.get('h1').text()).toContain('cadastro');
    expect(
      reloaded.get<HTMLInputElement>('input[placeholder="Nome de usuário"]').element.value,
    ).toBe('alice');
    expect(reloaded.get<HTMLInputElement>('input[placeholder="Senha"]').element.value).toBe('');
    wrapper.unmount();
    reloaded.unmount();
  });

  it('redirects authenticated users to /drive/home or /drive/setup on mount', async () => {
    authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);
    router.push('/login');
    await router.isReady();

    mount(LoginPage, {
      global: { plugins: [router] },
    });
    await flushPromises();

    expect(router.currentRoute.value.path).toBe('/drive/home');
  });

  it('does not navigate before credential login settles', async () => {
    router.push('/login');
    await router.isReady();

    let resolveLogin: (val: { success: boolean; isVaultInitialized: boolean }) => void = () => {};
    vi.spyOn(authSession, 'loginWithCredentials').mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLogin = resolve;
      }),
    );

    const wrapper = mount(LoginPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('input[placeholder="E-mail ou Usuário"]').setValue('myuser');
    await wrapper.find('input[placeholder="Senha"]').setValue('mypassword');
    const submitPromise = wrapper.find('form').trigger('submit');

    expect(router.currentRoute.value.path).toBe('/login');

    resolveLogin({ success: true, isVaultInitialized: true });
    await submitPromise;
    await flushPromises();

    expect(router.currentRoute.value.path).toBe('/drive/home');
  });

  it('switches to verify view and displays warning when login returns unverified (403)', async () => {
    router.push('/login');
    await router.isReady();

    vi.spyOn(authSession, 'loginWithCredentials').mockResolvedValueOnce({
      success: false,
      isUnverified: true,
      error: 'Conta nao verificada',
    });

    const wrapper = mount(LoginPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('input[placeholder="E-mail ou Usuário"]').setValue('unverified');
    await wrapper.find('input[placeholder="Senha"]').setValue('mypassword');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(wrapper.find('h2').text()).toContain('Verificação');
    expect(wrapper.find('.error-banner').text()).toContain('Conta não verificada');
  });

  it('submits login credentials and redirects to /drive/home on success', async () => {
    router.push('/login');
    await router.isReady();

    const loginSpy = vi.spyOn(authSession, 'loginWithCredentials').mockResolvedValueOnce({
      success: true,
      isVaultInitialized: true,
    });

    const wrapper = mount(LoginPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('input[placeholder="E-mail ou Usuário"]').setValue('myuser');
    await wrapper.find('input[placeholder="Senha"]').setValue('mypassword');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(loginSpy).toHaveBeenCalledWith('myuser', 'mypassword');
    expect(router.currentRoute.value.path).toBe('/drive/home');
  });

  it('redirects to /drive/setup if vault is not initialized', async () => {
    router.push('/login');
    await router.isReady();

    vi.spyOn(authSession, 'loginWithCredentials').mockResolvedValueOnce({
      success: true,
      isVaultInitialized: false,
    });

    const wrapper = mount(LoginPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('input[placeholder="E-mail ou Usuário"]').setValue('newuser');
    await wrapper.find('input[placeholder="Senha"]').setValue('mypassword');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(router.currentRoute.value.path).toBe('/drive/setup');
  });

  it('displays error banner when login fails', async () => {
    router.push('/login');
    await router.isReady();

    vi.spyOn(authSession, 'loginWithCredentials').mockResolvedValueOnce({
      success: false,
      error: 'Credenciais inválidas.',
    });

    const wrapper = mount(LoginPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('input[placeholder="E-mail ou Usuário"]').setValue('wrong');
    await wrapper.find('input[placeholder="Senha"]').setValue('badpass');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    const banner = wrapper.find('.error-banner');
    expect(banner.exists()).toBe(true);
    expect(banner.text()).toContain('Credenciais inválidas.');
  });

  it('triggers Google login when clicking Google button', async () => {
    router.push('/login');
    await router.isReady();

    const googleSpy = vi.spyOn(authSession, 'loginWithGoogle').mockReturnValueOnce(true);

    const wrapper = mount(LoginPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('button.google-signin-btn').trigger('click');
    expect(googleSpy).toHaveBeenCalledOnce();
  });

  it('switches to register view and submits registration', async () => {
    router.push('/login');
    await router.isReady();

    const registerSpy = vi.spyOn(authSession, 'register').mockResolvedValueOnce({
      success: true,
    });

    const wrapper = mount(LoginPage, {
      global: { plugins: [router] },
    });

    // Click register link
    await wrapper.find('#link-register').trigger('click');
    await flushPromises();
    expect(wrapper.find('.auth-title').text()).toContain('Faça seu cadastro.');

    await wrapper.find('input[placeholder="Nome de usuário"]').setValue('reguser');
    await wrapper.find('input[placeholder="E-mail"]').setValue('reg@example.com');
    await wrapper.find('input[placeholder="Senha"]').setValue('secret123');
    await wrapper.find('input[placeholder="Confirme a Senha"]').setValue('secret123');

    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(registerSpy).toHaveBeenCalledWith('reguser', 'reg@example.com', 'secret123');
    // Should transition to verify view
    expect(wrapper.find('h2').text()).toContain('Verificação');
  });

  it('blocks registration when password confirmation does not match', async () => {
    router.push('/login');
    await router.isReady();

    const registerSpy = vi.spyOn(authSession, 'register').mockResolvedValueOnce({
      success: true,
    });

    const wrapper = mount(LoginPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('#link-register').trigger('click');
    await flushPromises();
    await wrapper.find('input[placeholder="Nome de usuário"]').setValue('reguser');
    await wrapper.find('input[placeholder="E-mail"]').setValue('reg@example.com');
    await wrapper.find('input[placeholder="Senha"]').setValue('secret123');
    await wrapper.find('input[placeholder="Confirme a Senha"]').setValue('secret124');

    expect(wrapper.find('.field-error').text()).toContain('As senhas não coincidem.');
    expect(wrapper.find('button.primary-btn').attributes('disabled')).toBeDefined();

    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(registerSpy).not.toHaveBeenCalled();
    expect(wrapper.find('.auth-title').text()).toContain('Faça seu cadastro.');
  });

  it('displays error banner when registration fails', async () => {
    router.push('/login');
    await router.isReady();

    vi.spyOn(authSession, 'register').mockResolvedValueOnce({
      success: false,
      error: 'Username taken',
    });

    const wrapper = mount(LoginPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('#link-register').trigger('click');
    await flushPromises();
    await wrapper.find('input[placeholder="Nome de usuário"]').setValue('reguser');
    await wrapper.find('input[placeholder="E-mail"]').setValue('reg@example.com');
    await wrapper.find('input[placeholder="Senha"]').setValue('secret123');
    await wrapper.find('input[placeholder="Confirme a Senha"]').setValue('secret123');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(wrapper.find('.error-banner').text()).toContain('Username taken');
    expect(wrapper.find('.auth-title').text()).toContain('Faça seu cadastro.');
  });

  it('confirms email code, logs in and opens the vault setup', async () => {
    router.push('/login');
    await router.isReady();

    vi.spyOn(authSession, 'register').mockResolvedValueOnce({ success: true });
    const verifySpy = vi.spyOn(authSession, 'verifyEmail').mockResolvedValueOnce({ success: true });
    const loginSpy = vi.spyOn(authSession, 'loginWithCredentials').mockResolvedValueOnce({
      success: true,
      isVaultInitialized: false,
    });

    const wrapper = mount(LoginPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('#link-register').trigger('click');
    await flushPromises();
    await wrapper.find('input[placeholder="Nome de usuário"]').setValue('reguser');
    await wrapper.find('input[placeholder="E-mail"]').setValue('reg@example.com');
    await wrapper.find('input[placeholder="Senha"]').setValue('secret123');
    await wrapper.find('input[placeholder="Confirme a Senha"]').setValue('secret123');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    await wrapper.find('input[placeholder="ABCDEF"]').setValue('123456');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(verifySpy).toHaveBeenCalledWith('123456');
    expect(loginSpy).toHaveBeenCalledWith('reguser', 'secret123');
    expect(router.currentRoute.value.path).toBe('/drive/setup');
  });

  it('opens the verification view after auto-verified registration and confirms to setup', async () => {
    router.push('/login');
    await router.isReady();

    vi.spyOn(authSession, 'register').mockResolvedValueOnce({
      success: true,
      autoVerified: true,
    });
    const loginSpy = vi.spyOn(authSession, 'loginWithCredentials').mockResolvedValueOnce({
      success: true,
      isVaultInitialized: false,
    });

    const wrapper = mount(LoginPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('#link-register').trigger('click');
    await flushPromises();
    await wrapper.find('input[placeholder="Nome de usuário"]').setValue('reguser');
    await wrapper.find('input[placeholder="E-mail"]').setValue('reg@example.com');
    await wrapper.find('input[placeholder="Senha"]').setValue('secret123');
    await wrapper.find('input[placeholder="Confirme a Senha"]').setValue('secret123');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(loginSpy).not.toHaveBeenCalled();
    expect(wrapper.find('h2').text()).toContain('Verificação');

    await wrapper.find('input[placeholder="ABCDEF"]').setValue('123456');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(loginSpy).toHaveBeenCalledWith('reguser', 'secret123');
    expect(router.currentRoute.value.path).toBe('/drive/setup');
  });

  it('displays error banner when email verification fails', async () => {
    router.push('/login');
    await router.isReady();

    vi.spyOn(authSession, 'register').mockResolvedValueOnce({ success: true });
    vi.spyOn(authSession, 'verifyEmail').mockResolvedValueOnce({
      success: false,
      error: 'Bad code',
    });

    const wrapper = mount(LoginPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('#link-register').trigger('click');
    await flushPromises();
    await wrapper.find('input[placeholder="Nome de usuário"]').setValue('reguser');
    await wrapper.find('input[placeholder="E-mail"]').setValue('reg@example.com');
    await wrapper.find('input[placeholder="Senha"]').setValue('secret123');
    await wrapper.find('input[placeholder="Confirme a Senha"]').setValue('secret123');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    await wrapper.find('input[placeholder="ABCDEF"]').setValue('000000');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(wrapper.find('.error-banner').text()).toContain('Bad code');
    expect(wrapper.find('h2').text()).toContain('Verificação');
  });

  it('displays transient logout warning banner when redirected after remote logout failure', async () => {
    authSession.setTransientLogoutWarning(
      'Sessão local encerrada, mas a revogação remota no servidor não foi confirmada.',
    );

    router.push('/login');
    await router.isReady();

    const wrapper = mount(LoginPage, {
      global: { plugins: [router] },
    });

    await flushPromises();

    const banner = wrapper.find('.error-banner');
    expect(banner.exists()).toBe(true);
    expect(banner.text()).toContain('revogação remota');

    // Warning was consumed from transient state
    expect(authSession.getTransientLogoutWarning()).toBeNull();
  });

  it('does not display warning banner on reload when no transient warning is present', async () => {
    router.push('/login');
    await router.isReady();

    const wrapper = mount(LoginPage, {
      global: { plugins: [router] },
    });

    await flushPromises();

    expect(wrapper.find('.error-banner').exists()).toBe(false);
  });
});
