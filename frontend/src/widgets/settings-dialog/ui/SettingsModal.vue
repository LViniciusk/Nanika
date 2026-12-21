<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue';
import { appConfig } from '@/shared/config/app-config';
import { authSession, type SessionInfo } from '@/entities/session/api/auth-session';
import type { LinkedGoogleAccount } from '@/entities/storage/model/google-drive';
import { isSafeAvatarUrl } from '@/shared/utils/safe-media';
import { recolorPlaceSvg, useFolderColor } from '@/shared/lib/papirus';
import { applyTheme, currentTheme } from '@/shared/ui/theme';
import { useDialogFocus } from '@/shared/ui/useDialogFocus';

interface Props {
  oldPhrase: string;
  newPhrase: string;
  confirmNewPhrase: string;
  isChangingPhrase: boolean;
  changePhraseError: string | null;
  changePhraseSuccess: string | null;
  changePhraseWarning: string | null;
  vaultUnlocked: boolean;
  trashRetentionDays: number;
  storageProvider: 'local' | 'google_drive';
  linkedAccounts: LinkedGoogleAccount[];
  localUploadsEnabled?: boolean;
  googleReauthError?: string | null;
  googleReauthBusy?: boolean;
  opener?: HTMLElement | null;
}

const props = withDefaults(defineProps<Props>(), { localUploadsEnabled: true });

const emit = defineEmits<{
  close: [];
  'update:oldPhrase': [value: string];
  'update:newPhrase': [value: string];
  'update:confirmNewPhrase': [value: string];
  'change-phrase': [];
  'retry-recovery': [];
  'continue-without-recovery': [];
  'logout-global': [];
  'set-provider': [provider: 'local' | 'google_drive'];
  'link-google': [];
  'reauthorize-google': [account: LinkedGoogleAccount];
  'unlink-google': [accountId: number];
  'set-trash-retention': [days: number];
}>();
function readStorageFlag(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

const { folderColor, folderColors, setFolderColor } = useFolderColor();
const draftFolderColor = ref(folderColor.value);

const FOLDER_COLOR_LABELS: Readonly<Record<string, string>> = {
  violet: 'Violeta',
  indigo: 'Índigo',
  blue: 'Azul',
  cyan: 'Ciano',
  teal: 'Turquesa',
  green: 'Verde',
  yellow: 'Amarelo',
  orange: 'Laranja',
  red: 'Vermelho',
  pink: 'Rosa',
  magenta: 'Magenta',
  grey: 'Cinza',
  black: 'Preto',
  bluegrey: 'Azul acinzentado',
  brown: 'Marrom',
  nordic: 'Nórdico',
  yaru: 'Yaru',
};

function folderColorLabel(color: string): string {
  return FOLDER_COLOR_LABELS[color] ?? color;
}

function writeStorageFlag(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // localStorage indisponível.
  }
}

const videoConversionSettingsEnabled = appConfig.videoConversionSettingsEnabled;
const convertVideos = ref(
  videoConversionSettingsEnabled
    ? readStorageFlag('preferred_convert_incompatible') !== 'false'
    : true,
);
const conversionMode = ref<'pure' | 'compressed'>(
  videoConversionSettingsEnabled && readStorageFlag('preferred_incompatible_mode') === 'compressed'
    ? 'compressed'
    : 'pure',
);

watch(convertVideos, (value) => {
  writeStorageFlag('preferred_convert_incompatible', value ? 'true' : 'false');
});

watch(conversionMode, (value) => {
  writeStorageFlag('preferred_incompatible_mode', value);
});
const sessions = ref<SessionInfo[]>([]);
const sessionsLoading = ref(true);
const sessionsError = ref<string | null>(null);
const revokingSessionId = ref<string | null>(null);
const failedAccountPictures = ref<Set<string>>(new Set());
const confirmingGlobalLogout = ref(false);
const logoutButton = ref<HTMLButtonElement | null>(null);
const cancelLogoutButton = ref<HTMLButtonElement | null>(null);

async function setLogoutConfirmation(open: boolean): Promise<void> {
  confirmingGlobalLogout.value = open;
  await nextTick();
  (open ? cancelLogoutButton.value : logoutButton.value)?.focus();
}

function hasUsableAccountPicture(account: LinkedGoogleAccount): boolean {
  const picture = account.accountPicture?.trim();
  return isSafeAvatarUrl(picture) && !failedAccountPictures.value.has(picture);
}

function onAccountPictureError(url: string | undefined): void {
  const picture = url?.trim();
  if (!picture) return;
  failedAccountPictures.value = new Set([...failedAccountPictures.value, picture]);
}

function requestClose(save = false): void {
  if (props.isChangingPhrase || props.changePhraseWarning) return;
  if (save && draftFolderColor.value !== folderColor.value) setFolderColor(draftFolderColor.value);
  draftFolderColor.value = folderColor.value;
  emit('close');
}

function onPhraseInput(field: 'oldPhrase' | 'newPhrase' | 'confirmNewPhrase', event: Event): void {
  const value = (event.target as HTMLInputElement).value;
  if (field === 'oldPhrase') emit('update:oldPhrase', value);
  else if (field === 'newPhrase') emit('update:newPhrase', value);
  else emit('update:confirmNewPhrase', value);
}

const dialog = ref<HTMLElement | null>(null);
useDialogFocus(dialog, {
  getOpener: () => props.opener,
  onEscape: () => {
    if (document.querySelector('.dialog-backdrop')) return;
    if (confirmingGlobalLogout.value) void setLogoutConfirmation(false);
    else requestClose();
  },
});

async function loadSessions(): Promise<void> {
  sessionsLoading.value = true;
  sessionsError.value = null;
  try {
    sessions.value = await authSession.getSessions();
  } catch {
    sessionsError.value = 'Não foi possível carregar as sessões.';
  } finally {
    sessionsLoading.value = false;
  }
}

async function revokeSession(sessionId: string): Promise<void> {
  if (revokingSessionId.value) return;
  revokingSessionId.value = sessionId;
  sessionsError.value = null;
  try {
    await authSession.revokeSession(sessionId);
    sessions.value = sessions.value.filter((session) => session.id !== sessionId);
  } catch {
    sessionsError.value = 'Não foi possível revogar a sessão.';
  } finally {
    revokingSessionId.value = null;
  }
}

function formatSessionDate(value: string): string {
  if (!value) return 'Data desconhecida';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' }).format(date);
}

let mouseDownInsideDialog = false;

function onBackdropMouseDown(event: MouseEvent): void {
  mouseDownInsideDialog = event.target !== event.currentTarget;
}

function onBackdropClick(): void {
  if (!mouseDownInsideDialog) requestClose();
  mouseDownInsideDialog = false;
}

onMounted(loadSessions);
</script>

<template>
  <div class="modal-backdrop" @mousedown="onBackdropMouseDown" @click="onBackdropClick">
    <div
      ref="dialog"
      class="settings-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Configurações do Drive"
      tabindex="-1"
      @click.stop
    >
      <div class="modal-header">
        <h3>Configurações do Drive</h3>
        <button
          class="close-btn"
          type="button"
          aria-label="Fechar"
          :disabled="props.isChangingPhrase || !!props.changePhraseWarning"
          @click="requestClose()"
        >
          <span class="material-symbols-outlined">close</span>
        </button>
      </div>

      <div class="modal-body">
        <div class="settings-section">
          <h4 class="section-title">Destino de Armazenamento</h4>
          <p class="section-desc">
            Escolha onde guardar seus arquivos criptografados de ponta a ponta.
          </p>
          <div class="storage-switch-container">
            <button
              v-if="localUploadsEnabled"
              class="switch-option"
              :class="{ active: storageProvider === 'local' }"
              type="button"
              @click="emit('set-provider', 'local')"
            >
              <span class="material-symbols-outlined option-icon">dns</span>
              <div class="option-details">
                <span class="option-name">Servidor Local</span>
                <span class="option-sub">Armazenamento no Nanika</span>
              </div>
            </button>
            <button
              class="switch-option"
              :class="{ active: storageProvider === 'google_drive' }"
              type="button"
              @click="emit('set-provider', 'google_drive')"
            >
              <span class="material-symbols-outlined option-icon">cloud_queue</span>
              <div class="option-details">
                <span class="option-name">Google Drive</span>
                <span class="option-sub">Criptografado na sua nuvem</span>
              </div>
            </button>
          </div>

          <div v-if="storageProvider === 'google_drive'" class="gdrive-section fade-in">
            <h4 class="section-title">Contas Google Drive vinculadas</h4>

            <template v-if="linkedAccounts.length === 0">
              <div class="warning-box">
                <span class="material-symbols-outlined warning-icon">warning</span>
                <p>
                  Nenhuma conta vinculada. Para carregar arquivos via Google Drive, você precisa
                  vincular sua conta do Google.
                </p>
              </div>
              <button class="google-link-btn" type="button" @click="emit('link-google')">
                <span class="material-symbols-outlined">link</span>
                Vincular nova conta Google
              </button>
            </template>

            <template v-else>
              <div class="accounts-list">
                <div v-for="account in linkedAccounts" :key="account.id" class="account-item">
                  <div class="account-info">
                    <img
                      v-if="hasUsableAccountPicture(account)"
                      class="user-bubble-img account-avatar-icon"
                      :src="account.accountPicture"
                      :alt="'Foto de ' + account.accountEmail"
                      referrerpolicy="no-referrer"
                      decoding="async"
                      loading="lazy"
                      @error="onAccountPictureError(account.accountPicture)"
                    />
                    <span v-else class="material-symbols-outlined account-avatar-icon">
                      account_circle
                    </span>
                    <span class="account-email">{{ account.accountEmail }}</span>
                  </div>
                  <button
                    v-if="account.status === 'ready'"
                    class="reauthorize-btn-item"
                    type="button"
                    :disabled="googleReauthBusy"
                    @click="emit('reauthorize-google', account)"
                  >
                    Reautorizar
                  </button>
                  <button
                    class="unlink-btn-item"
                    type="button"
                    title="Desvincular conta"
                    @click="emit('unlink-google', account.id)"
                  >
                    <span class="material-symbols-outlined text-danger">delete</span>
                  </button>
                </div>
              </div>
              <button
                class="google-link-btn outline-btn"
                type="button"
                @click="emit('link-google')"
              >
                <span class="material-symbols-outlined">add</span>
                Vincular outra conta Google
              </button>
            </template>

            <p v-if="googleReauthError" class="google-reauth-error" role="alert">
              {{ googleReauthError }}
            </p>
          </div>
        </div>

        <div v-if="videoConversionSettingsEnabled" class="settings-section section-separator">
          <div class="media-section-heading">
            <div>
              <h4 class="section-title">Conversão de Vídeos Incompatíveis</h4>
              <p class="section-desc media-desc">
                Arquivos como MKV e AVI não tocam nativamente na web. Converter garante reprodução
                instantânea.
              </p>
            </div>
            <label class="toggle-switch">
              <input v-model="convertVideos" type="checkbox" />
              <span class="toggle-slider"></span>
            </label>
          </div>

          <div v-if="convertVideos" class="conversion-modes">
            <div class="storage-switch-container">
              <button
                class="switch-option"
                :class="{ active: conversionMode === 'pure' }"
                type="button"
                @click="conversionMode = 'pure'"
              >
                <span class="material-symbols-outlined option-icon">high_quality</span>
                <div class="option-details">
                  <span class="option-name">Pura</span>
                  <span class="option-sub"
                    >Mantém resolução original e qualidade sem perdas perceptíveis.</span
                  >
                </div>
              </button>
              <button
                class="switch-option"
                :class="{ active: conversionMode === 'compressed' }"
                type="button"
                @click="conversionMode = 'compressed'"
              >
                <span class="material-symbols-outlined option-icon">compress</span>
                <div class="option-details">
                  <span class="option-name">Comprimida</span>
                  <span class="option-sub"
                    >Reduz drasticamente o tamanho e otimiza para internet lenta.</span
                  >
                </div>
              </button>
            </div>
          </div>
        </div>

        <div class="settings-section section-separator">
          <h4 class="section-title phrase-title">Alterar Frase de Segurança</h4>
          <p class="section-desc phrase-desc">
            Atualize a frase utilizada para proteger seu drive.
          </p>
          <form class="phrase-form" @submit.prevent="emit('change-phrase')">
            <div class="form-group">
              <label for="old-phrase">Frase Atual</label>
              <input
                id="old-phrase"
                :value="props.oldPhrase"
                type="password"
                required
                placeholder="Introduza a frase atual"
                :disabled="props.isChangingPhrase"
                autocomplete="current-password"
                @input="onPhraseInput('oldPhrase', $event)"
              />
            </div>
            <div class="form-group">
              <label for="new-phrase">Nova Frase</label>
              <input
                id="new-phrase"
                :value="props.newPhrase"
                type="password"
                required
                minlength="8"
                placeholder="Minimo 8 caracteres"
                :disabled="props.isChangingPhrase"
                autocomplete="new-password"
                @input="onPhraseInput('newPhrase', $event)"
              />
            </div>
            <div class="form-group">
              <label for="confirm-new-phrase">Confirmar Nova Frase</label>
              <input
                id="confirm-new-phrase"
                :value="props.confirmNewPhrase"
                type="password"
                required
                placeholder="Repita a nova frase"
                :disabled="props.isChangingPhrase"
                autocomplete="new-password"
                @input="onPhraseInput('confirmNewPhrase', $event)"
              />
            </div>

            <div v-if="props.changePhraseError" class="phrase-error" role="alert">
              {{ props.changePhraseError }}
            </div>
            <div v-if="props.changePhraseSuccess" class="phrase-success" role="status">
              {{ props.changePhraseSuccess }}
            </div>
            <div v-if="props.changePhraseWarning" class="recovery-warning-box" role="alert">
              <strong>Frase alterada no cofre.</strong>
              <p>{{ props.changePhraseWarning }}</p>
              <div class="recovery-actions">
                <button
                  id="retry-recovery-btn"
                  class="secondary-btn"
                  type="button"
                  :disabled="props.isChangingPhrase"
                  @click="emit('retry-recovery')"
                >
                  Tentar novamente
                </button>
                <button
                  id="continue-without-recovery-btn"
                  class="secondary-btn"
                  type="button"
                  :disabled="props.isChangingPhrase"
                  @click="emit('continue-without-recovery')"
                >
                  Continuar sem baixar
                </button>
              </div>
            </div>

            <button
              id="change-phrase-submit-btn"
              class="btn-primary phrase-submit"
              type="submit"
              :disabled="props.isChangingPhrase || !props.vaultUnlocked"
            >
              {{ props.isChangingPhrase ? 'A processar...' : 'Atualizar Frase' }}
            </button>
          </form>
        </div>

        <div class="settings-section section-separator">
          <h4 class="section-title">Tema</h4>
          <p class="section-desc">Escolha entre o tema escuro padrão e o tema claro.</p>
          <div class="theme-choice-grid" role="group" aria-label="Tema da interface">
            <button
              type="button"
              class="theme-choice-btn"
              :class="{ active: currentTheme === 'default' }"
              :aria-pressed="currentTheme === 'default'"
              @click="applyTheme('default')"
            >
              <span class="material-symbols-outlined">dark_mode</span>
              <span>Escuro</span>
            </button>
            <button
              type="button"
              class="theme-choice-btn"
              :class="{ active: currentTheme === 'light' }"
              :aria-pressed="currentTheme === 'light'"
              @click="applyTheme('light')"
            >
              <span class="material-symbols-outlined">light_mode</span>
              <span>Claro</span>
            </button>
          </div>
        </div>

        <div class="settings-section section-separator">
          <h4 class="section-title">Cor das Pastas</h4>
          <p class="section-desc">
            Personalize a cor das pastas dos ícones Papirus exibidos no navegador de arquivos.
          </p>
          <div class="folder-color-grid" role="group" aria-label="Cor das pastas">
            <button
              v-for="color in folderColors"
              :key="color"
              type="button"
              class="folder-color-swatch"
              :class="{ active: draftFolderColor === color }"
              :data-folder-color="color"
              :aria-label="`Cor da pasta: ${folderColorLabel(color)}`"
              :aria-pressed="draftFolderColor === color"
              :title="folderColorLabel(color)"
              @click="draftFolderColor = color"
            >
              <img
                :src="recolorPlaceSvg('folder.svg', color)"
                alt=""
                class="folder-swatch-icon"
                decoding="async"
                draggable="false"
              />
              <span class="folder-swatch-name">{{ folderColorLabel(color) }}</span>
            </button>
          </div>
        </div>

        <div class="settings-section section-separator detail-section">
          <h4 class="section-title">Lixeira</h4>
          <p class="section-desc">
            Defina por quanto tempo os itens ficam na lixeira antes de serem excluídos
            permanentemente.
          </p>
          <label class="trash-retention-row">
            <span>Excluir automaticamente após</span>
            <div class="trash-retention-select-wrap">
              <select
                :value="trashRetentionDays"
                class="trash-retention-select"
                @change="
                  emit('set-trash-retention', Number(($event.target as HTMLSelectElement).value))
                "
              >
                <option :value="7">7 dias</option>
                <option :value="30">30 dias</option>
                <option :value="90">90 dias</option>
              </select>
              <span class="material-symbols-outlined trash-retention-chevron" aria-hidden="true">
                expand_more
              </span>
            </div>
          </label>
        </div>

        <div class="settings-section section-separator detail-section">
          <h4 class="section-title">Sessões e dispositivos</h4>
          <p class="section-desc">
            Sessões ativas da sua conta. Revogue qualquer uma que não reconheça.
          </p>
          <div v-if="sessionsLoading" class="session-status">Carregando sessões...</div>
          <div v-else-if="sessionsError" class="session-error">{{ sessionsError }}</div>
          <div v-else-if="sessions.length === 0" class="session-status">
            Nenhuma sessão ativa encontrada.
          </div>
          <div v-else class="session-list">
            <div v-for="(session, index) in sessions" :key="session.id" class="session-item">
              <div class="session-info">
                <span class="material-symbols-outlined">devices</span>
                <div>
                  <strong>{{
                    session.device_label ||
                    (session.current
                      ? 'Sessão atual'
                      : `Dispositivo não identificado · ${session.id}`)
                  }}</strong>
                  <span>{{ formatSessionDate(session.created_at) }}</span>
                </div>
              </div>
              <span v-if="session.current" class="session-current">Este dispositivo</span>
              <button
                v-else
                class="session-revoke"
                type="button"
                :aria-label="`${revokingSessionId === session.id ? 'Revogando' : 'Revogar'} sessão ${index + 1}, iniciada em ${formatSessionDate(session.created_at)}`"
                :disabled="revokingSessionId === session.id"
                @click="revokeSession(session.id)"
              >
                {{ revokingSessionId === session.id ? 'Revogando...' : 'Revogar' }}
              </button>
            </div>
          </div>
        </div>

        <div class="settings-section section-separator detail-section">
          <h4 class="section-title danger-title">Segurança da Conta</h4>
          <p class="section-desc">
            Esta ação encerra todas as sessões ativas, incluindo a deste dispositivo.
          </p>
          <button
            v-if="!confirmingGlobalLogout"
            ref="logoutButton"
            class="logout-global-btn"
            type="button"
            @click="setLogoutConfirmation(true)"
          >
            <span class="material-symbols-outlined" aria-hidden="true">devices</span>
            Sair de todos os dispositivos
          </button>
          <div v-else role="group" aria-label="Confirmar saída de todos os dispositivos">
            <p class="section-desc">
              Confirme para sair agora. Salve seu trabalho antes de continuar.
            </p>
            <button
              ref="cancelLogoutButton"
              class="session-revoke"
              type="button"
              @click="setLogoutConfirmation(false)"
            >
              Cancelar
            </button>
            <button class="logout-global-btn" type="button" @click="emit('logout-global')">
              Confirmar saída de todos os dispositivos
            </button>
          </div>
        </div>
      </div>

      <div class="modal-footer">
        <button
          class="btn-primary"
          type="button"
          :disabled="props.isChangingPhrase || !!props.changePhraseWarning"
          @click="requestClose(true)"
        >
          Salvar e Fechar
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.settings-modal {
  width: 520px;
  max-width: 90%;
  max-height: 85vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--default-context-bg);
  border: 1px solid var(--default-context-border);
  border-radius: 0;
  box-shadow: var(--default-context-shadow);
  color: var(--default-workspace-text);
  font-family: 'Segoe UI', sans-serif;
  line-height: 1.5;
  transform: translate3d(0, 0, 0);
  will-change: transform, opacity;
}

.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.58);
}

.modal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 20px 24px;
  border-bottom: 1px solid var(--default-context-border);
  background: var(--default-workspace-surface);
}

.modal-header h3 {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  color: var(--default-workspace-text);
}

.close-btn {
  background: transparent;
  border: 0;
  color: var(--default-workspace-muted);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 4px;
  border-radius: 50%;
}

.close-btn:hover {
  background: var(--default-context-hover);
  color: var(--default-workspace-text);
}

.close-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.modal-body {
  padding: 24px;
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 24px;
}

.settings-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.section-separator {
  margin-top: 24px;
  border-top: 1px solid #e2e8f0;
  padding-top: 16px;
}

.section-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--default-workspace-text);
  margin: 0;
}

.section-desc {
  font-size: 13px;
  color: var(--default-workspace-muted);
  margin: 0;
}

.danger-title {
  color: #dc2626;
}

.storage-switch-container {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
  margin-top: 8px;
}

.switch-option {
  background: var(--default-workspace-surface-alt);
  border: 2px solid var(--default-context-border);
  border-radius: 0;
  padding: 16px;
  display: flex;
  align-items: flex-start;
  gap: 12px;
  cursor: pointer;
  text-align: left;
  color: var(--default-workspace-text);
  font-family: 'Segoe UI', sans-serif;
  font-size: 13.3333px;
  line-height: normal;
}

.switch-option:hover {
  background: var(--default-context-hover);
}

.switch-option.active {
  border-color: var(--default-item-selected-border);
  background: var(--default-item-selected-bg);
}

.option-icon {
  font-size: 24px;
  color: var(--default-workspace-muted);
  margin-top: 2px;
}

.switch-option.active .option-icon {
  color: var(--default-accent);
}

.option-details {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.option-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--default-workspace-text);
}

.option-sub {
  font-size: 11px;
  color: var(--default-workspace-muted);
}

.media-section-heading {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}

.media-section-heading .section-title {
  margin-bottom: 4px;
}

.media-desc {
  margin-top: 0;
  line-height: 1.4;
}

.conversion-modes {
  margin-top: 16px;
}

.toggle-switch {
  position: relative;
  display: inline-block;
  width: 44px;
  height: 24px;
  flex-shrink: 0;
  margin-left: 12px;
}

.toggle-switch input {
  opacity: 0;
  width: 0;
  height: 0;
}

.toggle-slider {
  position: absolute;
  cursor: pointer;
  inset: 0;
  background-color: var(--default-context-border);
  transition: 0.3s;
  border-radius: 0;
}

.toggle-slider::before {
  position: absolute;
  content: '';
  height: 18px;
  width: 18px;
  left: 3px;
  bottom: 3px;
  background-color: var(--default-workspace-text);
  transition: 0.3s;
  border-radius: 50%;
}

.toggle-switch input:checked + .toggle-slider {
  background-color: var(--default-item-selected-border);
}

.toggle-switch input:checked + .toggle-slider::before {
  transform: translateX(20px);
}

.phrase-title {
  margin-bottom: 4px;
}

.phrase-desc {
  margin-bottom: 12px;
}

.phrase-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.form-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.form-group label {
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--default-workspace-text);
}

.form-group input {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 12px;
  border: 1px solid var(--default-context-border);
  border-radius: 0;
  background: var(--default-workspace-surface-alt);
  color: var(--default-workspace-text);
  font-family: 'Segoe UI', sans-serif;
  font-size: 13px;
  line-height: normal;
}

.form-group input:disabled {
  opacity: 0.7;
}

.phrase-submit {
  margin-top: 8px;
  align-self: flex-start;
  padding: 8px 16px;
  border-radius: 0;
  font-size: 13px;
}

.btn-primary.phrase-submit {
  padding: 8px 16px;
  border-radius: 0;
  font-size: 13px;
}

.detail-section .section-title {
  margin-bottom: 4px;
}

.detail-section .section-desc {
  margin-bottom: 12px;
}

.phrase-error {
  font-size: 12px;
  color: #d93025;
  font-weight: 500;
  margin-top: 4px;
}

.phrase-success {
  font-size: 12px;
  color: #137333;
  font-weight: 500;
  margin-top: 4px;
}

.recovery-warning-box {
  padding: 10px 12px;
  border: 1px solid #7a5b18;
  border-radius: 0;
  background: #2f2718;
  color: #f4c15a;
  font-size: 12px;
}

.recovery-warning-box strong {
  display: block;
  margin-bottom: 4px;
}

.recovery-warning-box p {
  margin: 0;
  line-height: 1.5;
}

.recovery-actions {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}

.secondary-btn {
  padding: 6px 10px;
  border: 1px solid var(--default-context-border);
  border-radius: 0;
  background: transparent;
  color: var(--default-workspace-text);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.secondary-btn:hover:not(:disabled) {
  background: var(--default-context-hover);
}

.secondary-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.trash-retention-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 12px;
  border: 1px solid var(--default-workspace-border);
  border-radius: 0;
  background: var(--default-workspace-surface-alt);
  font-size: 13px;
  color: var(--default-workspace-text);
}

.trash-retention-select-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}

.trash-retention-select {
  appearance: none;
  -webkit-appearance: none;
  height: 32px;
  padding: 0 32px 0 12px;
  border: 1px solid var(--default-workspace-border-strong);
  border-radius: 0;
  background: var(--default-surface);
  color: var(--default-workspace-text);
  font: inherit;
  font-size: 13px;
  line-height: 30px;
  box-sizing: border-box;
  cursor: pointer;
}

.trash-retention-select:hover {
  border-color: var(--default-workspace-text);
}

.trash-retention-select:focus-visible {
  outline: none;
  border-color: var(--default-accent);
}

.trash-retention-chevron {
  position: absolute;
  right: 8px;
  top: 50%;
  transform: translateY(-50%);
  font-size: 18px;
  line-height: 1;
  color: var(--default-workspace-muted);
  pointer-events: none;
}

.session-status {
  font-size: 12px;
  color: var(--default-workspace-muted);
}

.session-error {
  font-size: 12px;
  color: #c5221f;
}

.session-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.session-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--default-workspace-border);
  border-radius: 0;
  background: var(--default-workspace-surface);
}

.session-info {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.session-info .material-symbols-outlined {
  color: var(--default-workspace-muted);
  font-size: 20px;
}

.session-info > div {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.session-info strong {
  font-size: 13px;
  color: var(--default-workspace-text);
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.session-info span {
  font-size: 12px;
  color: var(--default-workspace-muted);
}

.session-current {
  font-size: 11px;
  color: #8fe0a6;
  background: #1e3a2a;
  padding: 3px 8px;
  border-radius: 0;
  white-space: nowrap;
}

.session-revoke {
  background: transparent;
  border: 1px solid var(--default-workspace-border-strong);
  border-radius: 0;
  padding: 6px 10px;
  color: #ff8a80;
  font-size: 12px;
  cursor: pointer;
}

.session-revoke:hover:not(:disabled) {
  background: #3a2323;
}

.session-revoke:disabled {
  opacity: 0.6;
  cursor: default;
}

.logout-global-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  background: var(--default-context-hover);
  border: 1px solid var(--default-context-border);
  border-radius: 0;
  padding: 10px 16px;
  font-size: 14px;
  font-weight: 500;
  color: var(--default-workspace-text);
  cursor: pointer;
  font-family: 'Roboto', sans-serif;
}

.logout-global-btn:hover {
  background: #3a2323;
  border-color: #7f1d1d;
  color: #ff8a80;
}

.logout-global-btn .material-symbols-outlined {
  font-size: 20px;
  line-height: 20px;
}

.modal-footer {
  padding: 16px 24px;
  border-top: 1px solid var(--default-context-border);
  display: flex;
  justify-content: flex-end;
  background: var(--default-workspace-surface);
}

.btn-primary {
  background: var(--default-accent);
  color: #10202d;
  border: 0;
  border-radius: 0;
  padding: 10px 20px;
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
  font-family: 'Segoe UI', sans-serif;
}

.btn-primary:hover {
  background: #d0d0d0;
}

.gdrive-section {
  border-top: 1px solid #f1f5f9;
  margin-top: 16px;
  padding-top: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.fade-in {
  animation: fadeIn 0.2s ease-out;
}

@keyframes fadeIn {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.warning-box {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px;
  border: 1px solid #fde68a;
  border-radius: 0;
  background: #fffbeb;
}

.warning-icon {
  color: #d97706;
  font-size: 20px;
}

.warning-box p {
  margin: 0;
  color: #92400e;
  font-size: 12px;
  line-height: 1.5;
}

.google-link-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 10px 16px;
  border: none;
  border-radius: 0;
  background: #2563eb;
  color: white;
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: normal;
  cursor: pointer;
  transition: background 0.2s;
}

.google-link-btn:hover {
  background: #1d4ed8;
}

.google-link-btn.outline-btn {
  margin-top: 8px;
  border: 1px solid #dbeafe;
  background: transparent;
  color: #2563eb;
}

.google-link-btn.outline-btn:hover {
  border-color: #bfdbfe;
  background: #f0f5ff;
}

.accounts-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.account-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border: 1px solid #f1f5f9;
  border-radius: 0;
  background: #f8fafc;
}

.account-info {
  display: flex;
  align-items: center;
  gap: 8px;
}

.account-avatar-icon {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  color: #94a3b8;
  font-size: 20px;
  object-fit: cover;
}

.account-email {
  color: #334155;
  font-size: 13px;
  font-weight: 500;
}

.reauthorize-btn-item {
  border: 1px solid currentColor;
  color: inherit;
  border-radius: 0;
  background: transparent;
  padding: 4px 8px;
  cursor: pointer;
}

.reauthorize-btn-item:disabled {
  opacity: 0.6;
}

.google-reauth-error {
  color: #dc2626;
  font-size: 13px;
  margin: 0;
}

.unlink-btn-item {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 4px;
  border: none;
  border-radius: 0;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
  transition: all 0.2s;
}

.unlink-btn-item:hover {
  background: #fee2e2;
  color: #ef4444;
}

.text-danger {
  color: inherit;
  font-size: 20px;
}

:root[data-theme='default'] .account-item {
  border-color: var(--default-context-border);
  background: var(--default-workspace-surface-alt);
  color: var(--default-workspace-text);
}

:root[data-theme='default'] .account-email {
  color: var(--default-workspace-muted);
}

:root[data-theme='default'] .account-avatar-icon {
  color: var(--default-workspace-muted);
}

:root[data-theme='default'] .warning-box {
  border-color: var(--default-context-border);
  background: var(--default-context-hover);
}

:root[data-theme='default'] .warning-icon {
  color: #f4b41a;
}

:root[data-theme='default'] .google-link-btn {
  background: var(--default-accent);
  color: #10202d;
}

:root[data-theme='default'] .google-link-btn.outline-btn {
  border-color: var(--default-context-border);
  background: transparent;
  color: var(--default-accent);
}

:root[data-theme='default'] .unlink-btn-item:hover {
  background: var(--default-context-hover);
  color: #f28b82;
}

.theme-choice-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(128px, 1fr));
  gap: 8px;
}

.theme-choice-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 0;
  border: 1px solid var(--default-workspace-border);
  background: var(--default-workspace-surface);
  color: var(--default-workspace-text);
  font-size: 12px;
  cursor: pointer;
}

.theme-choice-btn:hover {
  background: var(--default-workspace-hover);
}

.theme-choice-btn.active {
  background: var(--default-item-selected-bg);
  border-color: var(--default-item-selected-border);
}

.theme-choice-btn .material-symbols-outlined {
  font-size: 18px;
}

.folder-color-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(116px, 1fr));
  gap: 8px;
}

.folder-color-swatch {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 0;
  border: 1px solid var(--default-workspace-border);
  background: var(--default-workspace-surface);
  color: var(--default-workspace-text);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.folder-color-swatch:hover {
  background: var(--default-workspace-hover);
}

.folder-color-swatch.active {
  background: var(--default-item-selected-bg);
  border-color: var(--default-item-selected-border);
}

.folder-swatch-icon {
  width: 20px;
  height: 20px;
  flex-shrink: 0;
  object-fit: contain;
}

.folder-swatch-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 600px) {
  .modal-backdrop {
    padding: 12px !important;
    height: 100dvh;
    box-sizing: border-box;
  }

  .settings-modal {
    width: 100%;
    max-width: calc(100vw - 24px);
    max-height: calc(100dvh - 24px);
  }

  .modal-header,
  .settings-modal .modal-header {
    padding: 14px 16px;
  }

  .modal-body,
  .settings-modal .modal-body {
    padding: 16px;
  }

  .modal-footer,
  .settings-modal .modal-footer {
    padding: 12px 16px;
    flex-wrap: wrap;
    gap: 8px;
  }

  .storage-switch-container {
    grid-template-columns: 1fr;
    gap: 10px;
  }

  .account-item {
    gap: 8px;
  }

  .account-info {
    min-width: 0;
  }

  .account-email {
    overflow: hidden;
    text-overflow: ellipsis;
    word-break: break-all;
  }

  .trash-retention-row {
    flex-wrap: wrap;
    gap: 8px;
  }

  .session-revoke {
    flex-shrink: 0;
  }

  .recovery-actions {
    flex-wrap: wrap;
  }
}
</style>
