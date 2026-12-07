<script setup lang="ts">
import { onUnmounted, ref } from 'vue';
import { vaultSession } from '@/entities/vault/model/vault-session';
import { useDialogFocus } from '@/shared/ui/useDialogFocus';

const props = defineProps<{ prepareDrive?: () => Promise<void>; opener?: HTMLElement | null }>();

const emit = defineEmits<{
  closed: [];
  unlocked: [];
}>();

const phrase = ref('');
const error = ref<string | null>(null);
const loading = ref(false);
const dialog = ref<HTMLElement | null>(null);
useDialogFocus(dialog, { getOpener: () => props.opener, onEscape: close });
let backdropMouseDown = false;

async function submit(): Promise<void> {
  error.value = null;
  if (!phrase.value || loading.value) return;

  loading.value = true;
  const value = phrase.value;
  try {
    await vaultSession.unlockVault(value);
    // Wipe plaintext phrase from reactive state right after unlock while preserving masked input dots until the modal closes.
    phrase.value = '•'.repeat(value.length);
    emit('unlocked');
    if (props.prepareDrive) {
      try {
        await props.prepareDrive();
      } catch {
        // The drive is already unlocked. Preparation is best effort.
      }
    }
    phrase.value = '';
    emit('closed');
  } catch (err: unknown) {
    if (err instanceof Error && err.message === 'WRONG_PASSPHRASE') {
      error.value = 'Frase de segurança incorreta.';
    } else {
      error.value = 'Falha ao desbloquear o cofre. Verifique sua frase.';
    }
  } finally {
    loading.value = false;
  }
}

function close(): void {
  if (loading.value) return;
  phrase.value = '';
  error.value = null;
  emit('closed');
}

onUnmounted(() => {
  phrase.value = '';
});

function onBackdropMouseDown(event: MouseEvent): void {
  backdropMouseDown = (event.target as HTMLElement).classList.contains('modal-backdrop');
}

function onBackdropClick(event: MouseEvent): void {
  const clickedBackdrop = (event.target as HTMLElement).classList.contains('modal-backdrop');
  if (backdropMouseDown && clickedBackdrop) close();
  backdropMouseDown = false;
}
</script>

<template>
  <div class="modal-backdrop" @mousedown="onBackdropMouseDown" @click="onBackdropClick">
    <div
      ref="dialog"
      class="modal-content"
      role="dialog"
      aria-modal="true"
      aria-label="Desbloquear Drive"
      :aria-busy="loading"
      tabindex="-1"
      @click.stop
    >
      <div class="modal-header">
        <h2>Desbloquear Drive</h2>
        <button
          class="close-btn"
          type="button"
          aria-label="Fechar"
          :disabled="loading"
          @click="close"
        >
          <span class="material-symbols-outlined">close</span>
        </button>
      </div>

      <div class="modal-body">
        <p>Insira sua Frase de Segurança para descriptografar os arquivos em memória.</p>

        <form @submit.prevent="submit">
          <div class="form-group">
            <input
              id="phrase"
              v-model="phrase"
              type="password"
              name="phrase"
              required
              placeholder="Frase de Segurança"
              data-initial-focus
              :disabled="loading"
            />
          </div>

          <div v-if="error" class="error-msg" role="alert">{{ error }}</div>

          <div class="modal-actions">
            <button type="button" class="unlock-cancel-btn" :disabled="loading" @click="close">
              Cancelar
            </button>
            <button type="submit" class="unlock-btn" :disabled="!phrase || loading">
              <span v-if="loading" class="spinner-small"></span>
              <template v-else>Desbloquear</template>
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>

<style scoped>
.modal-backdrop {
  position: fixed;
  top: 0;
  left: 0;
  width: 100vw;
  height: 100vh;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
  animation: fadeIn 0.2s ease-out;
}

.modal-content {
  background: white;
  border-radius: 0;
  font-family: 'Segoe UI', sans-serif;
  width: 100%;
  max-width: 400px;
  box-shadow:
    0 4px 6px -1px rgba(0, 0, 0, 0.1),
    0 2px 4px -1px rgba(0, 0, 0, 0.06);
  animation: slideUp 0.2s ease-out;
}

@keyframes fadeIn {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@keyframes slideUp {
  from {
    opacity: 0;
    transform: translateY(20px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 24px;
  border-bottom: 1px solid #dadce0;
}

.modal-header h2 {
  margin: 0;
  font-size: 18px;
  color: #202124;
  font-weight: 500;
}

.close-btn {
  background: transparent;
  border: none;
  color: #5f6368;
  cursor: pointer;
  padding: 4px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
}

.close-btn:hover {
  background: #f1f3f4;
}

.modal-body {
  padding: 24px;
}

.modal-body p {
  margin: 0 0 20px;
  color: #5f6368;
  font-size: 14px;
  line-height: 1.5;
}

.form-group input {
  width: 100%;
  padding: 12px;
  border: 1px solid #dadce0;
  border-radius: 0;
  font-size: 15px;
  box-sizing: border-box;
}

.form-group input:focus {
  outline: none;
  border-color: #1a73e8;
}

.error-msg {
  color: #d93025;
  font-size: 13px;
  margin-top: 8px;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 12px;
  margin-top: 24px;
}

.unlock-cancel-btn {
  background: transparent;
  border: none;
  color: var(--default-workspace-muted, #5f6368);
  padding: 8px 16px;
  border-radius: 0;
  font-weight: 500;
  cursor: pointer;
}

.unlock-cancel-btn:hover {
  background: var(--default-context-hover, #f1f3f4);
  color: var(--default-workspace-text, #5f6368);
}

.unlock-btn {
  background: #1a73e8;
  color: white;
  border: none;
  padding: 8px 24px;
  border-radius: 0;
  font-weight: 500;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 100px;
}

.unlock-btn:hover:not(:disabled) {
  background: #1557b0;
}

.unlock-btn:disabled {
  background: #8ab4f8;
  cursor: not-allowed;
}

.spinner-small {
  width: 16px;
  height: 16px;
  border: 2px solid rgba(255, 255, 255, 0.4);
  border-top-color: white;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

:global(:root[data-theme='default'] .unlock-btn .spinner-small) {
  border-color: rgba(16, 32, 45, 0.25);
  border-top-color: #10202d;
}

@media (max-width: 600px) {
  .modal-backdrop {
    width: 100%;
    height: 100dvh;
    padding: 16px;
    box-sizing: border-box;
  }

  .modal-content {
    max-width: calc(100vw - 32px);
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    box-sizing: border-box;
  }

  .modal-header {
    padding: 14px 20px;
  }

  .modal-body {
    padding: 20px;
  }

  .modal-actions {
    flex-wrap: wrap;
    gap: 8px;
  }
}
</style>
