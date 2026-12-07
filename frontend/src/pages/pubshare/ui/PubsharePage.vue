<script setup lang="ts">
import { ApiError } from '@/shared/api/api-client';
import { normalizeDriveName } from '@/entities/drive-entry/lib/drive-names';
import { computed, nextTick, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import DriveShell from '@/widgets/drive-shell/ui/DriveShell.vue';
import DriveFileList from '@/widgets/drive-explorer/ui/DriveFileList.vue';
import FolderIconPicker from '@/shared/ui/FolderIconPicker.vue';
import { useDialogFocus, type DialogOpener } from '@/shared/ui/useDialogFocus';

const FolderTreePicker = Object.assign(
  defineAsyncComponent(() => import('@/features/file-operations/ui/FolderTreePicker.vue')),
  { name: 'FolderTreePicker' },
);
const MediaViewer = Object.assign(
  defineAsyncComponent(() => import('@/widgets/media-viewer/ui/MediaViewer.vue')),
  { name: 'MediaViewer' },
);
import { createPubshareState, type PubshareState } from '@/entities/pubshare/model/pubshare-state';
import { authSession } from '@/entities/session/api/auth-session';
import { authState } from '@/entities/session/model/auth-state';
import * as pubshareApi from '@/entities/pubshare/api/pubshare-api';
import type { PubshareConfig } from '@/entities/pubshare/api/pubshare-api';
import { generateThumbnail } from '@/features/file-transfer/model/file-transfer';
import { videoTranscoder } from '@/entities/drive-entry/lib/video-transcoder';
import {
  buildFolderUploadTree,
  parseDirectorySources,
  type FolderUploadSourceFile,
} from '@/features/file-transfer/model/folder-upload-tree';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';
import { formatBytes } from '@/shared/utils/format-bytes';

type UploadStatus = 'uploading' | 'paused' | 'canceled' | 'done' | 'error';

interface SpeedSample {
  bytes: number;
  time: number;
}

interface UploadState {
  id: number;
  name: string;
  progress: number;
  status: UploadStatus;
  uploadToken: string;
  sizeBytes: number;
  loadedBytes?: number;
  speed?: string | null;
  eta?: string | null;
  history?: SpeedSample[];
  groupId?: number;
  groupLabel?: string;
  message?: string;
}

function formatSpeed(bytesPerSecond: number): string {
  if (bytesPerSecond < 1024) return `${bytesPerSecond.toFixed(0)} B/s`;
  if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

function formatEta(remainingSeconds: number): string {
  const total = Math.max(0, Math.ceil(remainingSeconds));
  if (total >= 3600) {
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    return `${hours}h ${minutes.toString().padStart(2, '0')}m restantes`;
  }
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')} restantes`;
}

function computeSpeedAndEta(
  history: SpeedSample[],
  loadedBytes: number,
  totalBytes: number,
  now = Date.now(),
): { history: SpeedSample[]; speed: string | null; eta: string | null } {
  const nextHistory = [...history, { bytes: loadedBytes, time: now }].filter(
    (sample) => now - sample.time <= 10_000,
  );
  let speed: string | null = null;
  let eta: string | null = null;
  if (nextHistory.length >= 2) {
    const first = nextHistory[0]!;
    const last = nextHistory[nextHistory.length - 1]!;
    const elapsedSeconds = (last.time - first.time) / 1000;
    const transferredBytes = last.bytes - first.bytes;
    if (elapsedSeconds > 0 && transferredBytes >= 0) {
      const bytesPerSecond = transferredBytes / elapsedSeconds;
      speed = formatSpeed(bytesPerSecond);
      if (bytesPerSecond > 0 && totalBytes > 0) {
        eta = formatEta((totalBytes - loadedBytes) / bytesPerSecond);
      }
    }
  }
  return { history: nextHistory, speed, eta };
}

class UploadCanceledError extends Error {}

interface PageDialog {
  kind: 'create-folder' | 'folder-properties' | 'rename' | 'delete';
  title: string;
  message?: string;
  value?: string;
  confirmText: string;
  danger?: boolean;
  entry?: DriveEntry;
  entries?: DriveEntry[];
}

const props = withDefaults(
  defineProps<{
    embedded?: boolean;
    externalState?: PubshareState;
  }>(),
  {
    embedded: false,
    externalState: undefined,
  },
);

const emit = defineEmits<{
  'url-change': [path: string, replace: boolean];
}>();

const router = useRouter();
const route = useRoute();
const state = props.externalState ?? createPubshareState();

const config = computed(() => state.config.value);
const isAdmin = computed(() => config.value?.is_admin === true);
const previewEntry = computed(() => state.previewFile.value);
const previewOpener = ref<DialogOpener | null>(null);
const previewPlaylist = computed(() => {
  const current = previewEntry.value;
  const selected = state.selectedEntries.value.filter((entry) => entry.kind === 'file');
  if (current && selected.length > 1 && selected.some((entry) => entry.id === current.id)) {
    const order = new Map(state.currentEntries.value.map((entry, index) => [entry.id, index]));
    return [...selected].sort(
      (left, right) =>
        (order.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(right.id) ?? Number.MAX_SAFE_INTEGER),
    );
  }
  return state.currentEntries.value.filter((entry) => entry.kind === 'file');
});
const previewThumbnail = computed(() =>
  previewEntry.value ? (state.thumbnails.value[previewEntry.value.id] ?? '') : '',
);

const PUBSHARE_UPLOAD_CONCURRENCY = 4;
const uploads = ref<UploadState[]>([]);
const uploading = ref(false);
const pausedUploadIds = ref<Set<number>>(new Set());
const canceledUploadIds = ref<Set<number>>(new Set());
const pauseWaiters = new Map<number, () => void>();
const transcodeControllers = new Map<number, AbortController>();
const uploadControllers = new Map<number, AbortController>();
let nextLocalUploadId = -1;
const activeUploads = computed(() =>
  uploads.value.filter((upload) => upload.status === 'uploading' || upload.status === 'paused'),
);
const expandedUploadGroups = ref<Set<number>>(new Set());
const uploadsMinimized = ref(false);

interface DownloadJob {
  id: number;
  name: string;
  sizeBytes: number;
  loadedBytes: number;
  progress: number;
  status: 'downloading' | 'done' | 'error';
  speed: string | null;
  eta: string | null;
  history: SpeedSample[];
  error?: string;
}

const downloads = ref<DownloadJob[]>([]);
let nextDownloadId = 1;
let activeDownloadJobId: number | null = null;
const activeDownloads = computed(() =>
  downloads.value.filter((download) => download.status === 'downloading'),
);
const activeDownloadProgress = computed<number | null>(() => {
  if (state.isDownloading?.value) return state.downloadProgress?.value ?? 0;
  const active = activeDownloads.value[0];
  return active ? active.progress : null;
});

watch(
  () => state.downloadProgress?.value,
  (progress) => {
    if (
      activeDownloadJobId === null ||
      typeof progress !== 'number' ||
      !state.isDownloading?.value
    ) {
      return;
    }
    downloads.value = downloads.value.map((item) => {
      if (item.id !== activeDownloadJobId || item.status !== 'downloading') return item;
      const loadedBytes =
        item.sizeBytes > 0
          ? Math.min(item.sizeBytes, Math.round((progress / 100) * item.sizeBytes))
          : 0;
      const metrics = computeSpeedAndEta(item.history, loadedBytes, item.sizeBytes);
      return {
        ...item,
        progress,
        loadedBytes,
        speed: metrics.speed,
        eta: metrics.eta,
        history: metrics.history,
      };
    });
  },
);

const transferPanelTitle = computed(() => {
  const activeUploadCount = activeUploads.value.length;
  const activeDownloadCount = activeDownloads.value.length;
  if (activeUploadCount > 0 && activeDownloadCount > 0) {
    return `Transferindo ${activeUploadCount + activeDownloadCount} arquivos`;
  }
  if (activeDownloadCount > 0) {
    return `Baixando ${activeDownloadCount} arquivo${activeDownloadCount > 1 ? 's' : ''}`;
  }
  if (activeUploadCount > 0) {
    return `Enviando ${activeUploadCount} arquivo${activeUploadCount > 1 ? 's' : ''}`;
  }
  if (downloads.value.length > 0 && uploads.value.length > 0) return 'Transferências';
  if (downloads.value.length > 0) return 'Downloads';
  return 'Envios';
});

function clearTransferPanel(): void {
  uploads.value = [];
  downloads.value = [];
}

function uploadGroupStatusLabel(items: UploadState[], done: number): string {
  if (items.some((upload) => upload.status === 'error')) return 'Falhou';
  if (items.length > 0 && done === items.length) return 'Concluído';
  if (items.every((upload) => upload.status === 'canceled')) return 'Cancelado';
  if (items.some((upload) => upload.status === 'uploading')) return 'Enviando';
  if (items.some((upload) => upload.status === 'paused')) return 'Pausado';
  if (items.some((upload) => upload.status === 'canceled')) return 'Cancelado';
  return 'Pendente';
}

const uploadGroups = computed(() => {
  const groups = new Map<number, { id: number; label: string; uploads: UploadState[] }>();
  for (const upload of uploads.value) {
    if (upload.groupId === undefined) continue;
    let group = groups.get(upload.groupId);
    if (!group) {
      group = {
        id: upload.groupId,
        label: upload.groupLabel ?? 'Pasta',
        uploads: [],
      };
      groups.set(upload.groupId, group);
    }
    group.uploads.push(upload);
  }
  return [...groups.values()].map((group) => {
    const total = group.uploads.length;
    const done = group.uploads.filter((upload) => upload.status === 'done').length;
    const totalBytes = group.uploads.reduce(
      (sum, upload) => sum + Math.max(0, upload.sizeBytes),
      0,
    );
    const loadedBytes = group.uploads.reduce(
      (sum, upload) => sum + Math.max(0, upload.sizeBytes) * (upload.progress / 100),
      0,
    );
    const progress =
      totalBytes > 0
        ? Math.round((loadedBytes / totalBytes) * 100)
        : Math.round(
            group.uploads.reduce((sum, upload) => sum + upload.progress, 0) / Math.max(1, total),
          );
    return {
      ...group,
      total,
      done,
      progress,
      statusLabel: uploadGroupStatusLabel(group.uploads, done),
    };
  });
});

const ungroupedUploads = computed(() =>
  uploads.value.filter((upload) => upload.groupId === undefined),
);

function toggleUploadGroup(groupId: number): void {
  const next = new Set(expandedUploadGroups.value);
  if (next.has(groupId)) next.delete(groupId);
  else next.add(groupId);
  expandedUploadGroups.value = next;
}

function isUploadActive(upload: UploadState): boolean {
  return upload.status === 'uploading' || upload.status === 'paused';
}

function uploadStatusLabel(upload: UploadState): string {
  if (upload.status === 'done') return 'Concluído';
  if (upload.status === 'error') return upload.message || 'Falhou';
  if (upload.status === 'paused') return 'Pausado';
  if (upload.status === 'canceled') return 'Cancelado';
  if (upload.message) return upload.message;
  return `${upload.progress}%`;
}

function toggleUploadPause(upload: UploadState): void {
  if (upload.status === 'uploading') {
    pausedUploadIds.value.add(upload.id);
    uploads.value = uploads.value.map((item) =>
      item.id === upload.id ? { ...item, status: 'paused', speed: null, eta: null } : item,
    );
    return;
  }
  if (upload.status === 'paused') {
    pausedUploadIds.value.delete(upload.id);
    wakePausedUpload(upload.id);
    const now = Date.now();
    uploads.value = uploads.value.map((item) =>
      item.id === upload.id
        ? { ...item, status: 'uploading', history: [{ bytes: item.loadedBytes ?? 0, time: now }] }
        : item,
    );
  }
}

async function cancelUpload(upload: UploadState): Promise<void> {
  if (!isUploadActive(upload)) return;
  canceledUploadIds.value.add(upload.id);
  pausedUploadIds.value.delete(upload.id);
  wakePausedUpload(upload.id);
  const transcodeController = transcodeControllers.get(upload.id);
  if (transcodeController) {
    transcodeControllers.delete(upload.id);
    transcodeController.abort();
  }
  const uploadController = uploadControllers.get(upload.id);
  if (uploadController) {
    uploadControllers.delete(upload.id);
    uploadController.abort();
  }
  uploads.value = uploads.value.map((item) =>
    item.id === upload.id
      ? { ...item, status: 'canceled', message: 'Cancelado', speed: null, eta: null }
      : item,
  );
  if (upload.id <= 0) return;
  try {
    await pubshareApi.cancelUpload(upload.id, upload.uploadToken);
  } catch {
    // O GC libera a reserva depois.
  }
}

function wakePausedUpload(uploadId: number): void {
  const resolve = pauseWaiters.get(uploadId);
  if (!resolve) return;
  pauseWaiters.delete(uploadId);
  resolve();
}

async function waitWhilePaused(uploadId: number): Promise<void> {
  while (pausedUploadIds.value.has(uploadId) && !canceledUploadIds.value.has(uploadId)) {
    await new Promise<void>((resolve) => pauseWaiters.set(uploadId, resolve));
    pauseWaiters.delete(uploadId);
  }
}
const fileInput = ref<HTMLInputElement | null>(null);
const folderInput = ref<HTMLInputElement | null>(null);
const shareToast = ref('');
const settingsOpen = ref(false);
const settingsDialog = ref<HTMLElement | null>(null);
const settingsOpener = ref<HTMLElement | null>(null);
useDialogFocus(settingsDialog, { getOpener: () => settingsOpener.value, onEscape: closeSettings });
const retentionInput = ref(0);
const savingSettings = ref(false);
const settingsError = ref('');
const dialog = ref<PageDialog | null>(null);
const dialogValue = ref('');
const dialogError = ref<string | null>(null);
const dialogFolderIcon = ref('');
const operationDialog = ref<HTMLElement | null>(null);
const dialogOpener = ref<HTMLElement | null>(null);
const confirmingDialog = ref(false);
const pubshareRoot = ref<HTMLElement | null>(null);
useDialogFocus(operationDialog, { getOpener: () => dialogOpener.value, onEscape: closeDialog });
const showMovePicker = ref(false);
const moveEntry = ref<DriveEntry | null>(null);
const moveExcludedIds = computed(
  () => new Set<number>(moveEntry.value ? [moveEntry.value.id] : []),
);

let routeSync = false;
let writingUrl = false;
let initialized = false;
let publicRouteGeneration = 0;
const publicRouteLoading = ref(false);
const publicRouteError = ref('');

function folderUrl(): string {
  const folder = state.entries.value.find(
    (entry) => entry.kind === 'folder' && entry.id === state.currentFolderId.value,
  );
  return folder?.shareUuid ? `/pubshare/folder/${folder.shareUuid}` : '/pubshare';
}

async function pushUrl(path: string, replace = false): Promise<void> {
  if (props.embedded) {
    emit('url-change', path, replace);
    return;
  }
  if (route.path === path) return;
  writingUrl = true;
  try {
    if (replace) await router.replace(path);
    else await router.push(path);
  } finally {
    writingUrl = false;
  }
}

async function applyPublicId(publicId: string | undefined, expectsFolder = false): Promise<void> {
  const generation = ++publicRouteGeneration;
  routeSync = true;
  publicRouteLoading.value = Boolean(publicId);
  publicRouteError.value = '';
  try {
    state.closeFile();
    if (!publicId) {
      state.applyExternalFolder(null);
      return;
    }
    const shared = await state.getEntryByPublicId(publicId);
    if (generation !== publicRouteGeneration) return;
    if (!shared || (expectsFolder && shared.kind !== 'folder')) {
      publicRouteError.value = expectsFolder
        ? 'Pasta compartilhada não encontrada.'
        : 'Item compartilhado não encontrado.';
      return;
    }
    if (shared.kind === 'folder') {
      state.applyExternalFolder(shared.id);
      return;
    }
    state.applyExternalFolder(shared.parentId);
    state.openFile(shared);
  } finally {
    if (generation === publicRouteGeneration) {
      publicRouteLoading.value = false;
      routeSync = false;
    }
  }
}

async function applyExternalPath(pathname: string): Promise<void> {
  if (pathname === '/pubshare' || pathname.startsWith('/pubshare/')) {
    const expectsFolder = pathname.startsWith('/pubshare/folder/');
    const prefix = expectsFolder ? '/pubshare/folder/' : '/pubshare/';
    const publicId = pathname.startsWith(prefix)
      ? pathname.slice(prefix.length).split('/')[0]
      : undefined;
    await applyPublicId(publicId || undefined, expectsFolder);
  }
}

async function returnToPubshare(): Promise<void> {
  await applyPublicId(undefined);
  await pushUrl('/pubshare', true);
}

async function initialize(): Promise<void> {
  const initialPath = props.embedded
    ? route.path.replace(/^\/drive(?=\/pubshare)/, '')
    : route.path;
  publicRouteLoading.value = initialPath.startsWith('/pubshare/');
  if (!props.embedded && authState.status.value === 'loading') {
    // Public routes skip session restore. Restore it for the admin settings action.
    await authSession.restoreSession();
  }
  await state.reload();
  retentionInput.value = config.value?.retention_days ?? 0;
  initialized = true;
  if (props.embedded) {
    if (initialPath.startsWith('/pubshare/')) {
      await applyExternalPath(initialPath);
    } else {
      publicRouteLoading.value = false;
      state.applyExternalFolder(null);
      emit('url-change', folderUrl(), true);
    }
  } else {
    await applyExternalPath(route.path);
  }
}

async function applyRoute(): Promise<void> {
  if (props.embedded || !initialized || writingUrl) return;
  await applyExternalPath(route.path);
}

watch(
  () => state.currentFolderId.value,
  () => {
    if (!initialized || routeSync || state.previewFile.value) return;
    void pushUrl(folderUrl());
  },
);

watch(
  () => route.fullPath,
  () => {
    void applyRoute();
  },
);

const activeTimers = new Set<ReturnType<typeof setTimeout>>();

function scheduleTimeout(callback: () => void, delayMs: number): void {
  const id = setTimeout(() => {
    activeTimers.delete(id);
    callback();
  }, delayMs);
  activeTimers.add(id);
}

onMounted(() => {
  void initialize();
});

onUnmounted(() => {
  publicRouteGeneration += 1;
  for (const controller of transcodeControllers.values()) {
    controller.abort();
  }
  transcodeControllers.clear();
  for (const controller of uploadControllers.values()) {
    controller.abort();
  }
  uploadControllers.clear();
  for (const timer of activeTimers) {
    clearTimeout(timer);
  }
  activeTimers.clear();
});

function openCreateFolder(opener?: HTMLElement): void {
  dialogOpener.value =
    opener ??
    captureDialogOpener() ??
    pubshareRoot.value
      ?.closest('.default-shell')
      ?.querySelector<HTMLElement>('[data-create-folder]') ??
    null;
  dialog.value = {
    kind: 'create-folder',
    title: 'Nova pasta',
    value: '',
    confirmText: 'Criar pasta',
  };
  dialogValue.value = '';
  dialogFolderIcon.value = '';
}

function captureDialogOpener(entry?: DriveEntry): HTMLElement | null {
  const active = document.activeElement;
  if (
    active instanceof HTMLElement &&
    active !== document.body &&
    !active.closest('.action-menu')
  ) {
    return active;
  }
  return entry
    ? (pubshareRoot.value?.querySelector<HTMLElement>(
        `[data-item-key="${entry.kind}-${entry.id}"]`,
      ) ?? null)
    : null;
}

function openRename(entry: DriveEntry): void {
  dialogOpener.value = captureDialogOpener(entry);
  dialog.value = {
    kind: 'rename',
    title: 'Renomear',
    value: entry.decryptedName ?? entry.encryptedName,
    confirmText: 'OK',
    entry,
  };
  dialogValue.value = entry.decryptedName ?? entry.encryptedName;
}

function openFolderProperties(entry: DriveEntry, opener?: HTMLElement): void {
  if (entry.kind !== 'folder') return;
  dialogOpener.value = opener ?? captureDialogOpener(entry);
  const currentName = entry.decryptedName ?? entry.encryptedName;
  dialog.value = {
    kind: 'folder-properties',
    title: 'Propriedades da pasta',
    value: currentName,
    confirmText: 'Salvar',
    entry,
  };
  dialogValue.value = currentName;
  dialogFolderIcon.value = entry.folderIcon ?? '';
}

function openDelete(entry: DriveEntry): void {
  dialogOpener.value = captureDialogOpener(entry);
  dialog.value = {
    kind: 'delete',
    title: entry.kind === 'folder' ? 'Excluir pasta?' : 'Excluir arquivo?',
    message:
      entry.kind === 'folder'
        ? `Excluir permanentemente "${entry.decryptedName ?? entry.encryptedName}" e todo o seu conteúdo?`
        : `Tem certeza de que deseja excluir "${entry.decryptedName ?? entry.encryptedName}" permanentemente?`,
    confirmText: 'Excluir',
    danger: true,
    entry,
  };
}

function openBulkDelete(entries: DriveEntry[]): void {
  if (entries.length === 0) return;
  dialogOpener.value = captureDialogOpener();
  dialog.value = {
    kind: 'delete',
    title: 'Excluir itens?',
    message:
      `Excluir permanentemente ${entries.length} itens selecionados?` +
      (entries.some((entry) => entry.kind === 'folder')
        ? ' O conteúdo das pastas também será excluído.'
        : ''),
    confirmText: 'Excluir',
    danger: true,
    entries: [...entries],
  };
}

function closeDialog(): void {
  if (confirmingDialog.value) return;
  dialog.value = null;
  dialogError.value = null;
  dialogValue.value = '';
  dialogFolderIcon.value = '';
}

function pubshareOperationMessage(error: unknown, fallback: string): string {
  const code =
    error instanceof ApiError ? (error.data as { code?: string } | null)?.code : undefined;
  if (code === 'NAME_CONFLICT') return 'Já existe um item com esse nome.';
  if (error instanceof ApiError && error.status >= 500) return fallback;
  return error instanceof Error ? error.message : fallback;
}

async function confirmDialog(): Promise<void> {
  const current = dialog.value;
  if (!current || confirmingDialog.value) return;
  const opener = dialogOpener.value ?? document.activeElement;
  dialogError.value = null;
  const selectedFolderIcon = dialogFolderIcon.value.trim();
  confirmingDialog.value = true;
  try {
    const preservesName =
      current.kind === 'folder-properties' && dialogValue.value === current.entry?.decryptedName;
    const namedEntry =
      current.kind === 'delete'
        ? ''
        : preservesName
          ? dialogValue.value
          : normalizeDriveName(dialogValue.value);
    if (new TextEncoder().encode(namedEntry).length > 255) {
      throw new Error('O nome deve ter no máximo 255 bytes no Pubshare.');
    }
    if (current.kind === 'create-folder') {
      if (namedEntry && selectedFolderIcon) {
        await state.createFolder(namedEntry, undefined, selectedFolderIcon);
      } else if (namedEntry) {
        await state.createFolder(namedEntry);
      } else {
        return;
      }
    } else if (current.kind === 'folder-properties') {
      if (current.entry && namedEntry) {
        await state.updateFolderProperties?.(current.entry, namedEntry, selectedFolderIcon || null);
      } else {
        return;
      }
    } else if (current.kind === 'rename') {
      if (current.entry && namedEntry && namedEntry !== current.entry.decryptedName) {
        await state.renameEntry(current.entry, namedEntry);
      }
    } else if (current.entries?.length) {
      await state.permanentDeleteEntries(current.entries);
    } else if (current.entry) {
      await state.permanentDeleteEntry(current.entry);
    }
  } catch (cause) {
    dialogError.value = pubshareOperationMessage(cause, 'Não foi possível concluir a operação.');
    return;
  } finally {
    confirmingDialog.value = false;
  }

  closeDialog();
  await nextTick();
  if (document.activeElement === document.body) {
    const item = current.entry;
    const originalItem =
      item &&
      pubshareRoot.value?.querySelector<HTMLElement>(`[data-item-key="${item.kind}-${item.id}"]`);
    const fallback =
      (opener instanceof HTMLElement && opener !== document.body && opener.isConnected
        ? opener
        : null) ??
      (originalItem || null) ??
      pubshareRoot.value?.querySelector<HTMLElement>('.selectable-item[tabindex="0"]') ??
      pubshareRoot.value
        ?.closest('.default-shell')
        ?.querySelector<HTMLElement>('[data-create-folder]');
    (fallback ?? pubshareRoot.value)?.focus();
  }
}

function openMove(entry: DriveEntry): void {
  moveEntry.value = entry;
  showMovePicker.value = true;
}

async function confirmMove(folderId: number | null): Promise<void> {
  const entry = moveEntry.value;
  showMovePicker.value = false;
  moveEntry.value = null;
  if (!entry) return;
  try {
    await state.moveEntries([entry], folderId);
  } catch (cause) {
    state.error.value = cause instanceof Error ? cause.message : 'Não foi possível mover o item.';
  }
}

function onPreview(entry: DriveEntry, opener?: DialogOpener): void {
  previewOpener.value = opener ?? null;
  state.openFile(entry);
  void pushUrl(`/pubshare/${entry.shareUuid ?? entry.id}`);
}

function onPreviewChange(entry: DriveEntry): void {
  state.openFile(entry);
  void pushUrl(`/pubshare/${entry.shareUuid ?? entry.id}`, true);
}

function closePreview(): void {
  state.closeFile();
  void pushUrl(folderUrl(), true);
}

async function downloadFile(entry: DriveEntry): Promise<void> {
  if (entry.kind === 'folder') return;
  const jobId = nextDownloadId++;
  const name = entry.decryptedName || entry.encryptedName || 'arquivo';
  const now = Date.now();
  downloads.value = [
    ...downloads.value,
    {
      id: jobId,
      name,
      sizeBytes: Math.max(0, entry.sizeBytes),
      loadedBytes: 0,
      progress: 0,
      status: 'downloading',
      speed: null,
      eta: null,
      history: [{ bytes: 0, time: now }],
    },
  ];
  uploadsMinimized.value = false;
  activeDownloadJobId = jobId;
  try {
    await state.downloadFile(entry);
    downloads.value = downloads.value.map((item) =>
      item.id === jobId
        ? {
            ...item,
            progress: 100,
            loadedBytes: item.sizeBytes,
            status: 'done',
            speed: null,
            eta: null,
          }
        : item,
    );
  } catch {
    downloads.value = downloads.value.map((item) =>
      item.id === jobId
        ? { ...item, status: 'error', error: 'Falha ao baixar', speed: null, eta: null }
        : item,
    );
    state.error.value = 'Não foi possível baixar.';
  } finally {
    if (activeDownloadJobId === jobId) {
      activeDownloadJobId = null;
    }
  }
}

async function downloadEntries(entries: DriveEntry[]): Promise<void> {
  for (const entry of entries) {
    if (entry.kind === 'file') await downloadFile(entry);
  }
}

async function copyLink(entry: DriveEntry): Promise<void> {
  const publicId = entry.shareUuid ?? String(entry.id);
  const path = entry.kind === 'folder' ? 'pubshare/folder' : 'pubshare';
  const link = `${window.location.origin}/${path}/${publicId}`;
  try {
    await navigator.clipboard.writeText(link);
    shareToast.value =
      entry.kind === 'folder' ? 'Link da pasta copiado.' : 'Link do arquivo copiado.';
    scheduleTimeout(() => {
      shareToast.value = '';
    }, 2500);
  } catch {
    state.error.value = 'Não foi possível copiar o link.';
  }
}

function openFilePicker(): void {
  fileInput.value?.click();
}

interface DirectoryHandleLike {
  kind: 'directory' | 'file';
  name: string;
  values?: () => AsyncIterable<DirectoryHandleLike>;
  getFile?: () => Promise<File>;
}

const EMPTY_FOLDER_UPLOAD_NOTICE =
  'Nenhum arquivo foi recebido da pasta selecionada. Pastas vazias ou links simbólicos (symlinks) costumam ser bloqueados pelo navegador — selecione a pasta real de destino.';
const MAX_DIRECTORY_WALK_DEPTH = 128;

async function collectDirectory(
  directory: DirectoryHandleLike,
  prefix: string,
  files: FolderUploadSourceFile[],
  depth = 0,
): Promise<void> {
  if (!directory.values || depth >= MAX_DIRECTORY_WALK_DEPTH) return;
  for await (const entry of directory.values()) {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    try {
      if (entry.kind === 'directory') {
        await collectDirectory(entry, relativePath, files, depth + 1);
      } else if (entry.getFile) {
        files.push({ file: await entry.getFile(), relativePath });
      }
    } catch {
      // Ignora symlinks quebrados ou entradas ilegíveis sem abortar o restante da pasta.
    }
  }
}

async function openFolderPicker(): Promise<void> {
  const picker = (
    window as unknown as {
      showDirectoryPicker?: (options?: { mode?: 'read' }) => Promise<DirectoryHandleLike>;
    }
  ).showDirectoryPicker;
  if (typeof picker === 'function') {
    try {
      const root = await picker({ mode: 'read' });
      const sources: FolderUploadSourceFile[] = [];
      await collectDirectory(root, '', sources);
      if (sources.length === 0) {
        state.error.value = EMPTY_FOLDER_UPLOAD_NOTICE;
        return;
      }
      await uploadFolderSources(sources);
      return;
    } catch (error) {
      if ((error as DOMException)?.name === 'AbortError') return;
    }
  }
  folderInput.value?.click();
}

interface FileSystemEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (file: File) => void, error?: (error: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: FileSystemEntryLike[]) => void,
      error?: (error: unknown) => void,
    ) => void;
  };
}

function readEntryFile(entry: FileSystemEntryLike): Promise<File> {
  return new Promise((resolve, reject) => {
    entry.file?.(resolve, reject);
  });
}

function readDirectoryEntries(entry: FileSystemEntryLike): Promise<FileSystemEntryLike[]> {
  return new Promise((resolve, reject) => {
    const reader = entry.createReader?.();
    if (!reader) {
      resolve([]);
      return;
    }
    const all: FileSystemEntryLike[] = [];
    const readBatch = () => {
      reader.readEntries((entries) => {
        if (entries.length === 0) {
          resolve(all);
          return;
        }
        all.push(...entries);
        readBatch();
      }, reject);
    };
    readBatch();
  });
}

async function walkEntry(
  entry: FileSystemEntryLike,
  prefix: string,
  files: File[],
  folderSources: FolderUploadSourceFile[],
  depth = 0,
): Promise<void> {
  if (depth >= MAX_DIRECTORY_WALK_DEPTH) return;
  if (entry.isFile) {
    try {
      const file = await readEntryFile(entry);
      if (prefix) folderSources.push({ file, relativePath: `${prefix}/${entry.name}` });
      else files.push(file);
    } catch {
      // Ignora symlinks internos quebrados ou arquivos ilegíveis.
    }
    return;
  }
  if (!entry.isDirectory) return;
  const path = prefix ? `${prefix}/${entry.name}` : entry.name;
  let children: FileSystemEntryLike[];
  try {
    children = await readDirectoryEntries(entry);
  } catch {
    return;
  }
  for (const child of children) {
    await walkEntry(child, path, files, folderSources, depth + 1);
  }
}

async function onDrop(event: DragEvent): Promise<void> {
  if (publicRouteLoading.value || publicRouteError.value) return;
  const transfer = event.dataTransfer;
  if (!transfer) return;
  // Internal card drags carry text/plain but no Files; never upload a card
  // thumbnail as if it were an external file.
  if (!Array.from(transfer.types).includes('Files')) return;
  const files: File[] = [];
  const folderSources: FolderUploadSourceFile[] = [];
  const entries = Array.from(transfer.items)
    .map((item) => item.webkitGetAsEntry?.() as unknown as FileSystemEntryLike | null)
    .filter((entry): entry is FileSystemEntryLike => Boolean(entry));
  if (entries.length > 0) {
    for (const entry of entries) {
      await walkEntry(entry, '', files, folderSources);
    }
  } else {
    files.push(...Array.from(transfer.files));
  }
  if (files.length > 0) await uploadFiles(files);
  if (folderSources.length > 0) await uploadFolderSources(folderSources);
}

async function onFilesSelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = '';
  await uploadFiles(files);
}

async function onFolderSelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = '';
  if (files.length === 0) {
    state.error.value = EMPTY_FOLDER_UPLOAD_NOTICE;
    return;
  }
  const sources = files.map((file) => ({
    file,
    relativePath: (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? '',
  }));
  await uploadFolderSources(sources);
}

async function uploadFiles(files: File[]): Promise<void> {
  if (files.length === 0) return;
  uploading.value = true;
  try {
    for (const file of files) await uploadFile(file);
  } finally {
    uploading.value = false;
    await state.reload();
    scheduleTimeout(() => {
      uploads.value = uploads.value.filter(
        (upload) =>
          upload.status === 'uploading' || upload.status === 'paused' || upload.status === 'error',
      );
    }, 4000);
  }
}

async function uploadFolderSources(sources: FolderUploadSourceFile[]): Promise<void> {
  if (sources.length === 0) return;
  let tree;
  try {
    tree = buildFolderUploadTree(parseDirectorySources(sources));
  } catch (cause) {
    state.error.value = cause instanceof Error ? cause.message : 'A seleção de pasta é inválida.';
    return;
  }
  uploading.value = true;
  const rootParentId = state.currentFolderId.value;
  const rootName = (sources[0]?.relativePath ?? '').split('/').filter(Boolean)[0] ?? 'Pasta';
  const group = {
    id: Date.now() + Math.floor(Math.random() * 1000),
    label: `Pasta ${rootName}`,
  };
  try {
    const folderIds = new Map<string, number>();
    for (const node of tree.nodes) {
      const parentId = node.parentClientRef
        ? (folderIds.get(node.parentClientRef) ?? rootParentId)
        : rootParentId;
      const folder = await pubshareApi.createFolder(node.name, parentId);
      folderIds.set(node.clientRef, folder.id);
    }
    for (const entry of tree.files) {
      const parentId = entry.folderClientRef
        ? (folderIds.get(entry.folderClientRef) ?? rootParentId)
        : rootParentId;
      await uploadFile(entry.file, parentId, group);
    }
  } catch {
    state.error.value = 'Não foi possível importar a pasta.';
  } finally {
    uploading.value = false;
    await state.reload();
    scheduleTimeout(() => {
      uploads.value = uploads.value.filter(
        (upload) =>
          upload.status === 'uploading' || upload.status === 'paused' || upload.status === 'error',
      );
    }, 4000);
  }
}

function pushUploadError(
  name: string,
  message: string,
  group?: { id: number; label: string },
): void {
  uploads.value = [
    ...uploads.value,
    {
      id: -Date.now() - Math.floor(Math.random() * 1000),
      name,
      progress: 0,
      status: 'error',
      uploadToken: '',
      sizeBytes: 0,
      groupId: group?.id,
      groupLabel: group?.label,
      message,
    },
  ];
}

async function uploadFile(
  file: File,
  parentId: number | null = state.currentFolderId.value,
  group?: { id: number; label: string },
) {
  const currentConfig = config.value;
  if (currentConfig && file.size > currentConfig.max_file_bytes) {
    pushUploadError(
      file.name,
      `Maior que o limite de ${formatBytes(currentConfig.max_file_bytes)}.`,
      group,
    );
    return;
  }
  if (currentConfig && file.size > currentConfig.available_bytes) {
    pushUploadError(file.name, 'O Pubshare está sem espaço disponível.', group);
    return;
  }

  let uploadFileData = file;
  let tempUploadId: number | null = null;
  if (videoTranscoder.isVideo(file) && !videoTranscoder.isStreamingFormatSupported(file)) {
    const localId = nextLocalUploadId--;
    tempUploadId = localId;
    const controller = new AbortController();
    transcodeControllers.set(localId, controller);
    uploads.value = [
      ...uploads.value,
      {
        id: localId,
        name: file.name,
        progress: 0,
        status: 'uploading',
        uploadToken: '',
        sizeBytes: file.size,
        groupId: group?.id,
        groupLabel: group?.label,
        message: 'Convertendo vídeo incompatível...',
      },
    ];
    try {
      const proxy = await videoTranscoder.transcodeToProxy(
        file,
        'pure',
        (ratio, message) => {
          uploads.value = uploads.value.map((item) =>
            item.id === localId ? { ...item, progress: Math.round(ratio * 100), message } : item,
          );
        },
        controller.signal,
      );
      if (canceledUploadIds.value.has(localId)) {
        uploads.value = uploads.value.map((item) =>
          item.id === localId ? { ...item, status: 'canceled', message: 'Cancelado' } : item,
        );
        return;
      }
      const baseName = file.name.replace(/\.[^.]+$/, '') || 'video';
      uploadFileData = new File([proxy], `${baseName}.mp4`, { type: proxy.type });
      if (currentConfig && uploadFileData.size > currentConfig.max_file_bytes) {
        uploads.value = uploads.value.map((item) =>
          item.id === localId
            ? {
                ...item,
                status: 'error',
                message: `Maior que o limite de ${formatBytes(currentConfig.max_file_bytes)}.`,
              }
            : item,
        );
        return;
      }
      if (currentConfig && uploadFileData.size > currentConfig.available_bytes) {
        uploads.value = uploads.value.map((item) =>
          item.id === localId
            ? { ...item, status: 'error', message: 'O Pubshare está sem espaço disponível.' }
            : item,
        );
        return;
      }
    } catch {
      if (controller.signal.aborted || canceledUploadIds.value.has(localId)) {
        uploads.value = uploads.value.map((item) =>
          item.id === localId ? { ...item, status: 'canceled', message: 'Cancelado' } : item,
        );
        return;
      }
      uploadFileData = file;
    } finally {
      transcodeControllers.delete(localId);
    }
  }

  let init;
  try {
    init = await pubshareApi.initUpload(
      uploadFileData.name,
      uploadFileData.type || 'application/octet-stream',
      uploadFileData.size,
      parentId,
    );
  } catch (error) {
    const fallback = 'Falha ao iniciar o upload.';
    const message =
      error instanceof ApiError ? pubshareOperationMessage(error, fallback) : fallback;
    if (tempUploadId !== null) {
      uploads.value = uploads.value.map((item) =>
        item.id === tempUploadId ? { ...item, status: 'error', message } : item,
      );
    } else {
      pushUploadError(file.name, message, group);
    }
    return;
  }

  const uploadStartedAt = Date.now();
  const upload: UploadState = {
    id: init.id,
    name: uploadFileData.name,
    progress: 0,
    status: 'uploading',
    uploadToken: init.upload_token,
    sizeBytes: uploadFileData.size,
    loadedBytes: 0,
    speed: null,
    eta: null,
    history: [{ bytes: 0, time: uploadStartedAt }],
    groupId: group?.id,
    groupLabel: group?.label,
  };
  if (tempUploadId !== null) {
    uploads.value = uploads.value.map((item) => (item.id === tempUploadId ? upload : item));
  } else {
    uploads.value = [...uploads.value, upload];
  }
  const thumbnailPromise = generateThumbnail(uploadFileData).catch(() => null);

  const uploadController = new AbortController();
  uploadControllers.set(init.id, uploadController);

  try {
    const chunkSize = Number(init.chunk_size) || 4 * 1024 * 1024;
    const totalChunks = Math.ceil(uploadFileData.size / chunkSize);
    if (totalChunks > 0) {
      let nextIndex = 0;
      let completedBytes = 0;
      let workerError: unknown = null;
      const workerCount = Math.min(PUBSHARE_UPLOAD_CONCURRENCY, totalChunks);

      const uploadWorker = async (): Promise<void> => {
        while (workerError === null) {
          await waitWhilePaused(init.id);
          if (canceledUploadIds.value.has(init.id) || uploadController.signal.aborted) {
            throw new UploadCanceledError();
          }
          const index = nextIndex++;
          if (index >= totalChunks) return;
          const start = index * chunkSize;
          const end = Math.min(start + chunkSize, uploadFileData.size);
          const chunkBytes = end - start;
          try {
            await pubshareApi.uploadChunk(
              init.id,
              index,
              uploadFileData.slice(start, end),
              init.upload_token,
              uploadController.signal,
            );
          } catch (error) {
            if (workerError === null) {
              workerError = error;
              uploadController.abort();
            }
            return;
          }
          if (canceledUploadIds.value.has(init.id)) {
            throw new UploadCanceledError();
          }
          completedBytes = Math.min(uploadFileData.size, completedBytes + chunkBytes);
          const progress =
            uploadFileData.size > 0
              ? Math.min(100, Math.round((completedBytes / uploadFileData.size) * 100))
              : 100;
          uploads.value = uploads.value.map((item) => {
            if (item.id !== init!.id) return item;
            const metrics = computeSpeedAndEta(
              item.history ?? [],
              completedBytes,
              uploadFileData.size,
            );
            return {
              ...item,
              progress,
              loadedBytes: completedBytes,
              speed: metrics.speed,
              eta: metrics.eta,
              history: metrics.history,
            };
          });
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => uploadWorker()));
      if (workerError !== null) throw workerError;
    }

    await waitWhilePaused(init.id);
    if (canceledUploadIds.value.has(init.id)) throw new UploadCanceledError();

    const thumbnail = await thumbnailPromise;
    if (thumbnail) {
      const payload = dataUrlToBlob(thumbnail);
      if (payload) {
        try {
          await pubshareApi.uploadThumbnail(
            init.id,
            payload.blob,
            payload.mimeType,
            init.upload_token,
          );
        } catch {
          // Miniatura é opcional.
        }
      }
    }

    await pubshareApi.completeUpload(init.id, init.upload_token);
    if (thumbnail) state.setThumbnail(init.id, thumbnail);
    uploads.value = uploads.value.map((item) =>
      item.id === init!.id
        ? {
            ...item,
            progress: 100,
            loadedBytes: item.sizeBytes,
            status: 'done',
            speed: null,
            eta: null,
          }
        : item,
    );
  } catch (error) {
    if (error instanceof UploadCanceledError || canceledUploadIds.value.has(init.id)) {
      uploads.value = uploads.value.map((item) =>
        item.id === init!.id
          ? { ...item, status: 'canceled', message: 'Cancelado', speed: null, eta: null }
          : item,
      );
    } else {
      uploads.value = uploads.value.map((item) =>
        item.id === init!.id
          ? { ...item, status: 'error', message: 'Falha no upload', speed: null, eta: null }
          : item,
      );
      try {
        await pubshareApi.cancelUpload(init.id, init.upload_token);
      } catch {
        // O GC libera a reserva depois.
      }
    }
  } finally {
    uploadControllers.delete(init.id);
    pauseWaiters.delete(init.id);
    pausedUploadIds.value.delete(init.id);
    canceledUploadIds.value.delete(init.id);
  }
}

function dataUrlToBlob(dataUrl: string): { blob: Blob; mimeType: string } | null {
  const match = /^data:([^;,]+);base64,(.*)$/.exec(dataUrl);
  if (!match) return null;
  try {
    const binary = atob(match[2]!);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return { blob: new Blob([bytes], { type: match[1] }), mimeType: match[1]! };
  } catch {
    return null;
  }
}

function openSettings(opener?: HTMLElement): void {
  settingsOpener.value = opener ?? null;
  retentionInput.value = config.value?.retention_days ?? 0;
  settingsError.value = '';
  settingsOpen.value = true;
}

function closeSettings(): void {
  settingsOpen.value = false;
}

function onSettingsBackdrop(event: MouseEvent): void {
  if ((event.target as HTMLElement).classList.contains('pubshare-backdrop')) {
    closeSettings();
  }
}

async function saveRetention(): Promise<void> {
  const days = Math.floor(Number(retentionInput.value));
  if (!Number.isFinite(days) || days < 0 || days > 3650) {
    settingsError.value = 'Use um número entre 0 e 3650.';
    return;
  }
  savingSettings.value = true;
  settingsError.value = '';
  try {
    const result = await pubshareApi.updateRetention(days);
    const current = config.value;
    if (current) {
      state.config.value = { ...current, retention_days: result.retention_days } as PubshareConfig;
    }
    settingsOpen.value = false;
  } catch {
    settingsError.value = 'Não foi possível salvar a retenção.';
  } finally {
    savingSettings.value = false;
  }
}

defineExpose({
  openCreateFolder,
  openSettings,
  openFilePicker,
  openFolderPicker,
  isAdmin,
  applyExternalPath,
  reload: () => state.reload(),
});
</script>

<template>
  <div
    ref="pubshareRoot"
    class="pubshare-page"
    :class="{ embedded }"
    tabindex="-1"
    @dragover.prevent
    @drop.prevent="onDrop"
  >
    <div v-if="publicRouteLoading || publicRouteError" class="pubshare-route-status">
      <p v-if="publicRouteLoading" role="status">Carregando item compartilhado…</p>
      <template v-else>
        <p role="alert">{{ publicRouteError }}</p>
        <button type="button" class="action-btn" @click="returnToPubshare">
          Voltar ao Pubshare
        </button>
      </template>
    </div>
    <div v-else-if="state.catalogError.value" class="pubshare-route-status">
      <p role="alert">{{ state.catalogError.value }}</p>
      <button type="button" class="action-btn" @click="state.reload()">Tentar novamente</button>
    </div>
    <DriveFileList
      v-else-if="embedded"
      :state="state"
      :locked="false"
      public-mode
      :thumbnail-source="state.thumbnails.value"
      @preview="onPreview"
      @download="downloadFile"
      @bulk-download="downloadEntries"
      @share="copyLink"
      @rename="openRename"
      @properties="openFolderProperties"
      @trash="openDelete"
      @bulk-permanent-delete="openBulkDelete"
      @move="openMove"
      @create-folder="openCreateFolder"
      @upload-files="openFilePicker"
      @upload-folder="openFolderPicker"
    />
    <DriveShell
      v-else
      :state="state"
      :locked="false"
      public-mode
      :settings-available="isAdmin"
      @create-folder="openCreateFolder"
      @settings="openSettings"
      @upload-files="openFilePicker"
      @upload-folder="openFolderPicker"
    >
      <div class="drive-workspace">
        <DriveFileList
          :state="state"
          :locked="false"
          public-mode
          :thumbnail-source="state.thumbnails.value"
          @preview="onPreview"
          @download="downloadFile"
          @bulk-download="downloadEntries"
          @share="copyLink"
          @rename="openRename"
          @properties="openFolderProperties"
          @trash="openDelete"
          @bulk-permanent-delete="openBulkDelete"
          @move="openMove"
          @create-folder="openCreateFolder"
          @upload-files="openFilePicker"
          @upload-folder="openFolderPicker"
        />
      </div>
    </DriveShell>

    <input
      ref="fileInput"
      data-testid="pubshare-file-input"
      class="hidden-input"
      type="file"
      multiple
      @change="onFilesSelected"
    />
    <input
      ref="folderInput"
      data-testid="pubshare-folder-input"
      class="hidden-input"
      type="file"
      multiple
      webkitdirectory
      directory
      @change="onFolderSelected"
    />

    <div v-if="uploads.length > 0 || downloads.length > 0" class="upload-panel" role="status">
      <div class="upload-panel-title">
        <span>{{ transferPanelTitle }}</span>
        <div class="upload-panel-header-actions">
          <button
            class="icon-btn small upload-panel-minimize"
            type="button"
            :aria-label="uploadsMinimized ? 'Expandir transferências' : 'Minimizar transferências'"
            :title="uploadsMinimized ? 'Expandir transferências' : 'Minimizar transferências'"
            @click="uploadsMinimized = !uploadsMinimized"
          >
            <span class="material-symbols-outlined">{{
              uploadsMinimized ? 'expand_less' : 'expand_more'
            }}</span>
          </button>
          <button
            v-if="!uploading && activeDownloads.length === 0"
            class="icon-btn small"
            type="button"
            :aria-label="downloads.length > 0 ? 'Limpar transferências' : 'Limpar envios'"
            @click="clearTransferPanel"
          >
            <span class="material-symbols-outlined">close</span>
          </button>
        </div>
      </div>

      <div v-show="!uploadsMinimized" class="upload-panel-body">
        <div v-for="download in downloads" :key="`download-${download.id}`" class="upload-row">
          <div class="upload-copy">
            <span :title="download.name">{{ download.name }}</span>
            <span class="upload-side">
              <span
                v-if="download.status === 'downloading'"
                class="download-inline-spinner"
                aria-hidden="true"
              ></span>
              <span :class="{ 'upload-error': download.status === 'error' }">
                {{
                  download.status === 'done'
                    ? 'Concluído'
                    : download.status === 'error'
                      ? download.error || 'Falhou'
                      : `Baixando ${download.progress}%`
                }}
              </span>
            </span>
          </div>
          <div
            v-if="download.status === 'downloading' && (download.speed || download.eta)"
            class="transfer-meta"
          >
            <span v-if="download.speed" class="transfer-meta-item">{{ download.speed }}</span>
            <span v-if="download.eta" class="transfer-meta-item">{{ download.eta }}</span>
          </div>
          <div class="upload-track">
            <div
              class="upload-fill"
              :class="{
                done: download.status === 'done',
                error: download.status === 'error',
              }"
              :style="{ width: `${download.progress}%` }"
            ></div>
          </div>
        </div>
        <div v-for="group in uploadGroups" :key="`group-${group.id}`" class="upload-group">
          <button class="upload-group-header" type="button" @click="toggleUploadGroup(group.id)">
            <span class="material-symbols-outlined upload-group-chevron">{{
              expandedUploadGroups.has(group.id) ? 'expand_more' : 'chevron_right'
            }}</span>
            <span class="upload-group-name" :title="group.label">{{ group.label }}</span>
            <span class="upload-group-count">{{ group.done }}/{{ group.total }}</span>
            <span class="upload-group-status">{{ group.statusLabel }} · {{ group.progress }}%</span>
          </button>
          <div class="upload-track upload-group-track">
            <div
              class="upload-fill"
              :class="{
                done: group.done === group.total,
                error: group.uploads.some((item) => item.status === 'error'),
                paused:
                  group.uploads.some((item) => item.status === 'paused') &&
                  !group.uploads.some((item) => item.status === 'uploading'),
                canceled: group.uploads.every((item) => item.status === 'canceled'),
              }"
              :style="{ width: `${group.progress}%` }"
            ></div>
          </div>
          <div v-if="expandedUploadGroups.has(group.id)" class="upload-group-items">
            <div
              v-for="upload in group.uploads"
              :key="upload.id"
              class="upload-row upload-row-nested"
            >
              <div class="upload-copy">
                <span :title="upload.name">{{ upload.name }}</span>
                <span class="upload-side">
                  <span :class="{ 'upload-error': upload.status === 'error' }">
                    {{ uploadStatusLabel(upload) }}
                  </span>
                  <span v-if="isUploadActive(upload)" class="upload-actions">
                    <button
                      class="icon-btn small upload-action"
                      type="button"
                      :aria-label="upload.status === 'paused' ? 'Retomar upload' : 'Pausar upload'"
                      :title="upload.status === 'paused' ? 'Retomar upload' : 'Pausar upload'"
                      @click="toggleUploadPause(upload)"
                    >
                      <span class="material-symbols-outlined">{{
                        upload.status === 'paused' ? 'play_arrow' : 'pause'
                      }}</span>
                    </button>
                    <button
                      class="icon-btn small upload-action"
                      type="button"
                      aria-label="Cancelar upload"
                      title="Cancelar upload"
                      @click="cancelUpload(upload)"
                    >
                      <span class="material-symbols-outlined">close</span>
                    </button>
                  </span>
                </span>
              </div>
              <div
                v-if="upload.status === 'uploading' && (upload.speed || upload.eta)"
                class="transfer-meta"
              >
                <span v-if="upload.speed" class="transfer-meta-item">{{ upload.speed }}</span>
                <span v-if="upload.eta" class="transfer-meta-item">{{ upload.eta }}</span>
              </div>
              <div class="upload-track">
                <div
                  class="upload-fill"
                  :class="{
                    done: upload.status === 'done',
                    error: upload.status === 'error',
                    paused: upload.status === 'paused',
                    canceled: upload.status === 'canceled',
                  }"
                  :style="{ width: `${upload.progress}%` }"
                ></div>
              </div>
            </div>
          </div>
        </div>

        <div v-for="upload in ungroupedUploads" :key="upload.id" class="upload-row">
          <div class="upload-copy">
            <span :title="upload.name">{{ upload.name }}</span>
            <span class="upload-side">
              <span :class="{ 'upload-error': upload.status === 'error' }">
                {{ uploadStatusLabel(upload) }}
              </span>
              <span v-if="isUploadActive(upload)" class="upload-actions">
                <button
                  class="icon-btn small upload-action"
                  type="button"
                  :aria-label="upload.status === 'paused' ? 'Retomar upload' : 'Pausar upload'"
                  :title="upload.status === 'paused' ? 'Retomar upload' : 'Pausar upload'"
                  @click="toggleUploadPause(upload)"
                >
                  <span class="material-symbols-outlined">{{
                    upload.status === 'paused' ? 'play_arrow' : 'pause'
                  }}</span>
                </button>
                <button
                  class="icon-btn small upload-action"
                  type="button"
                  aria-label="Cancelar upload"
                  title="Cancelar upload"
                  @click="cancelUpload(upload)"
                >
                  <span class="material-symbols-outlined">close</span>
                </button>
              </span>
            </span>
          </div>
          <div
            v-if="upload.status === 'uploading' && (upload.speed || upload.eta)"
            class="transfer-meta"
          >
            <span v-if="upload.speed" class="transfer-meta-item">{{ upload.speed }}</span>
            <span v-if="upload.eta" class="transfer-meta-item">{{ upload.eta }}</span>
          </div>
          <div class="upload-track">
            <div
              class="upload-fill"
              :class="{
                done: upload.status === 'done',
                error: upload.status === 'error',
                paused: upload.status === 'paused',
                canceled: upload.status === 'canceled',
              }"
              :style="{ width: `${upload.progress}%` }"
            ></div>
          </div>
        </div>
      </div>
    </div>

    <MediaViewer
      v-if="previewEntry"
      :entry="previewEntry"
      :opener="previewOpener"
      :playlist="previewPlaylist"
      :thumbnail-url="previewThumbnail"
      :downloading="Boolean(state.isDownloading?.value) || activeDownloads.length > 0"
      :download-progress="activeDownloadProgress"
      @close="closePreview"
      @change="onPreviewChange"
      @download="downloadFile"
    />

    <div v-if="shareToast" class="share-toast" role="status">{{ shareToast }}</div>

    <FolderTreePicker
      v-if="showMovePicker"
      :folders="state.entries.value"
      root-label="Pubshare"
      :excluded-ids="moveExcludedIds"
      @confirmed="confirmMove"
      @cancelled="showMovePicker = false"
    />

    <div v-if="dialog" class="modal-backdrop pubshare-backdrop" @click.self="closeDialog">
      <form
        ref="operationDialog"
        class="settings-modal"
        :class="{ 'danger-card': dialog.danger }"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pubshare-operation-title"
        tabindex="-1"
        @submit.prevent="confirmDialog"
        @click.stop
      >
        <div class="settings-header">
          <h2 id="pubshare-operation-title">{{ dialog.title }}</h2>
          <button
            class="icon-btn"
            type="button"
            aria-label="Fechar"
            :disabled="confirmingDialog"
            @click="closeDialog"
          >
            <span class="material-symbols-outlined">close</span>
          </button>
        </div>
        <div class="settings-body">
          <p v-if="dialog.message" class="dialog-message">{{ dialog.message }}</p>
          <p v-if="dialogError" class="settings-error" role="alert">{{ dialogError }}</p>
          <input
            v-if="dialog.kind !== 'delete'"
            v-model="dialogValue"
            class="dialog-input"
            type="text"
            :disabled="confirmingDialog"
            :placeholder="dialog.kind === 'rename' ? 'Nome do item' : 'Nome da pasta'"
            data-initial-focus
            @input="dialogError = null"
          />
          <FolderIconPicker
            v-if="dialog.kind === 'create-folder' || dialog.kind === 'folder-properties'"
            v-model="dialogFolderIcon"
            :disabled="confirmingDialog"
          />
        </div>
        <div class="settings-actions">
          <button
            class="action-btn"
            type="button"
            :data-initial-focus="dialog.kind === 'delete' ? '' : undefined"
            :disabled="confirmingDialog"
            @click="closeDialog"
          >
            Cancelar
          </button>
          <button
            class="action-btn"
            :class="dialog.danger ? 'danger' : 'primary'"
            type="submit"
            :disabled="confirmingDialog || (dialog.kind !== 'delete' && !dialogValue.trim())"
          >
            {{ dialog.confirmText }}
          </button>
        </div>
      </form>
    </div>

    <div v-if="settingsOpen" class="modal-backdrop pubshare-backdrop" @click="onSettingsBackdrop">
      <div
        ref="settingsDialog"
        class="settings-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Configurações do Pubshare"
        tabindex="-1"
      >
        <div class="settings-header">
          <h2>Configurações do Pubshare</h2>
          <button class="icon-btn" type="button" aria-label="Fechar" @click="closeSettings">
            <span class="material-symbols-outlined">close</span>
          </button>
        </div>
        <div class="settings-body">
          <label class="settings-field">
            <span>Excluir arquivos automaticamente após</span>
            <div class="settings-inline">
              <input
                v-model.number="retentionInput"
                type="number"
                min="0"
                max="3650"
                step="1"
                aria-label="Dias de retenção"
              />
              <span>dias</span>
            </div>
          </label>
          <p class="settings-hint">
            Use <strong>0</strong> para nunca apagar automaticamente. A limpeza roda no máximo a
            cada cinco minutos. Pastas vazias não são removidas automaticamente.
          </p>
          <p v-if="settingsError" class="settings-error">{{ settingsError }}</p>
        </div>
        <div class="settings-actions">
          <button class="action-btn" type="button" @click="closeSettings">Cancelar</button>
          <button
            class="action-btn primary"
            type="button"
            :disabled="savingSettings"
            @click="saveRetention"
          >
            {{ savingSettings ? 'Salvando...' : 'Salvar' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pubshare-route-status {
  display: grid;
  justify-items: start;
  gap: 12px;
  padding: 24px;
}

.pubshare-page {
  display: block;
  height: 100dvh;
  overflow: hidden;
}

.drive-workspace {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  overflow: hidden;
}

.hidden-input {
  display: none;
}

.share-toast {
  position: fixed;
  left: 50%;
  bottom: 24px;
  transform: translateX(-50%);
  z-index: 60;
  padding: 9px 14px;
  border-radius: 0;
  background: var(--default-workspace-text, #202124);
  color: var(--default-workspace-bg, #fff);
  font-size: 12px;
  box-shadow: var(--default-context-shadow, 0 4px 12px rgba(0, 0, 0, 0.3));
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: 1px solid transparent;
  border-radius: 0;
  background: transparent;
  color: var(--default-workspace-text, #202124);
  cursor: pointer;
}

.icon-btn:hover {
  background: var(--default-context-hover, #f1f3f4);
}

.icon-btn.small {
  width: 24px;
  height: 24px;
}

.icon-btn .material-symbols-outlined {
  font-size: 18px;
}

.upload-panel {
  position: fixed;
  right: 18px;
  bottom: 66px;
  width: min(380px, calc(100vw - 36px));
  border: 1px solid var(--default-workspace-border, #dadce0);
  border-radius: 0;
  background: var(--default-workspace-surface, #fff);
  color: var(--default-workspace-text, #202124);
  box-shadow: var(--default-context-shadow, 0 4px 12px rgba(0, 0, 0, 0.25));
  z-index: 35;
  overflow: hidden;
}

.upload-panel-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px;
  font-size: 12px;
  font-weight: 600;
  background: var(--default-workspace-surface-alt, #f1f3f4);
}

.upload-panel-header-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.upload-panel-body {
  max-height: min(60vh, 420px);
  overflow-y: auto;
}

.upload-row {
  padding: 8px 10px;
  border-top: 1px solid var(--default-workspace-border, #e8eaed);
}

.upload-copy {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  font-size: 11px;
}

.upload-copy > span:first-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.upload-copy > span:last-child {
  color: var(--default-workspace-muted, #5f6368);
  white-space: nowrap;
}

.upload-side {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.upload-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.upload-action {
  width: 22px;
  height: 22px;
  color: var(--default-workspace-muted, #5f6368);
}

.upload-action .material-symbols-outlined {
  font-size: 16px;
}

.upload-error {
  color: #d93025 !important;
}

.download-inline-spinner {
  display: inline-block;
  width: 12px;
  height: 12px;
  box-sizing: border-box;
  border: 2px solid rgba(26, 115, 232, 0.25);
  border-top-color: var(--default-accent, #1a73e8);
  border-radius: 50%;
  animation: pubshare-spin 0.8s linear infinite;
  flex-shrink: 0;
}

@keyframes pubshare-spin {
  to {
    transform: rotate(360deg);
  }
}

.transfer-meta {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  margin-top: 4px;
  font-size: 11px;
  color: var(--default-workspace-muted, #5f6368);
  font-variant-numeric: tabular-nums;
}

.transfer-meta-item {
  white-space: nowrap;
}

.upload-track {
  height: 4px;
  margin-top: 6px;
  border-radius: 0;
  background: var(--default-workspace-border, #dadce0);
  overflow: hidden;
}

.upload-fill {
  height: 100%;
  background: var(--default-accent, #1a73e8);
  transition: width 0.2s ease;
}

.upload-fill.done {
  background: #1e8e3e;
}

.upload-fill.error {
  background: #d93025;
}

.upload-fill.paused {
  background: #f9ab00;
}

.upload-fill.canceled {
  background: #9aa0a6;
}

.upload-group {
  border-top: 1px solid var(--default-workspace-border, #e8eaed);
}

.upload-group-header {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.upload-group-header:hover {
  background: var(--default-context-hover, #f1f3f4);
}

.upload-group-chevron {
  font-size: 16px;
  color: var(--default-workspace-muted, #5f6368);
}

.upload-group-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 600;
}

.upload-group-count,
.upload-group-status {
  color: var(--default-workspace-muted, #5f6368);
  font-size: 11px;
  white-space: nowrap;
}

.upload-group-track {
  margin: 0 10px 8px;
}

.upload-row-nested {
  padding-left: 20px;
}

.upload-group-items .upload-row {
  border-top: 1px solid var(--default-workspace-border, #e8eaed);
}

.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 120;
  padding: 16px;
}

.pubshare-backdrop {
  background: rgba(0, 0, 0, 0.58);
}

.settings-modal {
  width: min(460px, 100%);
  border: 1px solid var(--default-workspace-border, #dadce0);
  border-radius: 0;
  background: var(--default-workspace-surface, #fff);
  color: var(--default-workspace-text, #202124);
  box-shadow: var(--default-context-shadow, 0 8px 24px rgba(0, 0, 0, 0.3));
}

.settings-modal.danger-card {
  border-color: #d93025;
}

.settings-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px;
  border-bottom: 1px solid var(--default-workspace-border, #dadce0);
}

.settings-header h2 {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
}

.settings-body {
  padding: 16px 14px;
}

.settings-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12px;
}

.settings-inline {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--default-workspace-muted, #5f6368);
}

.settings-inline input,
.dialog-input {
  width: 92px;
  height: 32px;
  padding: 0 8px;
  border: 1px solid var(--default-workspace-border, #dadce0);
  border-radius: 0;
  background: var(--default-surface, #fff);
  color: var(--default-workspace-text, #202124);
  font: inherit;
}

.dialog-input {
  width: 100%;
  height: 36px;
}

.settings-inline input:focus,
.dialog-input:focus {
  outline: 1px solid var(--default-accent, #1a73e8);
  outline-offset: -1px;
}

.settings-hint {
  margin: 12px 0 0;
  color: var(--default-workspace-muted, #5f6368);
  font-size: 11px;
  line-height: 1.5;
}

.settings-error {
  margin: 10px 0 0;
  color: #d93025;
  font-size: 11px;
}

.dialog-message {
  margin: 0 0 12px;
  font-size: 12px;
  line-height: 1.55;
  color: var(--default-workspace-muted, #5f6368);
}

.settings-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 14px;
  border-top: 1px solid var(--default-workspace-border, #dadce0);
}

.action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 32px;
  padding: 0 11px;
  border: 1px solid var(--default-workspace-border, #dadce0);
  border-radius: 0;
  background: var(--default-workspace-surface, #fff);
  color: var(--default-workspace-text, #202124);
  cursor: pointer;
  font: inherit;
  font-size: 12px;
  line-height: normal;
}

.action-btn:hover:not(:disabled) {
  background: var(--default-context-hover, #f1f3f4);
}

.action-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.action-btn.primary {
  background: var(--default-accent, #1a73e8);
  border-color: var(--default-accent, #1a73e8);
  color: #10202d;
}

.action-btn.primary:hover:not(:disabled) {
  background: #d0d0d0;
  border-color: #d0d0d0;
  color: #10202d;
}

.action-btn.danger {
  color: #d93025;
}

@media (max-width: 768px) {
  .share-toast {
    max-width: calc(100vw - 24px);
    bottom: calc(16px + env(safe-area-inset-bottom, 0px));
    text-align: center;
  }

  .upload-panel {
    left: 12px;
    right: 12px;
    bottom: calc(60px + env(safe-area-inset-bottom, 0px));
    width: auto;
    max-height: min(52dvh, 360px);
    display: flex;
    flex-direction: column;
    overflow-y: auto;
  }

  .upload-panel-title {
    position: sticky;
    top: 0;
    z-index: 1;
    flex-shrink: 0;
  }

  .upload-group,
  .upload-row {
    flex-shrink: 0;
  }

  .icon-btn.small,
  .upload-action {
    width: 30px;
    height: 30px;
  }

  .modal-backdrop {
    padding: 10px;
  }

  .settings-modal {
    max-height: calc(100dvh - 20px);
    overflow-y: auto;
    padding: 0;
  }

  .settings-header {
    padding: 10px 12px;
  }

  .settings-body {
    padding: 12px;
  }

  .settings-actions {
    padding: 8px 12px;
  }
}

@media (max-width: 480px) {
  .settings-actions {
    flex-wrap: wrap;
  }
}

.pubshare-page.embedded {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  flex: 1;
}
</style>
