<script setup lang="ts">
import { ref, onUnmounted } from 'vue';
import { useRouter } from 'vue-router';
import { authState } from '@/entities/session/model/auth-state';
import { vaultSession } from '@/entities/vault/model/vault-session';
import { downloadSecurityPhraseRecoveryFile } from '@/shared/crypto/recovery-file';

const router = useRouter();

const phrase = ref('');
const confirmPhrase = ref('');
const error = ref<string | null>(null);
const warning = ref<string | null>(null);
const loading = ref(false);
const vaultInitialized = ref(false);
let committedPhrase = '';

function cleanupPhrases(): void {
  phrase.value = '';
  confirmPhrase.value = '';
  committedPhrase = '';
}

onUnmounted(() => {
  cleanupPhrases();
});

function tryDownloadRecovery(): boolean {
  try {
    downloadSecurityPhraseRecoveryFile(committedPhrase, {
      email: authState.user.value?.email,
      vaultVerification: vaultSession.vaultVerification?.value,
    });
    return true;
  } catch {
    warning.value =
      'Não foi possível baixar o arquivo de recuperação. Guarde sua Frase de Segurança com segurança antes de continuar.';
    return false;
  }
}

async function finalizeNavigation(): Promise<void> {
  cleanupPhrases();
  loading.value = false;
  await router.push('/drive/home');
}

async function onSubmit(): Promise<void> {
  error.value = null;
  warning.value = null;

  if (vaultInitialized.value) return;

  if (phrase.value !== confirmPhrase.value) {
    error.value = 'As frases não coincidem.';
    return;
  }

  if (phrase.value.length < 8) {
    error.value = 'A frase deve ter pelo menos 8 caracteres.';
    return;
  }

  loading.value = true;
  committedPhrase = phrase.value;
  phrase.value = '';
  confirmPhrase.value = '';

  try {
    await vaultSession.initializeVault(committedPhrase);
    vaultInitialized.value = true;

    if (!tryDownloadRecovery()) {
      loading.value = false;
      return;
    }

    await finalizeNavigation();
  } catch (err: unknown) {
    committedPhrase = '';
    error.value =
      err instanceof Error && err.message.includes('VAULT_ALREADY_INITIALIZED')
        ? 'Cofre já inicializado.'
        : 'Erro ao inicializar o drive.';
    loading.value = false;
  }
}

async function retryRecovery(): Promise<void> {
  if (!vaultInitialized.value || !committedPhrase) return;
  loading.value = true;
  warning.value = null;

  if (!tryDownloadRecovery()) {
    loading.value = false;
    return;
  }

  await finalizeNavigation();
}

async function continueWithoutRecovery(): Promise<void> {
  if (!vaultInitialized.value) return;
  warning.value = null;
  await finalizeNavigation();
}
</script>

<template>
  <div class="auth-page setup-page">
    <div class="setup-card">
      <div class="header">
        <span class="material-symbols-outlined icon">key</span>
        <h1>Configurar Drive</h1>
      </div>

      <p class="description">
        Bem-vindo ao Nanika. Para garantir a arquitetura <strong>Zero-Knowledge</strong>, precisamos
        criar a sua Frase de Segurança. Ela será usada para gerar a sua chave de criptografia.
      </p>

      <div class="warning-box">
        <span class="material-symbols-outlined">warning</span>
        <p>
          <strong>Atenção:</strong> Nós NÃO salvamos esta frase. Se você a perder, seus arquivos
          estarão perdidos para sempre.
        </p>
      </div>

      <form @submit.prevent="onSubmit">
        <div class="form-group">
          <label for="phrase">Frase de Segurança</label>
          <input
            id="phrase"
            v-model="phrase"
            type="password"
            name="phrase"
            required
            minlength="8"
            placeholder="Digite uma frase forte"
            :disabled="loading || vaultInitialized"
            autocomplete="new-password"
          />
        </div>

        <div class="form-group">
          <label for="confirmPhrase">Confirme a Frase</label>
          <input
            id="confirmPhrase"
            v-model="confirmPhrase"
            type="password"
            name="confirmPhrase"
            required
            placeholder="Digite novamente"
            :disabled="loading || vaultInitialized"
            autocomplete="new-password"
          />
        </div>

        <div v-if="error" class="error-msg" role="alert">
          {{ error }}
        </div>

        <div v-if="warning" class="recovery-warning" role="alert">
          <strong>Drive inicializado com sucesso.</strong>
          <span>{{ warning }}</span>
          <div class="recovery-actions">
            <button type="button" class="secondary-btn" :disabled="loading" @click="retryRecovery">
              Tentar baixar novamente
            </button>
            <button
              type="button"
              class="secondary-btn"
              :disabled="loading"
              @click="continueWithoutRecovery"
            >
              Continuar mesmo assim
            </button>
          </div>
        </div>

        <button
          id="setup-submit-btn"
          type="submit"
          class="submit-btn"
          :disabled="
            !phrase || phrase.length < 8 || phrase !== confirmPhrase || loading || vaultInitialized
          "
        >
          {{ loading ? 'Criando Drive...' : 'Inicializar Drive' }}
        </button>
      </form>
    </div>
  </div>
</template>

<style scoped>
.auth-page {
  display: block;
  min-height: 100vh;
  background: #f8fafd;
}

.setup-page {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100vh;
  padding: 24px;
}

.setup-card {
  background: #ffffff;
  border-radius: 0;
  box-shadow:
    0 4px 6px -1px rgba(0, 0, 0, 0.1),
    0 2px 4px -1px rgba(0, 0, 0, 0.06);
  padding: 40px;
  max-width: 480px;
  width: 100%;
}

.header {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 16px;
}

.header .icon {
  font-size: 32px;
  color: #1a73e8;
}

.header h1 {
  margin: 0;
  font-size: 24px;
  color: #202124;
  font-weight: 500;
}

.description {
  color: #5f6368;
  line-height: 1.6;
  margin-bottom: 24px;
}

.warning-box {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  background: #fef7e0;
  border: 1px solid #fbbc04;
  border-radius: 0;
  padding: 16px;
  margin-bottom: 24px;
}

.warning-box .material-symbols-outlined {
  color: #e37400;
}

.warning-box p {
  margin: 0;
  color: #b06000;
  font-size: 14px;
  line-height: 1.5;
}

.form-group {
  margin-bottom: 20px;
}

.form-group label {
  display: block;
  font-size: 14px;
  font-weight: 500;
  color: #3c4043;
  margin-bottom: 8px;
}

.form-group input {
  width: 100%;
  padding: 12px 16px;
  border: 1px solid #dadce0;
  border-radius: 0;
  font-size: 15px;
  transition: border-color 0.2s;
  box-sizing: border-box;
}

.form-group input:focus {
  outline: none;
  border-color: #1a73e8;
}

.error-msg {
  color: #d93025;
  font-size: 14px;
  margin-bottom: 16px;
}

.recovery-warning {
  display: flex;
  flex-direction: column;
  gap: 8px;
  color: #8a4b08;
  background: #fef7e0;
  border: 1px solid #fbbc04;
  border-radius: 0;
  padding: 12px;
  margin-bottom: 16px;
  font-size: 14px;
  line-height: 1.45;
}

.recovery-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.secondary-btn {
  background: #fff;
  color: #1a73e8;
  border: 1px solid #1a73e8;
  border-radius: 0;
  padding: 8px 12px;
  cursor: pointer;
}

.secondary-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.submit-btn {
  width: 100%;
  background: #1a73e8;
  color: white;
  border: none;
  padding: 12px;
  border-radius: 0;
  font-size: 16px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.2s;
}

.submit-btn:hover:not(:disabled) {
  background: #1557b0;
}

.submit-btn:disabled {
  background: #8ab4f8;
  cursor: not-allowed;
}

@media (max-width: 768px) {
  .auth-page,
  .setup-page {
    min-height: 100dvh;
  }
}

@media (max-width: 480px) {
  .setup-page {
    min-height: 100dvh;
    padding: 16px;
  }

  .setup-card {
    padding: 24px 18px;
  }

  .recovery-actions {
    flex-wrap: wrap;
  }
}
</style>
