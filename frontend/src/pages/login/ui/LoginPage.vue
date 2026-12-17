<script setup lang="ts">
import { ref, onMounted, watch } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { appConfig } from '@/shared/config/app-config';
import { authSession } from '@/entities/session/api/auth-session';
import { authState } from '@/entities/session/model/auth-state';
import {
  consumeGoogleLoginDestination,
  loginDestination,
  rememberGoogleLoginDestination,
} from '@/entities/session/lib/login-destination';

const router = useRouter();
const route = useRoute();

type AuthView = 'login' | 'register' | 'verify';
function routeView(): AuthView {
  if (route.path === '/register') return 'register';
  return route.path === '/verify' ? 'verify' : 'login';
}
const view = ref<AuthView>(routeView());
const loading = ref(false);
const errorMessage = ref<string | null>(null);
const cardVisible = ref(false);

const username = ref('');
const loginIdentifier = ref('');
const email = ref('');
const password = ref('');
const confirmPassword = ref('');
const verificationCode = ref('');
let pendingRegistration: {
  username: string;
  password: string;
  autoVerified: boolean;
} | null = null;

const REGISTRATION_DRAFT_KEY = 'nanika.registration-draft';
function loadRegistrationDraft(): void {
  username.value = '';
  const identifier = loginIdentifier.value.trim();
  email.value = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(identifier) ? identifier : '';
  try {
    const draft = JSON.parse(sessionStorage.getItem(REGISTRATION_DRAFT_KEY) ?? 'null') as {
      username?: unknown;
      email?: unknown;
    } | null;
    if (typeof draft?.username === 'string') username.value = draft.username;
    if (typeof draft?.email === 'string' && draft.email) email.value = draft.email;
  } catch {
    /* A registration draft is optional. */
  }
}

if (view.value === 'register') loadRegistrationDraft();
watch([username, email], () => {
  if (view.value !== 'register') return;
  try {
    sessionStorage.setItem(
      REGISTRATION_DRAFT_KEY,
      JSON.stringify({
        username: username.value,
        email: email.value,
      }),
    );
  } catch {
    /* The form still works without storage. */
  }
});

watch(
  () => route.path,
  () => {
    view.value = routeView();
    if (view.value === 'register') loadRegistrationDraft();
    password.value = '';
    confirmPassword.value = '';
    pendingRegistration = null;
    errorMessage.value = null;
  },
);

function redirectAfterLogin(initialized: boolean | undefined): string {
  return initialized ? loginDestination(router, route.query.redirect) : '/drive/setup';
}

onMounted(async () => {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      cardVisible.value = true;
    });
  } else {
    cardVisible.value = true;
  }

  const transientWarning = authSession.consumeTransientLogoutWarning();
  if (transientWarning) {
    errorMessage.value = transientWarning;
  }

  if (authState.isAuthenticated.value) {
    const isVaultInit = authState.status.value !== 'onboarding';
    router.replace(redirectAfterLogin(isVaultInit));
    return;
  }

  const queryToken = route.query.token;
  if (typeof queryToken === 'string' && queryToken.length > 0) {
    verificationCode.value = queryToken;
    view.value = 'verify';
    // Remove sensitive token from query string
    router.replace({ path: route.path, query: {} });
    await doVerify();
  }
});

async function doLogin(): Promise<void> {
  if (!loginIdentifier.value || !password.value || loading.value) return;

  errorMessage.value = null;
  loading.value = true;

  try {
    const res = await authSession.loginWithCredentials(loginIdentifier.value, password.value);
    password.value = ''; // Discard password from state immediately

    if (res.success) {
      router.push(redirectAfterLogin(res.isVaultInitialized));
    } else if (res.isUnverified) {
      errorMessage.value = 'Conta não verificada. Insira o código enviado pro e-mail.';
      view.value = 'verify';
    } else {
      errorMessage.value = res.error || 'Credenciais inválidas.';
    }
  } finally {
    loading.value = false;
  }
}

function doGoogleLogin(): void {
  errorMessage.value = null;
  rememberGoogleLoginDestination(loginDestination(router, route.query.redirect));
  const started = authSession.loginWithGoogle();
  if (!started) {
    consumeGoogleLoginDestination(router);
    errorMessage.value = 'Não foi possível iniciar o login com Google.';
  }
}

function authRoute(nextView: AuthView) {
  const query = typeof route.query.redirect === 'string' ? { redirect: route.query.redirect } : {};
  return { path: `/${nextView}`, query };
}

function switchView(nextView: AuthView): void {
  if (nextView !== 'verify') pendingRegistration = null;
  password.value = '';
  confirmPassword.value = '';
  errorMessage.value = null;
  if (route.path === `/${nextView}`) view.value = nextView;
  else void router.push(authRoute(nextView));
}

async function doRegister(): Promise<void> {
  if (!username.value || !email.value || !password.value || loading.value) return;

  if (password.value !== confirmPassword.value) {
    errorMessage.value = 'As senhas não coincidem.';
    return;
  }

  errorMessage.value = null;
  loading.value = true;
  const submittedPassword = password.value;

  try {
    const res = await authSession.register(username.value, email.value, submittedPassword);
    password.value = '';
    confirmPassword.value = '';
    if (res.success) {
      try {
        sessionStorage.removeItem(REGISTRATION_DRAFT_KEY);
      } catch {
        /* Storage is optional. */
      }
      pendingRegistration = {
        username: username.value,
        password: submittedPassword,
        autoVerified: res.autoVerified === true,
      };
      verificationCode.value = '';
      view.value = 'verify';
    } else {
      errorMessage.value = res.error || 'Erro ao registrar.';
    }
  } finally {
    password.value = '';
    confirmPassword.value = '';
    loading.value = false;
  }
}

async function doVerify(): Promise<void> {
  const code = verificationCode.value.trim();
  if (!code || loading.value) return;

  errorMessage.value = null;
  loading.value = true;

  try {
    const pending = pendingRegistration;
    if (pending) {
      if (!pending.autoVerified) {
        const verifyRes = await authSession.verifyEmail(code);
        if (!verifyRes.success) {
          errorMessage.value = verifyRes.error || 'Código inválido ou expirado.';
          return;
        }
      }

      const loginRes = await authSession.loginWithCredentials(pending.username, pending.password);
      pendingRegistration = null;
      if (loginRes.success) {
        verificationCode.value = '';
        router.push(redirectAfterLogin(loginRes.isVaultInitialized));
      } else {
        errorMessage.value = loginRes.error || 'Conta ativada, mas não foi possível entrar.';
        view.value = 'login';
      }
      return;
    }

    const res = await authSession.verifyEmail(code);
    if (res.success) {
      errorMessage.value = 'Conta ativada com sucesso! Por favor, faça login.';
      view.value = 'login';
      verificationCode.value = '';
    } else {
      errorMessage.value = res.error || 'Código inválido ou expirado.';
    }
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="auth-page login-page">
    <div class="login-panel">
      <div class="login-form" :class="{ 'slide-up': cardVisible }">
        <h1 v-if="view === 'login' || view === 'register'" class="auth-title">
          {{ view === 'login' ? 'Faça seu login.' : 'Faça seu cadastro.' }}
        </h1>

        <!-- Error Banner -->
        <div v-if="errorMessage" class="error-banner" role="alert">
          <span class="material-symbols-outlined">error</span>
          {{ errorMessage }}
        </div>

        <!-- LOGIN CREDENTIALS VIEW -->
        <form v-if="view === 'login'" class="auth-form" @submit.prevent="doLogin">
          <div class="input-group">
            <span class="material-symbols-outlined input-icon">person</span>
            <input
              v-model="loginIdentifier"
              type="text"
              placeholder="E-mail ou Usuário"
              autocomplete="username"
              required
              :disabled="loading"
            />
          </div>

          <div class="input-group">
            <span class="material-symbols-outlined input-icon">lock</span>
            <input
              v-model="password"
              type="password"
              placeholder="Senha"
              autocomplete="current-password"
              required
              :disabled="loading"
            />
          </div>

          <button
            type="submit"
            class="primary-btn"
            :disabled="loading || !loginIdentifier || !password"
          >
            {{ loading ? 'Entrando...' : 'Fazer Login' }}
          </button>

          <div v-if="appConfig.googleClientId" class="login-separator" aria-hidden="true">
            <span>ou</span>
          </div>

          <button
            v-if="appConfig.googleClientId"
            type="button"
            class="google-signin-btn"
            :disabled="loading"
            @click="doGoogleLogin"
          >
            <svg
              class="google-logo"
              viewBox="0 0 24 24"
              width="20"
              height="20"
              xmlns="http://www.w3.org/2000/svg"
            >
              <path
                d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z"
                fill="#4285F4"
              />
              <path
                d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                fill="#34A853"
              />
              <path
                d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                fill="#FBBC05"
              />
              <path
                d="M12 5.38c1.62 0 3.06.57 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                fill="#EA4335"
              />
            </svg>
            Entrar com Google
          </button>

          <p class="link-text">
            Não possui uma conta?
            <a
              id="link-register"
              :href="router.resolve(authRoute('register')).href"
              @click.prevent="switchView('register')"
              >Cadastre-se</a
            >
          </p>
        </form>

        <!-- REGISTER VIEW -->
        <form v-else-if="view === 'register'" class="auth-form" @submit.prevent="doRegister">
          <div class="input-group">
            <span class="material-symbols-outlined input-icon">person</span>
            <input
              v-model="username"
              type="text"
              placeholder="Nome de usuário"
              autocomplete="username"
              required
              :disabled="loading"
            />
          </div>

          <div class="input-group">
            <span class="material-symbols-outlined input-icon">mail</span>
            <input
              v-model="email"
              type="email"
              placeholder="E-mail"
              autocomplete="email"
              required
              :disabled="loading"
            />
          </div>

          <div class="input-group">
            <span class="material-symbols-outlined input-icon">lock</span>
            <input
              v-model="password"
              type="password"
              placeholder="Senha"
              autocomplete="new-password"
              required
              :disabled="loading"
            />
          </div>

          <div class="input-group">
            <span class="material-symbols-outlined input-icon">lock</span>
            <input
              v-model="confirmPassword"
              type="password"
              placeholder="Confirme a Senha"
              autocomplete="new-password"
              required
              :disabled="loading"
            />
          </div>

          <p
            v-if="password && confirmPassword && password !== confirmPassword"
            class="field-error"
            role="alert"
          >
            As senhas não coincidem.
          </p>

          <button
            type="submit"
            class="primary-btn"
            :disabled="
              loading ||
              !username ||
              !email ||
              !password ||
              !confirmPassword ||
              password !== confirmPassword
            "
          >
            {{ loading ? 'Processando...' : 'Próximo' }}
          </button>

          <p class="link-text">
            Já possui uma conta?
            <a
              id="link-login"
              :href="router.resolve(authRoute('login')).href"
              @click.prevent="switchView('login')"
              >Faça login</a
            >
          </p>
        </form>

        <!-- VERIFY VIEW -->
        <form v-else-if="view === 'verify'" class="auth-form" @submit.prevent="doVerify">
          <h2 class="form-title">Verificação</h2>
          <p class="subtitle" style="margin-bottom: 16px">
            Insira o código de 6 caracteres enviado para o seu e-mail.
          </p>

          <div class="input-group code-input-group">
            <input
              v-model="verificationCode"
              type="text"
              class="code-input"
              placeholder="ABCDEF"
              maxlength="6"
              required
              :disabled="loading"
            />
          </div>

          <button
            type="submit"
            class="primary-btn"
            :disabled="loading || verificationCode.trim().length < 6"
          >
            {{ loading ? 'Confirmando...' : 'Confirmar código' }}
          </button>

          <p class="link-text">
            <a
              id="link-back-login"
              :href="router.resolve(authRoute('login')).href"
              @click.prevent="switchView('login')"
              >Ir para Login</a
            >
          </p>
        </form>

        <!-- Loading Bar -->
        <div v-if="loading" class="loading-bar">
          <div class="loading-bar-inner"></div>
        </div>

        <!-- Footer -->
        <p class="footer-text">
          <span class="material-symbols-outlined shield-icon">shield</span>
          Zero-Knowledge · E2EE · Os seus dados, apenas seus.
        </p>
      </div>
    </div>
    <div class="login-art" aria-hidden="true">
      <div class="art-image" />
    </div>
  </div>
</template>

<style scoped>
.auth-page {
  display: block;
  min-height: 100vh;
}

.login-page {
  min-height: 100vh;
  display: flex;
  align-items: stretch;
  background: #141414;
  padding: 0;
}

.login-art {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  background: radial-gradient(circle at 28% 22%, #2b2b2b, #141414 68%);
}

.login-art::after {
  content: '';
  position: absolute;
  inset: 0;
  background:
    radial-gradient(rgba(255, 255, 255, 0.045) 1px, transparent 1px) 0 0 / 3px 3px,
    linear-gradient(90deg, rgba(18, 18, 18, 0.9) 0%, rgba(18, 18, 18, 0.1) 55%);
  pointer-events: none;
}

@media (min-width: 900.01px) {
  .art-image {
    background: center / cover no-repeat url('/login-art.webp');
  }
}

.art-image {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  opacity: 0.38;
  mix-blend-mode: screen;
  filter: grayscale(1) brightness(0.65) contrast(1.15);
  pointer-events: none;
  user-select: none;
  -webkit-user-drag: none;
}

.login-panel {
  flex: 0 0 25%;
  min-width: 260px;
  max-width: 420px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px 28px;
  background: var(--default-titlebar-bg, #202020);
  border-right: 1px solid var(--default-border, #383838);
  overflow-y: auto;
}

.login-form {
  width: 100%;
  max-width: 360px;
  padding: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  opacity: 0;
  transform: translateY(24px);
  transition:
    opacity 600ms cubic-bezier(0.4, 0, 0.2, 1),
    transform 600ms cubic-bezier(0.4, 0, 0.2, 1);
}

.login-form.slide-up {
  opacity: 1;
  transform: translateY(0);
}

.auth-form {
  display: contents;
}

.auth-title {
  width: 100%;
  max-width: 320px;
  font-size: 33px;
  font-weight: 600;
  color: #202124;
  margin: 0 0 2px;
  line-height: 1.2;
  text-align: center;
  letter-spacing: -0.6px;
  font-family: 'Outfit', sans-serif;
}

.logo h1 {
  font-size: 30px;
  font-weight: 600;
  color: #202124;
  margin: 0;
  line-height: 1;
  letter-spacing: -0.6px;
  font-family: 'Outfit', sans-serif;
}

.subtitle {
  font-size: 14px;
  color: #5f6368;
  text-align: center;
  line-height: 1.5;
  margin: 0;
}

.form-title {
  font-size: 20px;
  font-weight: 500;
  color: #202124;
  margin: 8px 0;
  font-family: 'Outfit', sans-serif;
}

.divider {
  width: 100%;
  height: 1px;
  background: #e0e0e0;
  margin: 12px 0;
}

.login-separator {
  width: 100%;
  max-width: 320px;
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0;
  font-size: 12px;
  color: var(--auth-muted, #5f6368);
}

.login-separator::before,
.login-separator::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--auth-border, #dadce0);
}

.signin-text {
  font-size: 15px;
  color: #202124;
  font-weight: 400;
  margin: 0 0 12px;
}

/* Buttons */
.google-signin-btn,
.email-signin-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  width: 100%;
  max-width: 320px;
  height: 48px;
  padding: 0 24px;
  background: white;
  border: 1px solid #dadce0;
  border-radius: 0;
  font-size: 15px;
  font-weight: 500;
  font-family: 'Outfit', sans-serif;
  color: #3c4043;
  cursor: pointer;
  transition: all 200ms ease;
}

.google-signin-btn:hover:not(:disabled),
.email-signin-btn:hover:not(:disabled) {
  background: #f8fafd;
  box-shadow: 0 1px 3px rgba(60, 64, 67, 0.1);
  border-color: #c6c9cd;
  transform: translateY(-1px);
}

.primary-btn {
  width: 100%;
  max-width: 320px;
  height: 48px;
  border: none;
  border-radius: 0;
  background: linear-gradient(135deg, #1a73e8, #4285f4);
  color: white;
  font-size: 16px;
  font-weight: 500;
  font-family: 'Outfit', sans-serif;
  cursor: pointer;
  transition: all 200ms ease;
  margin-top: 4px;
}

.primary-btn:hover:not(:disabled) {
  box-shadow: 0 4px 12px rgba(26, 115, 232, 0.3);
  transform: translateY(-1px);
}

.primary-btn:disabled,
.google-signin-btn:disabled,
.email-signin-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
  transform: none;
}

/* Inputs */
.input-group {
  display: flex;
  align-items: center;
  width: 100%;
  max-width: 320px;
  background: #f1f3f4;
  border-radius: 0;
  padding: 0 16px;
  margin-bottom: 0;
  border: 2px solid #6b7280;
  transition:
    border-color 200ms ease,
    background 200ms ease;
}

.input-group:focus-within {
  background: white;
  border-color: #1a73e8;
  outline: 2px solid #1556a4;
  outline-offset: 2px;
}

.input-icon {
  color: #5f6368;
  font-size: 20px;
  margin-right: 12px;
}

.input-group input {
  flex: 1;
  height: 48px;
  border: none;
  background: transparent;
  outline: none;
  font-size: 15px;
  font-family: 'Outfit', sans-serif;
  color: #202124;
}

.input-group input::placeholder {
  color: #4c5058;
  opacity: 1;
}

.code-input-group {
  justify-content: center;
  padding: 0;
}

.code-input {
  text-align: center;
  letter-spacing: 4px;
  font-size: 24px !important;
  text-transform: uppercase;
  font-weight: 600;
}

/* Typography */
.link-text {
  width: 100%;
  max-width: 320px;
  font-size: 14px;
  color: #5f6368;
  margin: 0;
  text-align: center;
}

.link-text a {
  color: #1a73e8;
  text-decoration: none;
  font-weight: 500;
  transition: color 200ms ease;
}

.link-text a:hover {
  color: #1557b0;
  text-decoration: underline;
}

/* Error Banner */
.error-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 16px;
  background: #fce8e6;
  color: #d93025;
  border-radius: 0;
  font-size: 14px;
  font-weight: 500;
  width: 100%;
  max-width: 320px;
  animation: fadeIn 250ms ease;
  margin-bottom: 0;
}

.field-error {
  width: 100%;
  max-width: 320px;
  margin: -4px 0 4px;
  color: #f28b82;
  font-size: 13px;
  font-weight: 500;
  text-align: left;
}

@keyframes fadeIn {
  from {
    opacity: 0;
    transform: translateY(-4px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

/* Loading Bar */
.loading-bar {
  width: 100%;
  height: 3px;
  background: #e8eaed;
  border-radius: 0;
  overflow: hidden;
  margin-top: 16px;
}

.loading-bar-inner {
  width: 30%;
  height: 100%;
  background: #1a73e8;
  border-radius: 0;
  animation: loadingSlide 1.5s ease-in-out infinite;
}

@keyframes loadingSlide {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(400%);
  }
}

/* Footer */
.footer-text {
  width: 100%;
  max-width: 320px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  font-size: 11px;
  color: #9aa0a6;
  margin-top: 8px;
  text-align: center;
}

.shield-icon {
  font-size: 16px;
  color: #34a853;
}

@media (max-width: 900px) {
  .login-art {
    display: none;
  }

  .login-panel {
    flex: 1 1 auto;
    min-width: 0;
    max-width: none;
    width: 100%;
    border-right: 0;
    padding: 40px 24px;
  }
}

@media (max-width: 768px) {
  .auth-page,
  .login-page {
    min-height: 100dvh;
  }
}

@media (max-width: 480px) {
  .login-page {
    min-height: 100dvh;
  }

  .login-panel {
    padding: 28px 20px;
  }

  .input-group input {
    min-width: 0;
  }

  .google-signin-btn,
  .email-signin-btn {
    padding: 0 16px;
  }

  .footer-text {
    flex-wrap: wrap;
    justify-content: center;
    text-align: center;
  }

  .shield-icon {
    flex-shrink: 0;
  }
}
</style>
