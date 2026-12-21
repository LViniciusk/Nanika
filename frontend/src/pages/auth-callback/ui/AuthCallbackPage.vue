<script setup lang="ts">
import { ref, onMounted, onUnmounted, watchEffect } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { authSession } from '@/entities/session/api/auth-session';
import { authState } from '@/entities/session/model/auth-state';
import { oauthFlow } from '@/entities/session/lib/oauth-flow';
import { consumeGoogleLoginDestination } from '@/entities/session/lib/login-destination';

const router = useRouter();
const route = useRoute();

const loading = ref(true);
const errorMessage = ref<string | null>(null);
const isDriveLink = ref(false);
const originalTitle = document.title;
watchEffect(() => {
  document.title = errorMessage.value
    ? 'Erro na autenticação · Nanika'
    : 'Autenticação Google · Nanika';
});
onUnmounted(() => {
  document.title = originalTitle;
});

onMounted(async () => {
  const fragment =
    oauthFlow.consumeCapturedOAuthFragment() ||
    (typeof window !== 'undefined' ? window.location.hash : '');
  const queryCode = typeof route.query.code === 'string' ? route.query.code : null;
  const queryState = typeof route.query.state === 'string' ? route.query.state : null;
  const queryError = typeof route.query.error === 'string' ? route.query.error : null;
  oauthFlow.stripOAuthQueryParams?.();

  try {
    const res = await authSession.handleOAuthCallback({
      fragment,
      queryCode,
      queryState,
      queryError,
    });

    if (res.success) {
      if (res.isDriveLink) {
        router.replace({ path: '/drive/home', query: { drive_linked: 'success' } });
        return;
      }
      const destination = consumeGoogleLoginDestination(router);
      router.replace(res.isVaultInitialized ? destination : '/drive/setup');
      return;
    }

    isDriveLink.value = !!res.isDriveLink;
    errorMessage.value = res.error || 'Falha na autenticação com Google.';
  } catch {
    errorMessage.value = 'Falha inesperada no processamento da autenticação.';
  } finally {
    loading.value = false;
  }
});

function goBack(): void {
  if (isDriveLink.value && authState.isAuthenticated.value) {
    router.push('/drive/home');
    return;
  }
  router.push('/login');
}
</script>

<template>
  <div class="auth-page callback-page">
    <div class="callback-card">
      <div v-if="loading" class="state-container">
        <div class="spinner"></div>
        <p class="callback-text">Autenticando com Google...</p>
        <p class="callback-subtext">Aguarde enquanto verificamos sua identidade.</p>
      </div>

      <div v-else-if="errorMessage" class="state-container">
        <div class="error-icon" aria-hidden="true">⚠️</div>
        <h1 class="callback-text">Erro na Autenticação</h1>
        <p class="callback-subtext error-text" role="alert">{{ errorMessage }}</p>
        <button class="retry-btn" @click="goBack">
          {{
            isDriveLink && authState.isAuthenticated.value ? 'Voltar ao Drive' : 'Voltar ao Login'
          }}
        </button>
      </div>

      <div v-else class="state-container">
        <div class="spinner"></div>
        <p class="callback-text">Redirecionando...</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.callback-page {
  min-height: calc(100vh - 120px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}

.callback-card {
  background: white;
  border-radius: 0;
  padding: 48px;
  box-shadow:
    0 1px 3px 0 rgba(60, 64, 67, 0.2),
    0 4px 8px 3px rgba(60, 64, 67, 0.1);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 20px;
  max-width: 400px;
  width: 100%;
}

.state-container {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  text-align: center;
}

.spinner {
  width: 40px;
  height: 40px;
  border: 3px solid var(--divider-color);
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: spin 800ms linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.error-icon {
  font-size: 40px;
}

.callback-text {
  font-size: 16px;
  font-weight: 600;
  color: #202124;
  margin: 0;
}

.callback-subtext {
  font-size: 14px;
  color: #5f6368;
  margin: 0;
  line-height: 1.4;
}

.error-text {
  color: #d93025;
}

.retry-btn {
  margin-top: 12px;
  padding: 10px 20px;
  background: white;
  border: 1px solid #dadce0;
  border-radius: 0;
  font-size: 14px;
  font-weight: 500;
  color: #1a73e8;
  cursor: pointer;
  transition: background 0.2s;
}

.retry-btn:hover {
  background: #f8fafd;
}

@media (max-width: 480px) {
  .callback-page {
    min-height: calc(100dvh - 80px);
    padding: 16px;
  }

  .callback-card {
    padding: 28px 20px;
  }
}
</style>
