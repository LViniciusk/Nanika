<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, onUnmounted, ref } from 'vue';
import { useDialogFocus } from '@/shared/ui/useDialogFocus';
import { authSession } from '@/entities/session/api/auth-session';
import { ApiError } from '@/shared/api/api-client';
import { encryptName } from '@/shared/crypto/kasumi-crypto';
import { parseDriveFileSecret } from '@/shared/crypto/drive-file-secret';
import { vaultSession } from '@/entities/vault/model/vault-session';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';
import {
  buildShareUrl,
  fdkBytesFromShareFragment,
  shareFragmentFromFdk,
} from '@/entities/drive-entry/lib/share';

interface ShareLink {
  id: number;
  share_id: string;
  created_at: string;
  expires_at: string | null;
  password_protected: boolean;
  max_downloads: number | null;
  download_count: number;
  access_count: number;
  is_active?: boolean;
}

interface ShareAccess {
  created_at: string;
  event: string;
  ip_prefix: string | null;
}

const props = defineProps<{ entry: DriveEntry }>();
const emit = defineEmits<{ close: []; 'share-status': [entryId: number, active: boolean] }>();

const shares = ref<ShareLink[]>([]);
const sharesLoaded = ref(false);
const loading = ref(false);
const error = ref<string | null>(null);
const generatedLink = ref<string | null>(null);
const expiresInHours = ref<number | null>();
const sharePassword = ref('');
const removePassword = ref(false);
const downloadLimit = ref<string>();
const accesses = ref<ShareAccess[]>([]);
const accessesLoading = ref(false);
const accessesRequested = ref(false);
const accessesError = ref(false);
const activeShare = computed(() => shares.value[0]);
const revokingId = ref<string | null>(null);
const revokeTarget = ref<string | null>(null);
const revokeDialog = ref<HTMLElement | null>(null);
const copyFeedback = ref<'copied' | 'manual' | null>(null);
const linkInput = ref<HTMLInputElement | null>(null);
const dialog = ref<HTMLElement | null>(null);
useDialogFocus(dialog, { initialFocus: '.close-btn' });
useDialogFocus(revokeDialog, {
  initialFocus: '.revoke-cancel-btn',
  onEscape: closeRevokeConfirmation,
});

function updateShares(value: ShareLink[]): void {
  shares.value = value;
  emit(
    'share-status',
    props.entry.id,
    value.some((share) => share.is_active !== false),
  );
}

const unavailableMessage = computed(() => {
  if (props.entry.kind === 'folder') {
    return 'Pastas não podem ser compartilhadas publicamente.';
  }
  return null;
});

const client = authSession.getApiClient();

async function fdkBase64(): Promise<string> {
  if (!props.entry.encryptedFdk) throw new Error('Chave de criptografia do ficheiro ausente.');
  const secret = parseDriveFileSecret(
    await vaultSession.decryptMetadataName(props.entry.encryptedFdk),
  );
  if (!secret) throw new Error('Chave de criptografia do arquivo inválida.');
  return secret.base64Key;
}

async function resolveShareUrl(shareId: string): Promise<void> {
  if (unavailableMessage.value) {
    generatedLink.value = null;
    return;
  }
  try {
    generatedLink.value = buildShareUrl(window.location.origin, shareId, await fdkBase64());
  } catch (cause) {
    error.value =
      cause instanceof Error ? cause.message : 'Falha ao descriptografar chave do arquivo.';
  }
}

async function loadActiveShares(): Promise<void> {
  if (unavailableMessage.value) {
    loading.value = false;
    generatedLink.value = null;
    shares.value = [];
    return;
  }
  loading.value = true;
  error.value = null;
  try {
    const result = await client.get<ShareLink[]>(`/files/${props.entry.id}/shares`, {
      withCredentials: true,
    });
    updateShares(Array.isArray(result) ? result : []);
    sharesLoaded.value = true;
    if (shares.value.length > 0) {
      await resolveShareUrl(shares.value[0]!.share_id);
    } else {
      generatedLink.value = null;
    }
  } catch {
    error.value = 'Não foi possível carregar a lista de compartilhamentos.';
  } finally {
    loading.value = false;
  }
}

async function resolvedEntryPlainName(): Promise<string> {
  if (props.entry.decryptedName) return props.entry.decryptedName;
  if (!props.entry.encryptedName) return 'arquivo';
  try {
    return await vaultSession.decryptMetadataName(props.entry.encryptedName);
  } catch {
    throw new Error('Não foi possível descriptografar o nome do arquivo.');
  }
}

async function generateLink(): Promise<void> {
  if (unavailableMessage.value || loading.value || !sharesLoaded.value) return;
  const limitInput = downloadLimit.value?.trim();
  const limit = limitInput ? Number(limitInput) : null;
  if (limit !== null && (!/^[0-9]+$/.test(limitInput ?? '') || limit < 1 || limit > 100000)) {
    error.value = 'O limite de downloads deve ser um inteiro entre 1 e 100.000.';
    return;
  }
  if (limit !== null && limit < (activeShare.value?.download_count ?? 0)) {
    error.value = 'O limite não pode ser menor do que a quantidade de downloads já realizados.';
    return;
  }
  const password = sharePassword.value;
  if (!removePassword.value && password && [...password.trim()].length < 8) {
    error.value = 'Use pelo menos 8 caracteres para a senha do link.';
    return;
  }
  if (!removePassword.value && new TextEncoder().encode(password).length > 128) {
    error.value = 'A senha excede o limite de 128 bytes.';
    return;
  }
  const options = {
    ...(expiresInHours.value !== undefined ? { expires_in_hours: expiresInHours.value } : {}),
    ...(removePassword.value ? { password: null } : password ? { password } : {}),
    ...(downloadLimit.value !== undefined ? { max_downloads: limit } : {}),
  };
  loading.value = true;
  error.value = null;
  try {
    if (activeShare.value) {
      await client.post<{ share_uuid: string }>(
        `/files/${props.entry.id}/share`,
        { update_share_id: activeShare.value.share_id, ...options },
        { withCredentials: true },
      );
      sharePassword.value = '';
      removePassword.value = false;
      expiresInHours.value = undefined;
      downloadLimit.value = undefined;
      await loadActiveShares();
      return;
    }
    const fdk = await fdkBase64();
    const fragment = shareFragmentFromFdk(fdk);
    const bytes = fdkBytesFromShareFragment(fragment);
    const plainName = await resolvedEntryPlainName();
    try {
      const encryptedNameFdk = await encryptName(plainName, bytes);
      const res = await client.post<{ share_uuid: string }>(
        `/files/${props.entry.id}/share`,
        {
          create_only: true,
          encrypted_name_fdk: encryptedNameFdk,
          ...options,
        },
        { withCredentials: true },
      );
      sharePassword.value = '';
      expiresInHours.value = undefined;
      downloadLimit.value = undefined;
      generatedLink.value = buildShareUrl(window.location.origin, res.share_uuid, fdk);
      emit('share-status', props.entry.id, true);
      try {
        const result = await client.get<ShareLink[]>(`/files/${props.entry.id}/shares`, {
          withCredentials: true,
        });
        updateShares(Array.isArray(result) ? result : []);
        accesses.value = [];
        accessesRequested.value = false;
      } catch {
        // Link já foi gerado; a lista pode ser atualizada depois.
      }
    } finally {
      bytes.fill(0);
    }
  } catch (cause) {
    const code = cause instanceof ApiError ? (cause.data as { code?: string } | null)?.code : null;
    if (
      code === 'SHARE_ALREADY_EXISTS' ||
      (cause instanceof ApiError && cause.status === 404 && activeShare.value)
    ) {
      await loadActiveShares();
    }
    error.value =
      cause instanceof Error ? cause.message : 'Não foi possível gerar o link de compartilhamento.';
  } finally {
    loading.value = false;
  }
}

function onExpirationChange(event: Event): void {
  const hours = Number((event.target as HTMLSelectElement).value);
  expiresInHours.value = hours > 0 ? hours : null;
}

function onMaxDownloadsInput(event: Event): void {
  downloadLimit.value = (event.target as HTMLInputElement).value;
}

async function loadAccesses(): Promise<void> {
  accessesLoading.value = true;
  accessesRequested.value = true;
  accessesError.value = false;
  try {
    const response = await client.get<{
      accesses: ShareAccess[];
      share?: Pick<ShareLink, 'share_id' | 'download_count' | 'access_count'> | null;
    }>(`/files/${props.entry.id}/share/accesses`, { withCredentials: true });
    accesses.value = response.accesses ?? [];
    const counts = response.share;
    if (counts) {
      shares.value = shares.value.map((share) =>
        share.share_id === counts.share_id
          ? { ...share, download_count: counts.download_count, access_count: counts.access_count }
          : share,
      );
    }
  } catch {
    accesses.value = [];
    accessesError.value = true;
  } finally {
    accessesLoading.value = false;
  }
}

function closeRevokeConfirmation(): void {
  if (!revokingId.value) revokeTarget.value = null;
}

async function revokeShare(): Promise<void> {
  const shareId = revokeTarget.value;
  if (!shareId || revokingId.value) return;
  revokingId.value = shareId;
  error.value = null;
  try {
    await client.delete(`/shares/${shareId}`, { withCredentials: true });
    const wasCurrent =
      Boolean(generatedLink.value?.includes(`/share/${shareId}#`)) || shares.value.length === 0;
    updateShares(shares.value.filter((share) => share.share_id !== shareId));
    if (wasCurrent) {
      if (shares.value.length > 0) {
        await resolveShareUrl(shares.value[0]!.share_id);
      } else {
        generatedLink.value = null;
      }
    }
    accesses.value = [];
    accessesRequested.value = false;
  } catch {
    error.value = 'Não foi possível revogar o link de compartilhamento.';
  } finally {
    revokingId.value = null;
    revokeTarget.value = null;
    await nextTick();
    if (document.activeElement === document.body) {
      dialog.value?.querySelector<HTMLElement>('.generate-btn, .close-btn')?.focus();
    }
  }
}

let copyTimer: ReturnType<typeof setTimeout> | null = null;

async function copyToClipboard(): Promise<void> {
  const input = linkInput.value;
  if (!input) return;
  if (copyTimer !== null) clearTimeout(copyTimer);
  try {
    await navigator.clipboard.writeText(input.value);
    if (!input.isConnected || linkInput.value !== input) return;
    copyFeedback.value = 'copied';
    copyTimer = setTimeout(() => {
      copyFeedback.value = null;
      copyTimer = null;
    }, 2500);
  } catch {
    if (!input.isConnected || linkInput.value !== input) return;
    input.focus();
    input.select();
    copyFeedback.value = 'manual';
  }
}

let mouseDownInsideDialog = false;

function onBackdropMouseDown(event: MouseEvent): void {
  mouseDownInsideDialog = event.target !== event.currentTarget;
}

function onBackdropClick(event: MouseEvent): void {
  if (
    !mouseDownInsideDialog &&
    (event.target as HTMLElement).classList.contains('modal-backdrop')
  ) {
    emit('close');
  }
  mouseDownInsideDialog = false;
}

function onKeydown(event: KeyboardEvent): void {
  if (!event.defaultPrevented && event.key === 'Escape') {
    event.preventDefault();
    if (revokeTarget.value) closeRevokeConfirmation();
    else emit('close');
  }
}

function refreshOnFocus(): void {
  if (!loading.value && !revokingId.value) void loadActiveShares();
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown);
  window.addEventListener('focus', refreshOnFocus);
  void loadActiveShares();
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown);
  window.removeEventListener('focus', refreshOnFocus);
});

onUnmounted(() => {
  if (copyTimer !== null) {
    clearTimeout(copyTimer);
    copyTimer = null;
  }
  sharePassword.value = '';
  generatedLink.value = null;
});
</script>

<template>
  <div class="modal-backdrop" @mousedown="onBackdropMouseDown" @click="onBackdropClick">
    <div
      ref="dialog"
      class="modal-content"
      role="dialog"
      aria-modal="true"
      aria-labelledby="share-dialog-title"
      tabindex="-1"
      @click.stop
    >
      <div class="modal-header">
        <h2 id="share-dialog-title">{{ unavailableMessage ?? 'Gerenciar Compartilhamento' }}</h2>
        <button class="close-btn" type="button" aria-label="Fechar" @click="emit('close')">
          <span class="material-symbols-outlined">close</span>
        </button>
      </div>

      <div class="modal-body">
        <div v-if="unavailableMessage" class="unavailable-state">{{ unavailableMessage }}</div>
        <template v-else>
          <p class="file-info">Arquivo: {{ entry.decryptedName || entry.encryptedName }}</p>

          <div v-if="error" class="error-msg">{{ error }}</div>

          <div v-if="loading" class="loading-state">
            <div class="spinner-small"></div>
            <span>Carregando...</span>
          </div>
          <template v-else>
            <div class="share-options">
              <div class="share-options-title">Opções do link</div>
              <label class="share-option-row">
                <span>Expiração</span>
                <select
                  :value="
                    expiresInHours === undefined && activeShare?.expires_at
                      ? ''
                      : (expiresInHours ?? 0)
                  "
                  @change="onExpirationChange"
                >
                  <option v-if="activeShare?.expires_at" value="" disabled>
                    Manter expiração atual
                  </option>
                  <option value="0">Nunca</option>
                  <option value="24">1 dia</option>
                  <option value="168">7 dias</option>
                  <option value="720">30 dias</option>
                </select>
              </label>
              <label class="share-option-row">
                <span>Senha (opcional, mínimo de 8 caracteres)</span>
                <input
                  v-model="sharePassword"
                  type="password"
                  :disabled="removePassword"
                  :placeholder="
                    activeShare?.password_protected
                      ? 'Em branco, mantém a senha atual'
                      : 'Deixe em branco para não exigir'
                  "
                />
              </label>
              <label v-if="activeShare?.password_protected" class="share-option-row">
                <span>Remover senha do link</span>
                <input v-model="removePassword" type="checkbox" />
              </label>
              <label class="share-option-row">
                <span>Limite de downloads</span>
                <input
                  type="text"
                  inputmode="numeric"
                  :value="downloadLimit ?? activeShare?.max_downloads ?? ''"
                  placeholder="Ilimitado"
                  @input="onMaxDownloadsInput"
                />
              </label>
              <button
                v-if="shares.length > 0"
                class="update-options-btn"
                type="button"
                :disabled="loading"
                @click="generateLink"
              >
                Atualizar link com estas opções
              </button>
            </div>

            <div v-if="generatedLink" class="link-display">
              <label for="share-url">Link de Acesso:</label>
              <div class="link-input-group">
                <input id="share-url" ref="linkInput" type="text" :value="generatedLink" readonly />
                <button class="action-btn-primary" type="button" @click="copyToClipboard">
                  {{ copyFeedback === 'copied' ? 'Copiado!' : 'Copiar' }}
                </button>
              </div>
              <span role="status" class="success-msg">
                {{ copyFeedback === 'copied' ? 'Link copiado para a área de transferência.' : '' }}
                {{ copyFeedback === 'manual' ? 'Selecione e copie o link manualmente.' : '' }}
              </span>
            </div>
            <div v-else-if="sharesLoaded" class="empty-state">
              <p>Não há links de compartilhamento ativos para este arquivo.</p>
              <button class="generate-btn" type="button" :disabled="loading" @click="generateLink">
                Gerar Link Público
              </button>
            </div>
            <button v-else type="button" class="generate-btn" @click="loadActiveShares">
              Tentar novamente
            </button>

            <div v-if="shares.length > 0" class="shares-section">
              <h3>Links Ativos</h3>
              <div class="shares-list">
                <div v-for="share in shares" :key="share.id" class="share-item">
                  <div class="share-info">
                    <span class="share-id-label">ID: {{ share.share_id }}</span>
                    <span class="share-date">Criado em: {{ share.created_at }}</span>
                    <span class="share-meta"
                      >Expira: {{ share.expires_at || 'Nunca' }} ·
                      {{ share.password_protected ? 'Com senha' : 'Sem senha' }}</span
                    >
                    <span class="share-meta"
                      >{{ share.download_count
                      }}{{ share.max_downloads ? '/' + share.max_downloads : '' }}
                      {{
                        (share.max_downloads ?? share.download_count) === 1
                          ? 'download'
                          : 'downloads'
                      }}
                      · {{ share.access_count }} acessos</span
                    >
                  </div>
                  <div class="share-actions">
                    <button
                      class="access-btn"
                      type="button"
                      :disabled="accessesLoading"
                      @click="loadAccesses"
                    >
                      Ver acessos
                    </button>
                    <button
                      class="revoke-btn"
                      type="button"
                      :disabled="revokingId === share.share_id"
                      @click="revokeTarget = share.share_id"
                    >
                      {{ revokingId === share.share_id ? 'Revogando...' : 'Revogar' }}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div v-if="accessesRequested" class="access-log" aria-live="polite">
              <h3>Acessos recentes</h3>
              <div v-if="accessesLoading" class="loading-state small">Carregando acessos...</div>
              <p v-else-if="accessesError">Não foi possível carregar os acessos.</p>
              <p v-else-if="accesses.length === 0">Nenhum acesso registrado.</p>
              <div v-else class="access-log-list">
                <div
                  v-for="access in accesses"
                  :key="access.created_at + access.event + (access.ip_prefix ?? '')"
                  class="access-log-row"
                >
                  <span class="access-event" :class="{ download: access.event === 'download' }">{{
                    access.event === 'download' ? 'Download' : 'Visualização'
                  }}</span>
                  <span class="access-date">{{ access.created_at }}</span>
                  <span class="access-ip">{{ access.ip_prefix || 'IP desconhecido' }}</span>
                </div>
              </div>
            </div>
          </template>
        </template>

        <div class="modal-actions">
          <button type="button" class="cancel-btn" @click="emit('close')">Fechar</button>
        </div>
      </div>
    </div>
    <div v-if="revokeTarget" class="revoke-backdrop" @click.self.stop="closeRevokeConfirmation">
      <section
        ref="revokeDialog"
        class="modal-content revoke-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="revoke-share-title"
        aria-describedby="revoke-share-description"
        tabindex="-1"
        @click.stop
      >
        <h3 id="revoke-share-title">Revogar link?</h3>
        <p id="revoke-share-description">Quem tem este endereço perderá o acesso ao arquivo.</p>
        <div class="modal-actions">
          <button
            class="cancel-btn revoke-cancel-btn"
            type="button"
            :disabled="!!revokingId"
            @click="closeRevokeConfirmation"
          >
            Cancelar
          </button>
          <button
            class="revoke-btn revoke-confirm-btn"
            type="button"
            :disabled="!!revokingId"
            @click="revokeShare"
          >
            {{ revokingId ? 'Revogando…' : 'Revogar link' }}
          </button>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.revoke-backdrop {
  position: fixed;
  z-index: 1;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 16px;
  background: #0008;
}

.revoke-dialog {
  max-width: 440px;
  padding: 20px;
}

.revoke-dialog p {
  margin-block: 12px;
}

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
  z-index: 4000;
}

.modal-backdrop.modal-backdrop {
  display: flex;
  padding: 0;
}

.modal-content {
  width: 100%;
  max-width: 500px;
  background: var(--default-context-bg);
  border: 1px solid var(--default-context-border);
  border-radius: 0;
  box-shadow: var(--default-context-shadow);
  color: var(--default-workspace-text);
  font-family: 'Segoe UI', sans-serif;
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 24px;
  border-bottom: 1px solid var(--default-context-border);
  background: var(--default-workspace-surface);
}

.modal-header h2 {
  margin: 0;
  font-size: 18px;
  color: var(--default-workspace-text);
  font-weight: 500;
}

.close-btn {
  background: transparent;
  border: none;
  color: var(--default-workspace-muted);
  cursor: pointer;
  padding: 4px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
}

.close-btn:hover {
  background: var(--default-context-hover);
  color: var(--default-workspace-text);
}

.modal-body {
  padding: 24px;
}

.file-info {
  margin: 0 0 16px;
  color: var(--default-workspace-text);
  font-weight: 500;
  font-size: 14px;
}

.loading-state {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px 0;
  color: var(--default-workspace-muted);
}

.spinner-small {
  width: 16px;
  height: 16px;
  border: 2px solid rgba(255, 255, 255, 0.18);
  border-top-color: #f3f3f3;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.error-msg {
  color: #f28b82;
  font-size: 13px;
  margin-bottom: 12px;
  padding: 8px 12px;
  background: #3a1f1f;
  border-radius: 0;
}

.success-msg {
  color: #8fe0a6;
  font-size: 12px;
  display: block;
  margin-top: 6px;
}

.link-display {
  margin-bottom: 24px;
  display: flex;
  flex-direction: column;
}

.link-display label {
  display: block;
  margin-bottom: 6px;
  font-size: 12px;
  color: var(--default-workspace-text);
}

.link-input-group {
  display: flex;
  gap: 8px;
}

.link-input-group input {
  flex: 1;
  padding: 10px 12px;
  border: 1px solid var(--default-workspace-border-strong);
  border-radius: 0;
  font-size: 14px;
  background: var(--default-surface);
  color: var(--default-workspace-text);
  outline: none;
}

.action-btn-primary {
  background: var(--default-accent, #1a73e8);
  color: #10202d;
  border: none;
  padding: 8px 16px;
  border-radius: var(--default-workspace-radius, 0);
  font-weight: 500;
  cursor: pointer;
  font-size: 14px;
}

.action-btn-primary:hover:not(:disabled) {
  background: #d0d0d0;
}

.empty-state {
  padding: 24px 0;
  text-align: center;
  border: 1px dashed var(--default-workspace-border, #dadce0);
  border-radius: var(--default-workspace-radius, 0);
  margin-bottom: 24px;
  color: var(--default-workspace-muted, #5f6368);
}

.empty-state p {
  color: var(--default-workspace-muted, #5f6368);
  font-size: 14px;
  margin: 0 0 16px;
}

.generate-btn {
  background: var(--default-accent, #1a73e8);
  color: #10202d;
  border: none;
  padding: 10px 20px;
  border-radius: var(--default-workspace-radius, 0);
  font-weight: 500;
  cursor: pointer;
  font-size: 14px;
}

.generate-btn:hover:not(:disabled) {
  background: #d0d0d0;
}

.share-options {
  margin-bottom: 18px;
  padding: 12px;
  border: 1px solid var(--default-workspace-border);
  border-radius: 0;
  background: var(--default-workspace-surface-alt);
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.share-options-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--default-workspace-text);
}

.share-option-row {
  display: grid;
  grid-template-columns: 150px minmax(0, 1fr);
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: var(--default-workspace-text);
}

.share-option-row select,
.share-option-row input {
  height: 32px;
  min-width: 0;
  padding: 0 8px;
  border: 1px solid var(--default-workspace-border-strong);
  border-radius: 0;
  background: var(--default-surface);
  color: var(--default-workspace-text);
  font: inherit;
  font-size: 12px;
  box-sizing: border-box;
}

.share-option-row input:focus,
.share-option-row select:focus {
  outline: 1px solid var(--default-accent);
  outline-offset: -1px;
}

.update-options-btn {
  align-self: flex-start;
  margin-top: 2px;
  padding: 7px 12px;
  border: 1px solid var(--default-accent);
  border-radius: 0;
  background: transparent;
  color: var(--default-accent);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.update-options-btn:hover {
  background: var(--default-hover);
}

.share-meta {
  font-size: 11px;
  color: var(--default-workspace-text);
}

.share-actions {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}

.access-btn {
  background: transparent;
  border: 1px solid var(--default-accent);
  border-radius: 0;
  padding: 5px 9px;
  color: var(--default-accent);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}

.access-btn:hover {
  background: var(--default-hover);
}

.access-log {
  margin-top: 16px;
  border-top: 1px solid var(--default-workspace-border);
  padding-top: 12px;
}

.access-log h3 {
  margin: 0 0 8px;
  font-size: 13px;
  color: var(--default-workspace-text);
}

.access-log-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-height: 180px;
  overflow-y: auto;
}

.access-log-row {
  display: grid;
  grid-template-columns: 90px minmax(0, 1fr) 130px;
  gap: 8px;
  align-items: center;
  font-size: 11px;
  color: var(--default-workspace-muted);
}

.access-event {
  color: #137333;
  font-weight: 500;
}

.access-event.download {
  color: #1a73e8;
}

.access-ip {
  text-align: right;
  font-family: Consolas, monospace;
}

.loading-state.small {
  padding: 8px 0;
  font-size: 12px;
}

.shares-section {
  border-top: 1px solid #dadce0;
  padding-top: 16px;
  margin-bottom: 24px;
}

.shares-section h3 {
  margin: 0 0 8px;
  font-size: 13px;
  color: var(--default-workspace-text);
}

.shares-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 150px;
  overflow-y: auto;
}

.share-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 12px;
  background: var(--default-workspace-surface);
  border: 1px solid var(--default-workspace-border);
  border-radius: 0;
}

.share-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  color: var(--default-workspace-text);
}

.share-id-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--default-workspace-text);
}

.share-date {
  font-size: 11px;
  color: var(--default-workspace-text);
}

.revoke-btn {
  background: transparent;
  border: 1px solid var(--default-workspace-border-strong);
  color: #ff8a80;
  padding: 6px 12px;
  border-radius: 0;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.revoke-btn:hover:not(:disabled) {
  background: #3a2323;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  border-top: 1px solid var(--default-workspace-border);
  padding-top: 16px;
  margin-top: 16px;
}

.cancel-btn {
  background: var(--default-workspace-surface-alt);
  border: 1px solid var(--default-workspace-border-strong);
  color: var(--default-workspace-text);
  padding: 8px 16px;
  border-radius: 0;
  font-weight: 500;
  cursor: pointer;
  font-size: 14px;
}

.cancel-btn:hover {
  background: var(--default-hover);
}

.unavailable-state {
  padding: 24px 0;
  text-align: center;
  color: var(--default-workspace-muted);
}

@media (max-width: 600px) {
  .modal-backdrop,
  .modal-backdrop.modal-backdrop {
    width: 100%;
    height: 100dvh;
    padding: 12px;
    box-sizing: border-box;
  }

  .modal-content {
    width: 100%;
    max-width: calc(100vw - 24px);
    max-height: calc(100dvh - 24px);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .modal-header {
    padding: 14px 16px;
    flex-shrink: 0;
  }

  .modal-body {
    padding: 16px;
    overflow-y: auto;
    flex: 1 1 auto;
    min-height: 0;
  }

  .modal-footer {
    padding: 12px 16px;
    flex-shrink: 0;
    flex-wrap: wrap;
    gap: 8px;
  }

  .modal-actions {
    flex-wrap: wrap;
    gap: 8px;
  }

  .file-info {
    overflow-wrap: anywhere;
  }

  .share-option-row {
    grid-template-columns: 1fr;
    gap: 6px;
  }

  .link-input-group {
    flex-wrap: wrap;
  }

  .link-input-group input {
    min-width: 0;
    flex: 1 1 180px;
  }

  .share-item {
    flex-wrap: wrap;
    gap: 8px;
  }

  .share-info {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .access-log-row {
    grid-template-columns: 1fr auto;
    row-gap: 2px;
  }

  .access-ip {
    grid-column: 1 / -1;
    text-align: left;
  }
}
</style>
