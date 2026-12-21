<script setup lang="ts">
import {
  openDownloadWritable,
  requireBufferedLimit,
} from '@/shared/lib/transfers/download-destination';
import { readMediaBlob } from '@/shared/lib/transfers/bounded-media-response';
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useRoute } from 'vue-router';
import { acceptTelemetryCapability } from '@/shared/lib/observability/browser-telemetry';
import { appConfig } from '@/shared/config/app-config';
import { openShareMetadata } from '@/entities/drive-entry/api/share-opening';
import { warmUpSodium } from '@/shared/crypto/sodium';
import { decryptFile, decryptName } from '@/shared/crypto/kasumi-crypto';
import {
  extractKasumiMetadata,
  IncompleteKasumiHeaderError,
  type KasumiMetadataResult,
  type KasumiRangeHeader,
} from '@/shared/crypto/kasumi-metadata';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';
import { previewKind as resolveDrivePreviewKind } from '@/entities/drive-entry/lib/preview-kind';
import { fdkBytesFromShareFragment, sharePasswordHeaders } from '@/entities/drive-entry/lib/share';
import {
  DRIVE_CONTROL_REQUEST_DEADLINE_MS,
  withDeadlineSignal,
} from '@/shared/lib/transfers/transfer-limits';
import { safeDownloadFilename, isSafeThumbnailDataUrl } from '@/shared/utils/safe-media';

const loadViewer = () => import('@/widgets/media-viewer/ui/MediaViewer.vue');
const MediaViewer = shallowRef<Awaited<ReturnType<typeof loadViewer>>['default'] | null>(null);

// Loading code needs no credentials. Do not request any file data here.
function warmUpViewer() {
  if ((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData)
    return;
  warmUpSodium();
  void loadViewer().catch(() => {});
}

interface SharedMetadata {
  encrypted_name: string;
  size_bytes: number;
  storage_provider: string;
  external_file_id?: string | null;
  google_api_key?: string | null;
  expires_at?: string | null;
  downloads_remaining?: number | null;
}

const SHARE_FDK_STORAGE_PREFIX = 'nanika.share.fdk.';
const SHARE_FDK_TTL_MS = 30 * 60 * 1000;
const SHARE_MAX_RANGE_BYTES = 4 * 1024 * 1024;
const THUMB_INITIAL_RANGE_BYTES = 128 * 1024;

const route = useRoute();
const shareId = computed(() => String(route.params.id ?? ''));
const fdk = ref<Uint8Array | null>(null);
const fdkError = ref('');
const metadata = ref<SharedMetadata | null>(null);
const filename = ref('');
const originalTitle = document.title;
watch(
  filename,
  (name) => {
    document.title = name ? `${name} · Nanika` : 'Arquivo compartilhado · Nanika';
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  document.title = originalTitle;
});

const sharedEntry = shallowRef<DriveEntry | null>(null);
const videoThumbnailUrl = ref('');
const openingStarted = ref(0);
const loading = ref(false);
const error = ref<string | null>(null);
const downloadError = ref<string | null>(null);
const passwordRequired = ref(false);
const password = ref('');
const passwordError = ref('');
const downloading = ref(false);
const downloadProgress = ref<number | null>(null);

let activeController: AbortController | null = null;
let thumbnailController: AbortController | null = null;
let cachedDecryptedBlob: Blob | null = null;
let useGoogleShareProxy = false;
let mountedShareGeneration = 0;

function abortActiveWork(): void {
  activeController?.abort();
  activeController = null;
  thumbnailController?.abort();
  thumbnailController = null;
}

function createAbortSignal(): AbortSignal {
  activeController?.abort();
  activeController = new AbortController();
  return activeController.signal;
}

function isAbortError(cause: unknown): boolean {
  return cause instanceof Error && cause.name === 'AbortError';
}

function zeroSharedEntryKey(): void {
  if (sharedEntry.value?.shareFdk) {
    sharedEntry.value.shareFdk.fill(0);
  }
  sharedEntry.value = null;
}

function resetShareState(): void {
  abortActiveWork();
  zeroSharedEntryKey();
  cachedDecryptedBlob = null;
  useGoogleShareProxy = false;
  metadata.value = null;
  filename.value = '';
  videoThumbnailUrl.value = '';
  loading.value = false;
  error.value = null;
  downloadError.value = null;
  downloading.value = false;
  downloadProgress.value = null;
  passwordRequired.value = false;
  password.value = '';
  passwordError.value = '';
  fdkError.value = '';
  if (fdk.value) {
    fdk.value.fill(0);
    fdk.value = null;
  }
}

function storageKeyFor(id: string): string {
  return `${SHARE_FDK_STORAGE_PREFIX}${id}`;
}

function stripUrlHash(): void {
  if (!window.location.hash) return;
  try {
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${window.location.search}`,
    );
  } catch {
    // Ignorar caso replaceState seja bloqueado no ambiente.
  }
}

function storeShareFragment(id: string, fragment: string): void {
  try {
    sessionStorage.setItem(storageKeyFor(id), JSON.stringify({ fragment, savedAt: Date.now() }));
  } catch {
    // sessionStorage pode estar indisponível em navegação privada estrita.
  }
}

function readStoredShareFragment(id: string): string | null {
  try {
    const raw = sessionStorage.getItem(storageKeyFor(id));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { fragment?: unknown; savedAt?: unknown };
    const now = Date.now();
    if (
      typeof parsed.fragment !== 'string' ||
      typeof parsed.savedAt !== 'number' ||
      now - parsed.savedAt > SHARE_FDK_TTL_MS ||
      parsed.savedAt > now + 5000
    ) {
      sessionStorage.removeItem(storageKeyFor(id));
      return null;
    }
    return parsed.fragment;
  } catch {
    try {
      sessionStorage.removeItem(storageKeyFor(id));
    } catch {
      // noop
    }
    return null;
  }
}

function resolveFdkForShare(id: string): Uint8Array {
  const rawHash = window.location.hash.replace(/^#/, '') || route.hash.replace(/^#/, '');
  if (rawHash) {
    const bytes = fdkBytesFromShareFragment(rawHash);
    storeShareFragment(id, rawHash);
    stripUrlHash();
    return bytes;
  }
  const stored = readStoredShareFragment(id);
  if (stored) {
    try {
      return fdkBytesFromShareFragment(stored);
    } catch {
      try {
        sessionStorage.removeItem(storageKeyFor(id));
      } catch {
        // noop
      }
    }
  }
  return fdkBytesFromShareFragment('');
}

function shareAuthHeaders(): Record<string, string> {
  return sharePasswordHeaders(password.value);
}

async function readError(response: Response): Promise<{ message: string; code?: string }> {
  const fallback = `Não foi possível acessar o arquivo (HTTP ${response.status}).`;
  try {
    const body = (await response.json()) as { error?: unknown; code?: unknown } | null;
    const message = typeof body?.error === 'string' && body.error.trim() ? body.error : fallback;
    return { message, code: typeof body?.code === 'string' ? body.code : undefined };
  } catch {
    return { message: fallback };
  }
}

class SharedDownloadUnavailable extends Error {}

async function requireDownloadResponse(response: Response): Promise<void> {
  if (response.ok) return;
  const { message } = await readError(response);
  if (response.status === 410) throw new SharedDownloadUnavailable(message);
  throw new Error(message);
}

function googleDirectShareUrl(meta: SharedMetadata | null): string | null {
  if (
    !meta ||
    meta.storage_provider !== 'google_drive' ||
    typeof meta.external_file_id !== 'string' ||
    !meta.external_file_id
  ) {
    return null;
  }
  const keyParam =
    typeof meta.google_api_key === 'string' && meta.google_api_key
      ? `&key=${encodeURIComponent(meta.google_api_key)}`
      : '';
  return `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
    meta.external_file_id,
  )}?alt=media${keyParam}`;
}

async function fetchSharedBytes(
  signal: AbortSignal,
  meta: SharedMetadata,
  range?: { start: number; end: number },
  countLocalDownload = false,
  transfer?: { token: string },
): Promise<Blob> {
  const read = (response: Response) =>
    range && transfer
      ? readMediaBlob(response, range.end - range.start + 1, { ...range, total: meta.size_bytes })
      : response.blob();
  const allowGoogleProxy = appConfig.deploymentMode === 'self-hosted';
  const directUrl = useGoogleShareProxy ? null : googleDirectShareUrl(meta);
  const rangeHeaders: Record<string, string> = range
    ? { Range: `bytes=${range.start}-${range.end}` }
    : {};
  const options = { credentials: 'omit' as const, redirect: 'error' as const, signal };
  if (directUrl) {
    try {
      const direct = await fetch(directUrl, { ...options, headers: rangeHeaders });
      if (direct.ok) return await read(direct);
      if (!allowGoogleProxy) await requireDownloadResponse(direct);
      if (![401, 403, 404].includes(direct.status))
        throw new Error((await readError(direct)).message);
      await direct.body?.cancel().catch(() => undefined);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      signal.throwIfAborted();
      if (!allowGoogleProxy)
        throw new Error('Não foi possível conectar ao Google Drive. Tente novamente.');
    }
    signal.throwIfAborted();
    useGoogleShareProxy = true;
  }

  if (meta.storage_provider === 'google_drive' && !allowGoogleProxy) {
    throw new Error('Arquivo indisponível para leitura direta no Google Drive.');
  }

  const headers = { ...shareAuthHeaders(), ...rangeHeaders };
  if (transfer?.token) headers['X-Share-Transfer'] = transfer.token;
  if (countLocalDownload) headers['X-Share-Download'] = '1';
  const response = await fetch(
    `${appConfig.apiUrl}/share/${encodeURIComponent(shareId.value)}/download`,
    {
      ...options,
      headers,
    },
  ).catch((error: unknown) => {
    signal.throwIfAborted();
    if (!(error instanceof TypeError)) throw error;
    throw new Error('Não foi possível conectar para baixar o arquivo. Tente novamente.');
  });
  await requireDownloadResponse(response);
  if (transfer && countLocalDownload)
    transfer.token = response.headers.get('X-Share-Transfer') ?? '';
  return read(response);
}

function fetchSharedRange(
  start: number,
  end: number,
  signal: AbortSignal,
  meta: SharedMetadata,
): Promise<Blob> {
  return fetchSharedBytes(signal, meta, { start, end });
}

async function loadSharedVideoHeader(
  meta: SharedMetadata,
  key: Uint8Array,
  signal: AbortSignal,
): Promise<KasumiRangeHeader> {
  const firstSize = Math.min(THUMB_INITIAL_RANGE_BYTES, meta.size_bytes);
  let blob = await fetchSharedRange(0, firstSize - 1, signal, meta);
  signal.throwIfAborted();
  const keyCopy = key.slice();
  try {
    let parsed: KasumiMetadataResult;
    try {
      parsed = await extractKasumiMetadata(blob, keyCopy, meta.size_bytes);
    } catch (error) {
      if (
        !(error instanceof IncompleteKasumiHeaderError) ||
        error.requiredBytes > meta.size_bytes ||
        blob.size !== firstSize ||
        error.requiredBytes <= firstSize
      ) {
        throw error;
      }
      const suffix = await fetchSharedRange(firstSize, error.requiredBytes - 1, signal, meta);
      signal.throwIfAborted();
      if (suffix.size !== error.requiredBytes - firstSize) throw error;
      blob = new Blob([blob, suffix]);
      parsed = await extractKasumiMetadata(blob, keyCopy, meta.size_bytes);
    }
    signal.throwIfAborted();
    return { blob, ...parsed };
  } finally {
    keyCopy.fill(0);
  }
}

async function fetchMetadata(): Promise<void> {
  if (!fdk.value) return;
  const currentId = shareId.value;
  openingStarted.value = performance.now();
  const gen = mountedShareGeneration;
  activeController?.abort();
  const opening = openShareMetadata(route.meta, currentId, shareAuthHeaders());
  activeController = opening.controller;
  loading.value = true;
  error.value = null;
  passwordError.value = '';
  try {
    const response = await opening.response;
    if (gen !== mountedShareGeneration) return;
    acceptTelemetryCapability(response);
    if (!response.ok) {
      const body = await readError(response);
      if (gen !== mountedShareGeneration) return;
      if (response.status === 401) {
        passwordRequired.value = true;
        passwordError.value = body.code === 'SHARE_PASSWORD_INVALID' ? 'Senha incorreta.' : '';
        return;
      }
      if (passwordRequired.value && response.status !== 404 && response.status !== 410) {
        passwordError.value = body.message;
      } else {
        passwordRequired.value = false;
        error.value = body.message;
      }
      return;
    }
    const meta = (await response.json()) as SharedMetadata;
    if (gen !== mountedShareGeneration) return;

    // Start both imports together for direct links and data-saving connections.
    const viewer = loadViewer().catch(() => null);
    const keyCopy = fdk.value.slice();
    let decodedName = '';
    try {
      decodedName = await decryptName(meta.encrypted_name, keyCopy);
    } catch {
      if (gen !== mountedShareGeneration) return;
      fdkError.value =
        'Não foi possível descriptografar os metadados do arquivo. Verifique se o link está completo.';
      metadata.value = null;
      filename.value = '';
      zeroSharedEntryKey();
      return;
    } finally {
      keyCopy.fill(0);
    }

    const module = await viewer;
    if (gen !== mountedShareGeneration || !fdk.value) return;
    if (!module) throw new Error('Unable to load viewer');
    MediaViewer.value = module.default;
    metadata.value = meta;
    passwordRequired.value = false;
    filename.value = decodedName;
    zeroSharedEntryKey();
    const entryKey = fdk.value.slice();
    const entry: DriveEntry = {
      id: 0,
      kind: 'file',
      encryptedName: meta.encrypted_name,
      decryptedName: decodedName,
      parentId: null,
      sizeBytes: meta.size_bytes,
      storageProvider: meta.storage_provider,
      shareUuid: currentId,
      shareFdk: entryKey,
      sharePassword: password.value,
      shareExternalFileId: meta.external_file_id ?? undefined,
      shareGoogleApiKey: meta.google_api_key ?? undefined,
    };
    if (resolveDrivePreviewKind(entry) === 'video' && meta.size_bytes > 0) {
      thumbnailController?.abort();
      thumbnailController = new AbortController();
      const headerSignal = thumbnailController.signal;
      const deadline = withDeadlineSignal(headerSignal, DRIVE_CONTROL_REQUEST_DEADLINE_MS);
      const header = loadSharedVideoHeader(meta, entryKey, deadline.signal).finally(
        deadline.cleanup,
      );
      entry.loadSharedVideoHeader = () => header;
      void header
        .then(({ metadata: previewMetadata }) => {
          if (gen !== mountedShareGeneration || headerSignal.aborted || !previewMetadata) return;
          const { thumb } = JSON.parse(previewMetadata) as { thumb?: unknown };
          if (isSafeThumbnailDataUrl(thumb)) videoThumbnailUrl.value = thumb;
        })
        .catch(() => {
          // A miniatura é opcional e o player pode tentar a leitura por conta própria.
        });
    }
    sharedEntry.value = entry;
  } catch (cause) {
    if (isAbortError(cause) || gen !== mountedShareGeneration) return;
    const message = 'Não foi possível verificar o acesso ao arquivo. Tente novamente.';
    if (passwordRequired.value) passwordError.value = message;
    else error.value = message;
  } finally {
    opening.cleanup();
    if (gen === mountedShareGeneration) {
      loading.value = false;
    }
  }
}

async function submitPassword(): Promise<void> {
  if (!password.value.trim() || loading.value) return;
  if (new TextEncoder().encode(password.value).length > 128) {
    passwordError.value = 'A senha excede o limite de 128 bytes.';
    return;
  }
  await fetchMetadata();
}

async function fetchSharedEncrypted(
  countAsDownload: boolean,
  signal: AbortSignal,
  onProgress?: (progress: { loaded: number; total: number }) => void,
): Promise<Blob> {
  const meta = metadata.value;
  if (!meta) throw new Error('Arquivo indisponível.');
  const totalSize = meta.size_bytes;
  const isGoogle = meta.storage_provider === 'google_drive';

  let encrypted: Blob;
  if (totalSize <= SHARE_MAX_RANGE_BYTES) {
    encrypted = await fetchSharedBytes(
      signal,
      meta,
      isGoogle && totalSize > 0 ? { start: 0, end: totalSize - 1 } : undefined,
      countAsDownload && !isGoogle,
    );
    onProgress?.({ loaded: encrypted.size, total: Math.max(encrypted.size, 1) });
  } else {
    const transfer = { token: '' };
    const chunks: Blob[] = [];
    for (let start = 0; start < totalSize; start += SHARE_MAX_RANGE_BYTES) {
      const end = Math.min(start + SHARE_MAX_RANGE_BYTES - 1, totalSize - 1);
      chunks.push(
        await fetchSharedBytes(
          signal,
          meta,
          { start, end },
          !isGoogle && countAsDownload && start === 0,
          transfer,
        ),
      );
      onProgress?.({ loaded: end + 1, total: totalSize });
    }
    encrypted = new Blob(chunks, { type: 'application/octet-stream' });
  }

  // Counting the final download can revoke Google's anonymous read permission.
  signal.throwIfAborted();
  if (isGoogle && countAsDownload) await countCachedDownload(signal);
  return encrypted;
}

async function decryptShared(
  countAsDownload: boolean,
  signal: AbortSignal,
  onProgress?: (progress: { loaded: number; total: number }) => void,
): Promise<Blob> {
  if (!fdk.value || !metadata.value) throw new Error('Arquivo indisponível.');
  const encrypted = await fetchSharedEncrypted(countAsDownload, signal, onProgress);
  signal.throwIfAborted();
  const keyCopy = fdk.value.slice();
  try {
    return await decryptFile(encrypted, keyCopy, metadata.value.size_bytes);
  } finally {
    keyCopy.fill(0);
  }
}

async function resolveBlobForViewer(
  _entry: DriveEntry,
  signal: AbortSignal,
  onProgress?: (progress: { loaded: number; total: number }) => void,
): Promise<Blob> {
  if (cachedDecryptedBlob) {
    onProgress?.({
      loaded: cachedDecryptedBlob.size,
      total: Math.max(cachedDecryptedBlob.size, 1),
    });
    return cachedDecryptedBlob;
  }
  const plainBlob = await decryptShared(false, signal, onProgress);
  cachedDecryptedBlob = plainBlob;
  return plainBlob;
}

async function countCachedDownload(signal: AbortSignal): Promise<void> {
  const response = await fetch(
    `${appConfig.apiUrl}/share/${encodeURIComponent(shareId.value)}/download-count`,
    {
      method: 'POST',
      headers: shareAuthHeaders(),
      credentials: 'omit',
      redirect: 'error',
      signal,
    },
  );
  await requireDownloadResponse(response);
}

function triggerBlobDownload(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeDownloadFilename(name);
    document.body.appendChild(anchor);
    try {
      anchor.click();
    } finally {
      anchor.remove();
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function downloadFile(): Promise<void> {
  if (downloading.value || error.value) return;
  const gen = mountedShareGeneration;
  const signal = createAbortSignal();
  downloading.value = true;
  downloadProgress.value = 0;
  downloadError.value = null;
  try {
    if (cachedDecryptedBlob) {
      await countCachedDownload(signal);
      if (gen !== mountedShareGeneration) return;
      downloadProgress.value = 100;
      triggerBlobDownload(cachedDecryptedBlob, filename.value);
      return;
    }
    const meta = metadata.value;
    const entry = sharedEntry.value;
    if (meta && entry && fdk.value && meta.size_bytes > 32 * 1024 * 1024) {
      const key = fdk.value.slice();
      let writable: Awaited<ReturnType<typeof openDownloadWritable>> = null;
      try {
        writable = await openDownloadWritable(
          safeDownloadFilename(filename.value),
          meta.size_bytes,
          signal,
        );
        signal.throwIfAborted();
        if (!writable) requireBufferedLimit(meta.size_bytes);
        const chunks: Blob[] = [];
        const transfer = { token: '' };
        const google = meta.storage_provider === 'google_drive';
        const { streamDecryptEntryChunks } =
          await import('@/features/file-transfer/model/file-transfer');
        signal.throwIfAborted();
        await streamDecryptEntryChunks(
          entry,
          key,
          async (chunk) => {
            if (writable) await writable.write(chunk);
            else chunks.push(new Blob([chunk]));
          },
          ({ loaded, total }) => {
            if (gen === mountedShareGeneration)
              downloadProgress.value = Math.min(99, Math.round((loaded * 100) / total));
          },
          { signal },
          (start, end, rangeSignal) =>
            fetchSharedBytes(
              rangeSignal ?? signal,
              meta,
              { start, end },
              !google && start === 0,
              transfer,
            ),
        );
        signal.throwIfAborted();
        if (google) await countCachedDownload(signal);
        if (writable) await writable.close();
        else triggerBlobDownload(new Blob(chunks), filename.value);
        return;
      } catch (error) {
        await writable?.abort?.(error).catch(() => {});
        throw error;
      } finally {
        key.fill(0);
      }
    }
    const blob = await decryptShared(true, signal, ({ loaded, total }) => {
      if (gen !== mountedShareGeneration) return;
      downloadProgress.value = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
    });
    if (gen !== mountedShareGeneration) return;
    cachedDecryptedBlob = blob;
    downloadProgress.value = 100;
    triggerBlobDownload(blob, filename.value);
  } catch (cause) {
    if (isAbortError(cause) || gen !== mountedShareGeneration) return;
    if (cause instanceof SharedDownloadUnavailable) error.value = cause.message;
    else
      downloadError.value = cause instanceof Error ? cause.message : 'Falha ao baixar o arquivo.';
  } finally {
    if (gen === mountedShareGeneration) {
      downloading.value = false;
      downloadProgress.value = null;
    }
  }
}

function initShare(): void {
  mountedShareGeneration += 1;
  resetShareState();
  try {
    fdk.value = resolveFdkForShare(shareId.value);
  } catch (cause) {
    fdkError.value = cause instanceof Error ? cause.message : 'Chave do link ausente.';
    return;
  }
  void fetchMetadata();
}

onMounted(() => {
  initShare();
});

watch(shareId, (nextId, prevId) => {
  if (nextId && nextId !== prevId) {
    initShare();
  }
});

onBeforeUnmount(() => {
  mountedShareGeneration += 1;
  resetShareState();
});
</script>

<template>
  <MediaViewer
    v-if="MediaViewer && sharedEntry && !fdkError && !passwordRequired && !loading && !error"
    :entry="sharedEntry"
    :thumbnail-url="videoThumbnailUrl"
    :thumbnail-started="openingStarted"
    :shared-mode="true"
    :downloading="downloading"
    :download-progress="downloadProgress"
    :external-error="downloadError"
    :decrypt-blob="resolveBlobForViewer"
    @download="downloadFile"
  />
  <main v-else-if="loading && !passwordRequired" class="shared-page" aria-busy="true">
    <p class="shared-opening" role="status">Carregando arquivo compartilhado…</p>
  </main>
  <main v-else class="shared-page">
    <section class="shared-card">
      <header class="shared-brand">Nanika Secure Share</header>

      <div v-if="fdkError" class="shared-state shared-error" role="alert">
        <span class="material-symbols-outlined">gpp_maybe</span>
        <h1>Erro de Segurança</h1>
        <p>{{ fdkError }}</p>
      </div>

      <form v-else-if="passwordRequired" class="shared-state" @submit.prevent="submitPassword">
        <span class="material-symbols-outlined shared-icon">lock</span>
        <h1>Link protegido</h1>
        <p>Digite a senha para acessar este arquivo.</p>
        <input
          v-model="password"
          type="password"
          autocomplete="off"
          placeholder="Senha do link"
          aria-label="Senha do link"
          autofocus
          @input.once="warmUpViewer"
        />
        <p v-if="passwordError" class="shared-error" role="alert">{{ passwordError }}</p>
        <button type="submit" :disabled="!password.trim() || loading">
          {{ loading ? 'Verificando...' : 'Acessar' }}
        </button>
      </form>

      <div v-else-if="error" class="shared-state shared-error" role="alert">
        <span class="material-symbols-outlined">error</span>
        <h1>Falha ao Carregar</h1>
        <p>{{ error }}</p>
        <button type="button" @click="fetchMetadata">Tentar Novamente</button>
      </div>
    </section>
  </main>
</template>

<style scoped>
.shared-page {
  display: grid;
  place-items: center;
  width: 100%;
  height: 100vh;
  height: 100dvh;
  overflow-y: auto;
  padding: 20px;
  box-sizing: border-box;
  background: var(--default-window-bg);
  color: var(--default-text);
  font-family: 'Segoe UI', sans-serif;
}

.shared-card {
  width: min(560px, 100%);
  align-self: safe center;
  padding: 28px;
  box-sizing: border-box;
  background: var(--default-surface);
  border: 1px solid var(--default-border);
  box-shadow: var(--default-context-shadow);
}

.shared-brand {
  margin-bottom: 24px;
  color: var(--default-muted);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-align: center;
  text-transform: uppercase;
}

.shared-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  text-align: center;
}

.shared-state h1 {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
}

.shared-state p {
  margin: 0;
  color: var(--default-muted);
  font-size: 13px;
  line-height: 1.5;
}

.shared-state input {
  width: 100%;
  padding: 10px 12px;
  box-sizing: border-box;
  border: 1px solid var(--default-border);
  border-radius: 0;
  background: var(--default-workspace-surface-alt);
  color: var(--default-text);
  font: inherit;
}

.shared-state button {
  padding: 9px 16px;
  border: 0;
  border-radius: 0;
  background: var(--default-accent);
  color: var(--default-accent-fg);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}

.shared-state button:disabled {
  opacity: 0.6;
  cursor: default;
}

.shared-icon {
  font-size: 42px;
  color: var(--default-workspace-selected-border);
}

.shared-error {
  color: var(--status-danger-fg);
}

.shared-opening {
  color: var(--default-muted);
  font-size: 13px;
  opacity: 0;
  animation: shared-opening-visible 120ms ease 450ms forwards;
}

@keyframes shared-opening-visible {
  to {
    opacity: 1;
  }
}

@media (max-width: 768px) {
  .shared-page {
    padding: 12px;
  }

  .shared-card {
    padding: 20px 16px;
  }
}
</style>
