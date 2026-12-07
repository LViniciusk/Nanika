<script setup lang="ts">
import {
  ref,
  shallowRef,
  nextTick,
  computed,
  defineAsyncComponent,
  onMounted,
  onUnmounted,
  watch,
} from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { authSession } from '@/entities/session/api/auth-session';
import { authState } from '@/entities/session/model/auth-state';
import { vaultSession, SecurityPhraseChangeError } from '@/entities/vault/model/vault-session';
import { downloadSecurityPhraseRecoveryFile } from '@/shared/crypto/recovery-file';
import {
  driveState,
  getEntryKey,
  type DriveEntry,
  type DriveState,
} from '@/entities/drive-entry/model/drive-state';
import { createComputerState } from '@/entities/storage/model/computer-state';
import { createComputerDriveState } from '@/entities/storage/model/computer-drive-state';
import {
  createStorageMoveEngine,
  isOnStorageTarget,
  storageMoveSelection,
} from '@/features/storage-move/model/storage-move';
import { createPubshareState } from '@/entities/pubshare/model/pubshare-state';
import { deploymentManifest } from '@deployment-manifest';
import { appConfig } from '@/shared/config/app-config';
import DriveShell from '@/widgets/drive-shell/ui/DriveShell.vue';
import DriveFileList from '@/widgets/drive-explorer/ui/DriveFileList.vue';
import FolderIconPicker from '@/shared/ui/FolderIconPicker.vue';
import { useDialogFocus, type DialogOpener } from '@/shared/ui/useDialogFocus';
import UnlockModal from '@/features/vault-lock/ui/UnlockModal.vue';

const KasumiWorkspace = deploymentManifest.loadKasumiWorkspace
  ? Object.assign(defineAsyncComponent(deploymentManifest.loadKasumiWorkspace), {
      name: 'KasumiWorkspace',
    })
  : null;

const PubsharePage = Object.assign(
  defineAsyncComponent(() => import('@/pages/pubshare/ui/PubsharePage.vue')),
  { name: 'PubsharePage' },
);
const ComputerView = Object.assign(
  defineAsyncComponent(() => import('@/widgets/computer-view/ui/ComputerView.vue')),
  { name: 'ComputerView' },
);
const StorageTargetPicker = Object.assign(
  defineAsyncComponent(() => import('@/features/storage-move/ui/StorageTargetPicker.vue')),
  { name: 'StorageTargetPicker' },
);
const BatchRenameDialog = Object.assign(
  defineAsyncComponent(() => import('@/features/file-operations/ui/BatchRenameDialog.vue')),
  { name: 'BatchRenameDialog' },
);
const FolderTreePicker = Object.assign(
  defineAsyncComponent(() => import('@/features/file-operations/ui/FolderTreePicker.vue')),
  { name: 'FolderTreePicker' },
);
const MediaViewer = Object.assign(
  defineAsyncComponent(() => import('@/widgets/media-viewer/ui/MediaViewer.vue')),
  { name: 'MediaViewer' },
);
const SettingsModal = Object.assign(
  defineAsyncComponent(() => import('@/widgets/settings-dialog/ui/SettingsModal.vue')),
  { name: 'SettingsModal' },
);
const ShareModal = Object.assign(
  defineAsyncComponent(() => import('@/features/file-share/ui/ShareModal.vue')),
  { name: 'ShareModal' },
);
import {
  cancelPendingUpload,
  downloadEntry,
  downloadFolder,
  downloadSelection,
  isAbortError,
  type TransferControl,
  type TransferProgress,
  resumeUploadFile,
  uploadFile,
  waitWhilePaused,
  type PendingUploadInfo,
  type PendingUploadRef,
} from '@/features/file-transfer/model/file-transfer';
import { trackOperation } from '@/shared/lib/observability/browser-telemetry';
import { clearDraggedDriveEntries } from '@/features/file-operations/model/drive-drag';
import { parseDirectorySources } from '@/features/file-transfer/model/folder-upload-tree';
import { formatBytes } from '@/shared/utils/format-bytes';
import { driveNameKey, normalizeDriveName } from '@/entities/drive-entry/lib/drive-names';
import { ApiError } from '@/shared/api/api-client';
import { previewKind } from '@/entities/drive-entry/lib/preview-kind';

const router = useRouter();
const route = useRoute();
const workspaceRoot = ref<HTMLElement | null>(null);
const drive = driveState;
const COMPUTER_ROOT = '/drive/computer';
const computer = createComputerState({
  catalog: drive.entries,
  history: {
    push: (targetKey, folderId) => {
      const path = computerRoutePath(targetKey, folderId);
      if (route.path !== path) void router.push(path);
    },
    back: router.back,
    forward: router.forward,
    canGoBack: computed(() => hasComputerHistory('back')),
    canGoForward: computed(() => hasComputerHistory('forward')),
  },
});
const computerDriveState = createComputerDriveState(computer, drive);
const showComputerView = ref(false);
const showPubshareView = ref(false);
watch(
  () => appConfig.pubshareEnabled,
  (enabled) => {
    if (!enabled && showPubshareView.value) {
      showPubshareView.value = false;
      void router.replace('/drive/home');
    }
  },
);
const pubshareState = createPubshareState();
const pubshareIsAdmin = computed(() => pubshareState.config.value?.is_admin === true);
const embeddedPubshareRef = ref<{
  openCreateFolder: (opener?: HTMLElement) => void;
  openSettings: (opener?: HTMLElement) => void;
  openFilePicker: () => void;
  openFolderPicker: () => void;
  applyExternalPath?: (pathname: string) => Promise<void>;
  reload: () => Promise<boolean>;
} | null>(null);
const showKasumiView = ref(false);
const kasumiDriveState = shallowRef<DriveState | null>(null);
const kasumiUnlocked = ref(false);
const kasumiBrowsing = ref(false);
const embeddedKasumiRef = ref<{
  openLinkModal: (opener?: HTMLElement) => void;
  lock: () => void;
  showVaultList: () => void;
  applyExternalPath?: (pathname: string) => void;
  reload: () => Promise<unknown>;
} | null>(null);
const workspaceNotice = ref<string | null>(null);
const transferNotice = ref<string | null>(null);
const moveLockNotice = ref(false);
const storageMoveOpener = shallowRef<HTMLElement | null>(null);
const folderMoveOpener = shallowRef<HTMLElement | null>(null);
const batchRenameOpener = shallowRef<HTMLElement | null>(null);
const moveSelection = shallowRef<readonly DriveEntry[]>([]);
const moveTargetFile = computed(() => moveSelection.value[0]);
const isBatchStorageMove = computed(
  () => moveSelection.value.length > 1 || moveTargetFile.value?.kind === 'folder',
);
const moveTargetFiles = computed(() => moveFilesOnSameDisk(moveSelection.value));
const storageMoveBusy = ref(false);
const storageMoveFeedback = ref<string | null>(null);
const checkingStorageDestination = ref(false);
const storageDestinationConflict = ref(false);
let destinationCheck = 0;
let folderStorageMove: AbortController | undefined;

function moveFilesOnSameDisk(selection: readonly DriveEntry[]): DriveEntry[] | null {
  const latest = new Map(drive.entries.value.map((entry) => [`${entry.kind}-${entry.id}`, entry]));
  const current = selection.map((entry) => latest.get(`${entry.kind}-${entry.id}`) ?? entry);
  return storageMoveSelection(current, drive.entries.value);
}

const moveEngine = createStorageMoveEngine(
  async () => {
    await Promise.all([drive.loadTree(), refreshStorageMetrics()]);
    if (computer.selectedTarget.value) await computer.refresh();
  },
  (error) => {
    if (isUnlocked.value) transferNotice.value = storageMoveMessage(error);
  },
);
const computerPath = computed(() => {
  const path = computer.currentPath.value.slice(1);
  return path.map((segment, index) => ({
    id: segment.id,
    name: segment.name,
    current: index === path.length - 1,
  }));
});

const isUnlocked = computed(() => vaultSession.isUnlocked.value);
const showHeaderBulkActions = computed(
  () =>
    isUnlocked.value &&
    drive.viewMode.value === 'drive' &&
    !showComputerView.value &&
    !showPubshareView.value &&
    !showKasumiView.value &&
    drive.selectedEntries.value.length > 1,
);
const canMoveSelectionBetweenDisks = computed(
  () =>
    showHeaderBulkActions.value &&
    Boolean(storageMoveSelection(drive.selectedEntries.value, drive.entries.value)),
);

let routeStateReady = false;
let syncingUrl = false;

function folderIdFromRoute(): number | null {
  const raw = route.params['folderId'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || !/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function isDriveHomeRoute(): boolean {
  return route.path === '/drive/home' || route.path.startsWith('/drive/home/');
}

function isComputerPath(path: string): boolean {
  return path === COMPUTER_ROOT || path.startsWith(`${COMPUTER_ROOT}/`);
}

function computerRoutePath(targetKey: string | null, folderId: number | null): string {
  if (targetKey === null) return COMPUTER_ROOT;
  const targetPath = `${COMPUTER_ROOT}/${encodeURIComponent(targetKey)}`;
  return folderId === null ? targetPath : `${targetPath}/${folderId}`;
}

function hasComputerHistory(direction: 'back' | 'forward'): boolean {
  if (!isComputerPath(route.path)) return false;
  const path = router.options.history.state[direction];
  return typeof path === 'string' && isComputerPath(path.split(/[?#]/, 1)[0]!);
}

function applyComputerRoute(path: string): boolean {
  if (!isComputerPath(path)) return false;
  const wasOpen = showComputerView.value;
  showComputerView.value = true;
  showPubshareView.value = false;
  showKasumiView.value = false;
  computerDriveState.clearSelection();
  if (!routeStateReady) return true;

  const param = route.params['targetKey'];
  const targetKey = typeof param === 'string' && param ? param : null;
  if (targetKey === null) {
    void computer.openHome({ refreshTargets: !wasOpen || computer.targets.value.length === 0 });
    return true;
  }

  const folderId = folderIdFromRoute();
  if (folderId === null && route.params['folderId']) {
    void router.replace(computerRoutePath(targetKey, null));
    return true;
  }
  void computer.openRoute(targetKey, folderId).then((result) => {
    if (route.path !== path) return;
    if (result === 'not-found') void router.replace(COMPUTER_ROOT);
    if (result === 'invalid-folder' && !drive.error.value) {
      void router.replace(computerRoutePath(targetKey, null));
    }
  });
  return true;
}

async function applyFolderFromRoute(): Promise<void> {
  if (!routeStateReady || syncingUrl || !isDriveHomeRoute()) return;
  if (showComputerView.value || showPubshareView.value || showKasumiView.value) {
    return;
  }
  const folderId = folderIdFromRoute();
  if (folderId === null && !route.params['folderId']) {
    if (drive.viewMode.value !== 'drive') await drive.setViewMode('drive');
    await drive.navigateTo(null);
    return;
  }
  if (drive.isLoading.value || drive.error.value) return;

  const isDriveFolder = drive.entries.value.some(
    (entry) => entry.kind === 'folder' && entry.id === folderId,
  );
  const isTrashFolder = drive.trashEntries.value.some(
    (entry) => entry.kind === 'folder' && entry.id === folderId,
  );

  if (folderId !== null && isDriveFolder) {
    if (drive.viewMode.value !== 'drive') await drive.setViewMode('drive');
    await drive.navigateTo(folderId);
    return;
  }
  if (folderId !== null && isTrashFolder) {
    if (drive.viewMode.value !== 'trash') await drive.setViewMode('trash');
    await drive.navigateTo(folderId);
    return;
  }
  syncingUrl = true;
  try {
    if (drive.viewMode.value !== 'drive') await drive.setViewMode('drive');
    await drive.navigateTo(null);
    await router.replace({ path: '/drive/home', query: route.query, hash: route.hash });
  } finally {
    syncingUrl = false;
  }
}

watch(
  () => route.path,
  (path, previous) => {
    previewEntry.value = null;
    pdfPreviewHistory.value = false;
    closeNewFolderModal();
    if (applyPubshareRoute(path)) return;
    if (applyComputerRoute(path)) return;
    if (path === '/drive/trash') {
      handleViewChange('trash');
      return;
    }
    if (
      isDriveHomeRoute() &&
      [COMPUTER_ROOT, '/drive/pubshare'].some(
        (prefix) => previous === prefix || previous.startsWith(`${prefix}/`),
      )
    ) {
      showPubshareView.value = false;
      showComputerView.value = false;
    }
    void applyFolderFromRoute();
  },
);

watch(
  () => drive.currentFolderId.value,
  (folderId) => {
    if (!routeStateReady || syncingUrl || drive.viewMode.value !== 'drive') return;
    if (showComputerView.value || showPubshareView.value || showKasumiView.value) return;

    const path = folderId === null ? '/drive/home' : `/drive/home/${folderId}`;
    if (route.path === path) {
      syncBrowserUrl(path);
      return;
    }
    void router.push({ path, query: route.query, hash: route.hash }).catch(() => undefined);
  },
);

function syncBrowserUrl(path: string, replace = false): void {
  if (typeof window === 'undefined' || window.location.pathname === path) return;
  if (replace) window.history.replaceState(window.history.state, '', path);
  else window.history.pushState(window.history.state, '', path);
}

function syncDriveRootUrl(): void {
  if (route.path === '/drive/home') syncBrowserUrl('/drive/home');
  else void router.push('/drive/home').catch(() => undefined);
}

let writingPubshareRoute: string | null = null;

function syncPubshareUrl(path: string, replace = false): void {
  const destination = `/drive${path}`;
  if (route.path === destination) return;
  writingPubshareRoute = destination;
  void (replace ? router.replace(destination) : router.push(destination)).finally(() => {
    if (writingPubshareRoute === destination) writingPubshareRoute = null;
  });
}

function applyPubshareRoute(path: string): boolean {
  if (path !== '/drive/pubshare' && !path.startsWith('/drive/pubshare/')) return false;
  if (!appConfig.pubshareEnabled) {
    showPubshareView.value = false;
    void router.replace('/drive/home');
    return false;
  }
  showComputerView.value = false;
  showKasumiView.value = false;
  const alreadyOpen = showPubshareView.value;
  showPubshareView.value = true;
  if (alreadyOpen && writingPubshareRoute !== path) {
    void embeddedPubshareRef.value?.applyExternalPath?.(path.slice('/drive'.length));
  }
  return true;
}

// Logout state
const isLoggingOut = ref(false);
const logoutWarning = ref<string | null>(authSession.consumeTransientLogoutWarning());

// Unlock state
const showUnlockModal = ref(false);
const unlockOpener = shallowRef<HTMLElement | null>(null);
const preparingUnlock = computed(() => showUnlockModal.value && isUnlocked.value);
const driveFileList = ref<InstanceType<typeof DriveFileList> | null>(null);
const UNLOCK_REQUEST_DEADLINE_MS = 30_000;
const uploadInput = ref<HTMLInputElement | null>(null);
const folderInput = ref<HTMLInputElement | null>(null);
const recoveryInput = ref<HTMLInputElement | null>(null);
const recoveryTargetId = ref<number | null>(null);
const shareEntry = ref<DriveEntry | null>(null);
const previewEntry = ref<DriveEntry | null>(null);
const pdfPreviewHistory = ref(false);
const previewOpener = shallowRef<DialogOpener | null>(null);

type TransferStatus =
  'pending' | 'processing' | 'paused' | 'cancelling' | 'cancelled' | 'success' | 'error';

interface TransferControlState {
  paused: boolean;
  aborted: boolean;
  cancelRequested: boolean;
  controller: AbortController;
}

interface TransferItem {
  id: number;
  groupId: number | null;
  type: 'upload' | 'download';
  name: string;
  progress: number;
  status: TransferStatus;
  error: string | null;
  statusMessage: string | null;
  control: TransferControlState;
  isRecovery: boolean;
  pendingData: PendingUploadInfo | null;
  uploadFolderId?: number | null;
  uploadRef: PendingUploadRef | null;
  retryAction: (() => Promise<void>) | null;
  timestamp: Date;
  speed: string | null;
  eta: string | null;
  bytesTransferred: number;
  totalBytes: number;
  history: Array<{ bytes: number; time: number }>;
}

interface TransferGroup {
  id: number;
  label: string;
  itemIds: number[];
  expanded: boolean;
  aggregate: boolean;
}

const transfers = ref<TransferItem[]>([]);
const transferById = computed(
  () => new Map(transfers.value.map((transfer) => [transfer.id, transfer])),
);
const transferLastUiUpdateAt = new Map<number, number>();
const transferGroups = ref<TransferGroup[]>([]);
const transfersClosed = ref(false);
const transfersMinimized = ref(false);
const closingTransfers = ref(false);
const transferCloseFailed = ref(false);
const uploadAttempts = new Map<number, Promise<void>>();
const FOLDER_UPLOAD_CONCURRENCY = 3;
let nextTransferId = 1;
let nextTransferGroupId = 1;

const RUNNING_MOVE_STATUSES = new Set([
  'prepared',
  'transferring',
  'target_uploaded',
  'committing',
  'cleanup_pending',
]);

const ungroupedTransfers = computed(() =>
  transfers.value.filter((transfer) => transfer.groupId === null),
);

const activeTransferCount = computed(() => {
  const activeStatuses: TransferStatus[] = ['pending', 'processing', 'paused', 'cancelling'];
  return (
    transfers.value.filter((transfer) => activeStatuses.includes(transfer.status)).length +
    moveEngine.jobs.value.filter((move) => !isMoveTerminal(move.status)).length
  );
});

const hasRunningTransfers = computed(
  () =>
    transfers.value.some(
      (transfer) => transfer.status === 'processing' || transfer.status === 'cancelling',
    ) || moveEngine.jobs.value.some((move) => RUNNING_MOVE_STATUSES.has(move.status)),
);

const hasTransferItems = computed(
  () => transfers.value.length > 0 || moveEngine.jobs.value.length > 0,
);

watch(
  () => moveEngine.jobs.value.length,
  (len, prev) => {
    if (prev === 0 && len > 0) {
      transfersClosed.value = false;
    }
  },
);

function transferStatusLabel(transfer: TransferItem): string {
  switch (transfer.status) {
    case 'pending':
      return 'Pendente';
    case 'processing':
      return transfer.type === 'upload' ? 'Enviando' : 'Baixando';
    case 'paused':
      return 'Pausado';
    case 'cancelling':
      return 'Cancelando...';
    case 'cancelled':
      return 'Cancelado';
    case 'success':
      return 'Concluído';
    case 'error':
      return transfer.error || 'Falhou';
    default:
      return '';
  }
}

function transferCanPause(transfer: TransferItem): boolean {
  return transfer.status === 'processing';
}

function transferCanResume(transfer: TransferItem): boolean {
  return transfer.status === 'paused' && !transfer.isRecovery;
}

function transferCanRecover(transfer: TransferItem): boolean {
  return transfer.status === 'paused' && transfer.isRecovery;
}

function transferCanCancel(transfer: TransferItem): boolean {
  return (
    transfer.status !== 'cancelling' &&
    (!isTerminalStatus(transfer.status) ||
      (transfer.status === 'error' && transfer.uploadRef !== null))
  );
}

function transferCanRetry(transfer: TransferItem): boolean {
  return (
    (transfer.status === 'error' || transfer.status === 'cancelled') &&
    !transfer.isRecovery &&
    Boolean(transfer.retryAction)
  );
}

async function retryTransfer(item: TransferItem): Promise<void> {
  if (!transferCanRetry(item) || !item.retryAction || !isUnlocked.value) return;
  item.control = {
    paused: false,
    aborted: false,
    cancelRequested: false,
    controller: new AbortController(),
  };
  updateTransfer(item.id, {
    status: 'processing',
    error: null,
    statusMessage: null,
    progress: 0,
    bytesTransferred: 0,
    speed: null,
    eta: null,
    history: [],
  });
  transfersClosed.value = false;
  await item.retryAction();
}

function transferFillClass(transfer: TransferItem): Record<string, boolean> {
  return {
    done: transfer.status === 'success',
    error: transfer.status === 'error',
    paused: transfer.status === 'paused',
    canceled: transfer.status === 'cancelled',
  };
}

function groupFillClass(group: TransferGroup): Record<string, boolean> {
  const items = groupItems(group);
  return {
    done: items.length > 0 && items.every((item) => item.status === 'success'),
    error: items.some((item) => item.status === 'error'),
    paused:
      items.some((item) => item.status === 'paused') &&
      !items.some((item) => item.status === 'processing'),
    canceled: items.length > 0 && items.every((item) => item.status === 'cancelled'),
  };
}

function transferGroupStatusLabel(group: TransferGroup): string {
  const status = groupStatus(group);
  if (status === 'Em andamento') return 'Transferindo';
  if (status === 'Na fila') return 'Pendente';
  return status;
}

function moveFillClass(move: { status: string }): Record<string, boolean> {
  return {
    done: move.status === 'completed',
    error: move.status === 'failed',
    paused: move.status === 'paused',
    canceled: move.status === 'cancelled',
  };
}

function startTransferGroup(label: string, aggregate = false): number {
  const id = nextTransferGroupId++;
  transferGroups.value.push({ id, label, itemIds: [], expanded: false, aggregate });
  return id;
}

function groupItems(group: TransferGroup): TransferItem[] {
  const byId = transferById.value;
  return group.itemIds
    .map((id) => byId.get(id))
    .filter((transfer): transfer is TransferItem => Boolean(transfer));
}

function groupCompleted(group: TransferGroup): number {
  return groupItems(group).filter((transfer) => transfer.status === 'success').length;
}

function groupProgress(group: TransferGroup): number {
  const total = groupTotalBytes(group);
  if (total > 0) return Math.round((groupTransferredBytes(group) / total) * 100);
  const items = groupItems(group);
  if (items.length === 0) return 0;
  return Math.round(items.reduce((sum, item) => sum + item.progress, 0) / items.length);
}

function isTerminalStatus(status: TransferStatus): boolean {
  return status === 'success' || status === 'error' || status === 'cancelled';
}

function canClearTransfer(item: TransferItem): boolean {
  return isTerminalStatus(item.status) && item.uploadRef === null;
}

function controlFor(item: TransferItem): TransferControl {
  return {
    signal: item.control.controller.signal,
    shouldPause: () => item.control.paused,
    discardUploadOnAbort: false,
  };
}

function pauseTransfer(item: TransferItem): void {
  if (item.status !== 'processing' && item.status !== 'pending') return;
  item.control.paused = true;
  updateTransfer(item.id, { status: 'paused', statusMessage: 'Pausado' });
}

function resumeTransfer(item: TransferItem): void {
  if (item.status !== 'paused' || item.isRecovery) return;
  item.control.paused = false;
  const queued = item.type === 'upload' && !uploadAttempts.has(item.id);
  updateTransfer(item.id, { status: queued ? 'pending' : 'processing', statusMessage: null });
}

async function finishCancelledUpload(item: TransferItem): Promise<void> {
  try {
    if (item.uploadRef) await cancelPendingUpload(item.uploadRef);
    updateTransfer(item.id, {
      status: 'cancelled',
      statusMessage: 'Cancelado',
      pendingData: null,
      uploadRef: null,
      error: null,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Não foi possível cancelar o upload.';
    updateTransfer(item.id, {
      status: item.pendingData ? 'paused' : 'error',
      isRecovery: item.pendingData !== null,
      statusMessage: item.pendingData ? 'Aguardando arquivo original...' : null,
      error: message,
    });
    if (isUnlocked.value) transferNotice.value = `Falha ao cancelar ${item.name}. ${message}`;
  }
}

function cancelTransfer(item: TransferItem): void {
  if (!transferCanCancel(item)) return;
  if (item.type === 'upload') transferNotice.value = null;
  const idleUpload = item.type === 'upload' && !uploadAttempts.has(item.id);
  item.control.cancelRequested = true;
  item.control.aborted = true;
  item.control.controller.abort();
  updateTransfer(item.id, { status: 'cancelling', statusMessage: 'Cancelando...' });
  if (idleUpload) void finishCancelledUpload(item);
}

function clearTransfer(item: TransferItem): void {
  if (canClearTransfer(item)) removeTransfers(new Set([item.id]));
}

function removeTransfers(ids: ReadonlySet<number>): void {
  for (const id of ids) transferLastUiUpdateAt.delete(id);
  transfers.value = transfers.value.filter((transfer) => !ids.has(transfer.id));
  for (const group of transferGroups.value) {
    group.itemIds = group.itemIds.filter((id) => !ids.has(id));
  }
  transferGroups.value = transferGroups.value.filter((group) => group.itemIds.length > 0);
}

function pauseGroup(group: TransferGroup): void {
  groupItems(group).forEach(pauseTransfer);
}

function resumeGroup(group: TransferGroup): void {
  groupItems(group)
    .filter((item) => !item.isRecovery)
    .forEach(resumeTransfer);
}

function cancelGroup(group: TransferGroup): void {
  groupItems(group).forEach(cancelTransfer);
}

function clearGroup(group: TransferGroup): void {
  groupItems(group).forEach(clearTransfer);
}

function groupCanPause(group: TransferGroup): boolean {
  return groupItems(group).some((item) => item.status === 'processing');
}

function groupCanResume(group: TransferGroup): boolean {
  return groupItems(group).some((item) => item.status === 'paused' && !item.isRecovery);
}

function groupCanCancel(group: TransferGroup): boolean {
  return groupItems(group).some(transferCanCancel);
}

function groupCanClear(group: TransferGroup): boolean {
  const items = groupItems(group);
  return items.length > 0 && items.every(canClearTransfer);
}

function groupStatus(group: TransferGroup): string {
  const items = groupItems(group);
  if (items.some((item) => item.status === 'processing')) return 'Em andamento';
  if (items.some((item) => item.status === 'paused')) return 'Pausado';
  if (items.some((item) => item.status === 'cancelling')) return 'Cancelando';
  if (items.every((item) => item.status === 'success')) return 'Concluído';
  if (items.some((item) => item.status === 'error')) return 'Falhou';
  if (items.every((item) => item.status === 'cancelled')) return 'Cancelado';
  return 'Na fila';
}

function toggleGroup(group: TransferGroup): void {
  group.expanded = !group.expanded;
}

const hasCompletedTransfers = computed(
  () =>
    ungroupedTransfers.value.some(canClearTransfer) ||
    transferGroups.value.some(groupCanClear) ||
    moveEngine.jobs.value.some((move) => isMoveTerminal(move.status)),
);

function clearCompletedTransfers(): void {
  if (closingTransfers.value) return;
  void clearCompletedMoves().catch((error) => {
    if (isUnlocked.value) transferNotice.value = storageMoveMessage(error);
  });
  const completedGroups = transferGroups.value.filter(groupCanClear);
  removeTransfers(
    new Set([
      ...completedGroups.flatMap((group) => group.itemIds),
      ...ungroupedTransfers.value.filter(canClearTransfer).map((item) => item.id),
    ]),
  );
}

const previewPlaylist = computed(() => {
  const current = previewEntry.value;
  const selected = drive.selectedEntries.value.filter((entry) => entry.kind === 'file');
  if (current && selected.length > 1 && selected.some((entry) => entry.id === current.id)) {
    const order = new Map(drive.currentEntries.value.map((entry, index) => [entry.id, index]));
    return [...selected].sort(
      (left, right) =>
        (order.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(right.id) ?? Number.MAX_SAFE_INTEGER),
    );
  }
  return drive.currentEntries.value.filter((entry) => entry.kind === 'file');
});

function startTransfer(
  type: 'upload' | 'download',
  name: string,
  groupId: number | null = null,
  options: {
    isRecovery?: boolean;
    pendingData?: PendingUploadInfo;
    initialStatus?: TransferStatus;
    uploadFolderId?: number | null;
  } = {},
): number {
  const id = nextTransferId++;
  transfers.value.push({
    id,
    groupId,
    type,
    name,
    progress: 0,
    status: options.initialStatus ?? 'processing',
    error: null,
    statusMessage: null,
    control: {
      paused: false,
      aborted: false,
      cancelRequested: false,
      controller: new AbortController(),
    },
    isRecovery: options.isRecovery ?? false,
    pendingData: options.pendingData ?? null,
    uploadFolderId: options.pendingData?.folder_id ?? options.uploadFolderId,
    uploadRef: options.pendingData
      ? { id: options.pendingData.id, provider: options.pendingData.storage_provider ?? 'local' }
      : null,
    retryAction: null,
    timestamp: new Date(),
    speed: null,
    eta: null,
    bytesTransferred: 0,
    totalBytes: 0,
    history: [],
  });
  if (groupId !== null) {
    transferGroups.value.find((group) => group.id === groupId)?.itemIds.push(id);
  }
  // Folder uploads create one item per file; the panel scrolls, so keep room for them.
  if (transfers.value.length > 500) {
    let excess = transfers.value.length - 500;
    transfers.value = transfers.value.filter((transfer) => {
      if (excess > 0 && canClearTransfer(transfer)) {
        excess -= 1;
        return false;
      }
      return true;
    });
  }
  transfersClosed.value = false;
  return id;
}

function updateTransfer(id: number, changes: Partial<TransferItem>): void {
  const item = transferById.value.get(id);
  if (item) Object.assign(item, changes);
}

function formatSpeed(bytesPerSecond: number): string {
  if (bytesPerSecond < 1024) return `${bytesPerSecond.toFixed(1)} B/s`;
  if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

const PROGRESS_UI_THROTTLE_MS = 100;

function updateTransferProgress(id: number, loaded: number, total: number): void {
  const item = transferById.value.get(id);
  if (!item) return;
  const now = Date.now();
  const isFinal = total > 0 && loaded >= total;
  const lastUiAt = transferLastUiUpdateAt.get(id) ?? 0;
  if (!isFinal && now - lastUiAt < PROGRESS_UI_THROTTLE_MS) {
    return;
  }
  transferLastUiUpdateAt.set(id, now);
  const history = [...item.history, { bytes: loaded, time: now }].filter(
    (sample) => now - sample.time <= 2000,
  );
  let speed: string | null = 'Calculando...';
  let eta: string | null = '--:-- restantes';
  if (history.length >= 2) {
    const first = history[0]!;
    const last = history[history.length - 1]!;
    const seconds = (last.time - first.time) / 1000;
    const bytes = last.bytes - first.bytes;
    if (seconds > 0 && bytes >= 0) {
      const perSecond = bytes / seconds;
      speed = formatSpeed(perSecond);
      if (perSecond > 0) {
        const remaining = Math.max(0, Math.ceil((total - loaded) / perSecond));
        const minutes = Math.floor(remaining / 60);
        const rest = remaining % 60;
        eta = `${minutes.toString().padStart(2, '0')}:${rest
          .toString()
          .padStart(2, '0')} restantes`;
      }
    }
  }
  updateTransfer(id, {
    progress: total > 0 ? Math.round((loaded / total) * 100) : 0,
    bytesTransferred: loaded,
    totalBytes: total,
    history,
    speed,
    eta,
  });
}

function groupTransferredBytes(group: TransferGroup): number {
  return groupItems(group).reduce((total, item) => total + item.bytesTransferred, 0);
}

function groupTotalBytes(group: TransferGroup): number {
  return groupItems(group).reduce((total, item) => total + item.totalBytes, 0);
}

async function cancelTransferForClose(item: TransferItem): Promise<boolean> {
  if (canClearTransfer(item)) return true;
  const attempt = uploadAttempts.get(item.id);
  item.control.cancelRequested = true;
  item.control.aborted = true;
  updateTransfer(item.id, { status: 'cancelling', statusMessage: 'Cancelando...' });
  item.control.controller.abort();
  if (attempt) {
    await attempt;
  } else {
    await finishCancelledUpload(item);
  }
  return canClearTransfer(item);
}

async function closeTransfers(): Promise<void> {
  if (hasRunningTransfers.value || closingTransfers.value) return;
  closingTransfers.value = true;
  transferCloseFailed.value = false;
  transferNotice.value = null;
  const items = [...transfers.value];
  const moves = [...moveEngine.jobs.value];
  try {
    const [itemResults, moveResults] = await Promise.all([
      Promise.allSettled(items.map(cancelTransferForClose)),
      Promise.allSettled(
        moves.map(async (move) => {
          if (!isMoveTerminal(move.status)) await moveEngine.cancel(move.id);
          await moveEngine.clear(move.id);
          return !moveEngine.jobs.value.some((job) => job.id === move.id);
        }),
      ),
    ]);
    removeTransfers(
      new Set(
        itemResults.flatMap((result, index) =>
          result.status === 'fulfilled' && result.value ? [items[index]!.id] : [],
        ),
      ),
    );
    transferCloseFailed.value = [...itemResults, ...moveResults].some(
      (result) => result.status === 'rejected' || !result.value,
    );
    transfersClosed.value = !transferCloseFailed.value && !hasTransferItems.value;
    transfersMinimized.value = false;
  } finally {
    closingTransfers.value = false;
  }
}

function openPreview(entry: DriveEntry, opener?: DialogOpener): void {
  if (entry.kind !== 'file' || !isUnlocked.value) return;
  previewOpener.value = opener ?? currentFocus();
  previewEntry.value = entry;
  if (previewKind(entry) === 'pdf' && !pdfPreviewHistory.value) {
    window.history.pushState(
      { ...window.history.state, nanikaPdfPreview: true },
      '',
      window.location.href,
    );
    pdfPreviewHistory.value = true;
  }
}

function closePreview(): void {
  previewEntry.value = null;
  if (pdfPreviewHistory.value && window.history.state?.nanikaPdfPreview) window.history.back();
  pdfPreviewHistory.value = false;
}

function currentFocus(): HTMLElement | null {
  return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

function openShare(entry: DriveEntry): void {
  if (entry.kind !== 'file' || !isUnlocked.value) return;
  shareEntry.value = entry;
}

function updateShareStatus(id: number, active: boolean): void {
  if (!isUnlocked.value) return;
  for (const catalog of [drive.entries, computer.files]) {
    if (
      !catalog.value.some(
        (entry) =>
          entry.kind === 'file' && entry.id === id && entry.hasActivePublicShare !== active,
      )
    )
      continue;
    catalog.value = catalog.value.map((entry) =>
      entry.kind === 'file' && entry.id === id ? { ...entry, hasActivePublicShare: active } : entry,
    );
  }
}

async function assertFoldersHaveNoPendingUploads(selection: readonly DriveEntry[]): Promise<void> {
  const folders = new Set(
    selection.filter((entry) => entry.kind === 'folder').map((entry) => entry.id),
  );
  if (folders.size === 0) return;
  const parents = new Map(
    drive.entries.value
      .filter((entry) => entry.kind === 'folder')
      .map((entry) => [entry.id, entry.parentId]),
  );
  function belongsToSelection(folderId?: number | null): boolean {
    const visited = new Set<number>();
    while (folderId != null && !visited.has(folderId)) {
      if (folders.has(folderId)) return true;
      visited.add(folderId);
      folderId = parents.get(folderId);
    }
    return false;
  }

  const message =
    'Há arquivos sendo enviados para esta pasta. Aguarde ou cancele os envios e tente novamente.';
  if (
    transfers.value.some(
      (item) =>
        item.type === 'upload' &&
        !canClearTransfer(item) &&
        belongsToSelection(item.uploadFolderId),
    )
  )
    throw new Error(message);
  const pending = await fetchPendingUploads();
  if (pending.some((item) => belongsToSelection(item.folder_id))) throw new Error(message);
}

async function handleDownload(entry: DriveEntry): Promise<void> {
  if (!isUnlocked.value || entry.id <= 0) return;
  const isFolder = entry.kind === 'folder';
  const name = entry.decryptedName ?? (isFolder ? 'Pasta' : 'arquivo');
  await runDownloadTransfer(
    name,
    async (progress, control) => {
      if (!isFolder) return downloadEntry(entry, progress, control);
      await assertFoldersHaveNoPendingUploads([entry]);
      await downloadFolder(entry, drive.entries.value, progress, control);
    },
    isFolder,
  );
}

async function runDownloadTransfer(
  name: string,
  download: (
    progress: (progress: TransferProgress) => void,
    control: TransferControl,
  ) => Promise<void>,
  notifyOnFailure = false,
): Promise<void> {
  const id = startTransfer('download', name);
  const item = transfers.value.find((transfer) => transfer.id === id)!;
  const execute = async (): Promise<void> => {
    try {
      await trackOperation('drive_download', 'private', () =>
        download(
          ({ loaded, total }) => updateTransferProgress(id, loaded, total),
          controlFor(item),
        ),
      );
      controlFor(item).signal?.throwIfAborted();
      updateTransfer(id, { status: 'success', progress: 100, statusMessage: null });
    } catch (error) {
      if (item.control.aborted || isAbortError(error)) {
        updateTransfer(id, { status: 'cancelled', statusMessage: 'Cancelado' });
        if (notifyOnFailure && !item.control.aborted) {
          clearTransfer(item);
          if (isUnlocked.value)
            transferNotice.value = 'O download do ZIP foi cancelado antes de salvar.';
        }
      } else {
        const message = error instanceof Error ? error.message : 'Erro ao baixar.';
        updateTransfer(id, {
          status: 'error',
          error: message,
        });
        if (notifyOnFailure && isUnlocked.value) transferNotice.value = message;
      }
    }
  };
  item.retryAction = execute;
  await execute();
}

function storageMoveMessage(error: unknown): string {
  const code =
    error instanceof ApiError
      ? (error.data as { error_code?: string } | null)?.error_code
      : error instanceof Error
        ? error.message
        : null;
  if (code === 'SAME_STORAGE_TARGET') return 'O arquivo já está no disco de destino.';
  if (code === 'STORAGE_MOVE_ALREADY_ACTIVE')
    return 'Este arquivo já está sendo movido. Confira o painel de transferências.';
  if (code === 'STORAGE_MOVE_TARGET_CONFLICT') {
    return 'Já existe um item com esse nome no destino. Os arquivos foram preservados.';
  }
  return error instanceof Error ? error.message : 'Não foi possível iniciar a transferência.';
}

function openStorageMove(entry: DriveEntry, opener?: HTMLElement): void {
  openBulkStorageMove([entry], opener);
}

function openBulkStorageMove(entries: DriveEntry[], opener?: HTMLElement): void {
  if (!isUnlocked.value || !moveFilesOnSameDisk(entries)) return;
  destinationCheck += 1;
  transferNotice.value = null;
  storageMoveFeedback.value = null;
  storageDestinationConflict.value = false;
  checkingStorageDestination.value = false;
  storageMoveOpener.value = opener ?? currentFocus();
  moveSelection.value = entries;
}

async function checkStorageMoveDestination(
  target: Parameters<typeof moveEngine.start>[1],
): Promise<void> {
  const files = moveTargetFiles.value;
  if (!files || !isUnlocked.value) return;
  const request = ++destinationCheck;
  const selection = moveSelection.value;
  const isCurrent = () => request === destinationCheck && moveSelection.value === selection;
  checkingStorageDestination.value = true;
  storageDestinationConflict.value = false;
  storageMoveFeedback.value = null;
  try {
    await assertStorageMoveDestination(files, target);
  } catch (error) {
    if (!isCurrent()) return;
    storageDestinationConflict.value = true;
    storageMoveFeedback.value = storageMoveMessage(error);
  } finally {
    if (isCurrent()) checkingStorageDestination.value = false;
  }
}

async function assertStorageMoveDestination(
  files: readonly DriveEntry[],
  target: Parameters<typeof moveEngine.start>[1],
): Promise<void> {
  const candidates = drive.entries.value.filter(
    (entry) => entry.kind === 'file' && !entry.isHidden && isOnStorageTarget(entry, target),
  );
  const candidatesByFolder = new Map<number | null, DriveEntry[]>();
  for (const candidate of candidates) {
    const siblings = candidatesByFolder.get(candidate.parentId);
    if (siblings) siblings.push(candidate);
    else candidatesByFolder.set(candidate.parentId, [candidate]);
  }
  const nameOf = (entry: DriveEntry) =>
    entry.decryptedName ?? vaultSession.decryptMetadataName(entry.encryptedName).catch(() => '');
  for (const file of files) {
    const siblings = candidatesByFolder.get(file.parentId);
    if (!siblings?.length) continue;
    const name = driveNameKey(await nameOf(file));
    for (const sibling of siblings) {
      if (sibling.id !== file.id && name && driveNameKey(await nameOf(sibling)) === name) {
        throw new Error(
          'Já existe um item com esse nome no destino. Os arquivos foram preservados.',
        );
      }
    }
  }
}

async function confirmStorageMove(target: Parameters<typeof moveEngine.start>[1]): Promise<void> {
  if (
    storageMoveBusy.value ||
    checkingStorageDestination.value ||
    storageDestinationConflict.value ||
    !isUnlocked.value
  )
    return;
  const selection = moveSelection.value;
  const files = moveTargetFiles.value;
  if (!files) {
    storageMoveFeedback.value = 'Selecione arquivos do mesmo disco.';
    return;
  }
  if (files.some((file) => isOnStorageTarget(file, target))) {
    storageMoveFeedback.value = 'O arquivo já está no disco de destino.';
    return;
  }

  storageMoveBusy.value = true;
  storageMoveFeedback.value = null;
  try {
    await assertStorageMoveDestination(files, target);
    if (moveSelection.value !== selection || !isUnlocked.value) return;
    if (isBatchStorageMove.value) {
      if (folderStorageMove) throw new Error('Já existe uma transferência em lote em andamento.');
      const controller = new AbortController();
      folderStorageMove = controller;
      moveSelection.value = [];
      transfersClosed.value = false;
      transfersMinimized.value = false;
      storageMoveBusy.value = false;
      try {
        await moveEngine.startFolder(
          files,
          target,
          (file, error) => {
            const detail = storageMoveMessage(error);
            const name = file.decryptedName ?? `Arquivo ${file.id}`;
            if (isUnlocked.value) {
              transferNotice.value = `${name}: ${detail}`;
              showTransferStatusError(transferNotice.value);
            }
          },
          controller.signal,
        );
      } finally {
        folderStorageMove = undefined;
      }
      return;
    }
    await moveEngine.start(files[0]!, target);
    if (moveSelection.value !== selection) return;
    moveSelection.value = [];
    transfersClosed.value = false;
    transfersMinimized.value = false;
  } catch (error) {
    if (moveSelection.value === selection) storageMoveFeedback.value = storageMoveMessage(error);
  } finally {
    if (moveSelection.value === selection || moveSelection.value.length === 0) {
      storageMoveBusy.value = false;
    }
  }
}

function showTransferStatusError(message: string): void {
  const id = startTransfer('download', 'Mover entre discos');
  updateTransfer(id, { status: 'error', error: message });
}

function moveStatusLabel(status: string): string {
  return (
    {
      prepared: 'Preparando',
      transferring: 'Transferindo',
      paused: 'Pausado',
      target_uploaded: 'Validando destino',
      committing: 'Finalizando',
      cleanup_pending: 'Limpeza pendente',
      completed: 'Concluído',
      cancelled: 'Cancelado',
      failed: 'Falhou',
    }[status] ?? status
  );
}

function moveProgress(move: { totalBytes: number; transferredBytes: number }): number {
  return move.totalBytes > 0
    ? Math.min(100, Math.round((move.transferredBytes / move.totalBytes) * 100))
    : 0;
}

function isMoveTerminal(status: string): boolean {
  return ['completed', 'cancelled', 'failed'].includes(status);
}

async function clearCompletedMoves(): Promise<void> {
  for (const move of moveEngine.jobs.value.filter((item) => isMoveTerminal(item.status))) {
    await moveEngine.clear(move.id);
  }
}

function handleViewChange(view: 'drive' | 'trash' | 'computer' | 'pubshare' | 'kasumi'): void {
  if (view === 'pubshare' && !appConfig.pubshareEnabled) return;
  workspaceNotice.value = null;
  showComputerView.value = view === 'computer';
  showPubshareView.value = view === 'pubshare';
  showKasumiView.value = view === 'kasumi';
  if (view === 'pubshare') {
    syncPubshareUrl('/pubshare');
    return;
  }
  if (view === 'kasumi') {
    syncBrowserUrl('/kasumi');
    return;
  }
  if (view === 'computer') {
    if (route.path !== COMPUTER_ROOT) void router.push(COMPUTER_ROOT);
    else void computer.openHome();
    return;
  }
  if (view === 'trash') {
    drive.resetToRoot();
    if (route.path !== '/drive/trash') void router.push('/drive/trash');
    void drive.setViewMode('trash');
    return;
  }
  if (view === 'drive') {
    syncDriveRootUrl();
    if (drive.viewMode.value === 'trash') void drive.setViewMode('drive');
    else void drive.navigateTo(null);
  }
}

async function handleRefresh(): Promise<void> {
  if (showPubshareView.value) {
    await embeddedPubshareRef.value?.reload();
    return;
  }
  if (showKasumiView.value) {
    await embeddedKasumiRef.value?.reload();
    return;
  }
  await drive.loadTree();
  await drive.loadQuota();
  await drive.loadStorageTargets();
  await drive.loadPinnedFolders();
  if (showComputerView.value) await computer.refresh();
  if (moveEngine.jobs.value.length > 0) {
    await moveEngine.loadActive(drive.storageTargets.value, drive.entries.value);
  }
}

async function handleSetTrashRetention(days: number): Promise<void> {
  try {
    await drive.setTrashRetention(days);
  } catch {
    alert('Não foi possível salvar a retenção da lixeira.');
  }
}

function openProfileNameDialog(): void {
  profileNameInput.value = authState.user.value?.name ?? '';
  profileNameError.value = null;
  showProfileNameModal.value = true;
}

function closeProfileNameDialog(): void {
  if (isProfileNameSaving.value) return;
  showProfileNameModal.value = false;
  profileNameInput.value = '';
  profileNameError.value = null;
}

async function submitProfileName(): Promise<void> {
  if (isProfileNameSaving.value) return;
  const user = authState.user.value;
  if (!user) return;
  const name = profileNameInput.value.trim();
  if (!name) {
    profileNameError.value = 'Informe um nome.';
    return;
  }
  if (name === user.name) {
    closeProfileNameDialog();
    return;
  }
  isProfileNameSaving.value = true;
  profileNameError.value = null;
  try {
    const updated = await authSession.updateProfile(name, user.picture);
    authState.updateUserProfile({
      name: updated.full_name || name,
      picture: updated.avatar_url ?? user.picture,
    });
    showProfileNameModal.value = false;
  } catch (error) {
    profileNameError.value =
      (error as { data?: { error?: string } })?.data?.error || 'Falha ao atualizar o nome.';
  } finally {
    isProfileNameSaving.value = false;
  }
}

const googleReauthError = ref<string | null>(null);
const googleReauthBusy = ref(false);

async function handleReauthorizeGoogle(
  account: NonNullable<Parameters<typeof drive.linkGoogleDrive>[0]>,
): Promise<void> {
  if (googleReauthBusy.value) return;
  googleReauthBusy.value = true;
  googleReauthError.value = null;
  try {
    await drive.linkGoogleDrive(account);
  } catch (error) {
    googleReauthError.value =
      error instanceof Error ? error.message : 'Falha ao iniciar a autorização do Google.';
  } finally {
    googleReauthBusy.value = false;
  }
}

function openSettingsModal(opener?: HTMLElement | null): void {
  settingsOpener.value = opener ?? currentFocus();
  googleReauthError.value = null;
  showSettingsModal.value = true;
  void drive.loadLinkedAccounts();
}

async function handleLinkGoogle(): Promise<void> {
  googleReauthError.value = null;
  try {
    await drive.linkGoogleDrive();
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Não foi possível iniciar o vínculo com o Google.';
    if (showSettingsModal.value) googleReauthError.value = message;
    else transferNotice.value = message;
  }
}

function hasReadyGoogleStorage(): boolean {
  return (
    drive.linkedAccounts.value.some((account) => account.status === 'ready') ||
    drive.storageTargets.value.some(
      (target) => target.provider === 'google_drive' && target.status === 'ready',
    )
  );
}

function ensureUploadDestination(): boolean {
  if (
    drive.storageProvider.value === 'local' &&
    drive.storageTargets.value.some((target) => target.provider === 'local')
  ) {
    return true;
  }
  if (hasReadyGoogleStorage()) return true;
  linkRequiredError.value = null;
  showLinkRequiredModal.value = true;
  return false;
}

function closeLinkRequiredModal(): void {
  if (linkRequiredBusy.value) return;
  showLinkRequiredModal.value = false;
  linkRequiredError.value = null;
}

async function linkGoogleFromUpload(): Promise<void> {
  linkRequiredError.value = null;
  linkRequiredBusy.value = true;
  try {
    await drive.linkGoogleDrive();
  } catch (error) {
    linkRequiredError.value =
      error instanceof Error ? error.message : 'Não foi possível iniciar o vínculo com o Google.';
  } finally {
    linkRequiredBusy.value = false;
  }
}

function openUnlinkDialog(accountId: number): void {
  unlinkTargetId.value = accountId;
  unlinkForce.value = false;
  unlinkError.value = null;
}

function closeUnlinkDialog(): void {
  if (unlinkBusy.value) return;
  unlinkTargetId.value = null;
  unlinkForce.value = false;
  unlinkError.value = null;
}

function unlinkErrorMessage(error: unknown): string {
  const code = (error as { data?: { error_code?: string } })?.data?.error_code;
  if (code === 'ACCOUNT_HAS_ACTIVE_STORAGE_MOVES') {
    return 'A conta possui transferências de armazenamento ativas. Finalize ou cancele essas transferências antes de desvincular.';
  }
  if (code === 'ACCOUNT_HAS_PENDING_UPLOADS') {
    return 'A conta possui uploads pendentes. Aguarde ou cancele os uploads antes de desvincular.';
  }
  if (code === 'ACCOUNT_HAS_PENDING_CLEANUP') {
    return 'A conta possui arquivos externos aguardando exclusão.';
  }
  return 'Não foi possível desvincular a conta.';
}

async function confirmUnlinkAccount(): Promise<void> {
  if (unlinkTargetId.value === null || unlinkBusy.value) return;
  unlinkBusy.value = true;
  unlinkError.value = null;
  try {
    await drive.unlinkGoogleAccount(unlinkTargetId.value, unlinkForce.value);
    // Close while the busy guard is released; calling it before would no-op.
    unlinkBusy.value = false;
    closeUnlinkDialog();
  } catch (error) {
    const code = (error as { data?: { error_code?: string } })?.data?.error_code;
    if (code === 'ACCOUNT_HAS_PENDING_CLEANUP' && !unlinkForce.value) {
      unlinkForce.value = true;
    } else {
      unlinkError.value = unlinkErrorMessage(error);
    }
  } finally {
    unlinkBusy.value = false;
  }
}

function openFilePicker(): void {
  if (!isUnlocked.value || !uploadInput.value) return;
  if (!ensureUploadDestination()) return;
  uploadInput.value.value = '';
  uploadInput.value.click();
}

function openFolderPicker(): void {
  if (!isUnlocked.value || !folderInput.value) return;
  if (!ensureUploadDestination()) return;
  folderInput.value.value = '';
  folderInput.value.click();
}

async function fetchPendingUploads(): Promise<PendingUploadInfo[]> {
  const client = authSession.getApiClient();
  const pageSize = 200;
  const pending: PendingUploadInfo[] = [];
  for (let offset = 0; ; offset = pending.length) {
    const page = await client.get<{ pending_uploads: PendingUploadInfo[]; has_more: boolean }>(
      `/pending-uploads?limit=${pageSize}&offset=${offset}`,
      { withCredentials: true, bypassLogout: true },
    );
    pending.push(...page.pending_uploads);
    if (!page.has_more || page.pending_uploads.length === 0) return pending;
  }
}

async function loadPendingUploads(): Promise<void> {
  if (!isUnlocked.value) return;
  try {
    for (const pending of await fetchPendingUploads()) {
      if (transfers.value.some((transfer) => transfer.uploadRef?.id === pending.id)) continue;
      if (drive.entries.value.some((entry) => entry.kind === 'file' && entry.id === pending.id)) {
        continue;
      }
      let name = 'Arquivo Desconhecido';
      try {
        name = await vaultSession.decryptMetadataName(pending.encrypted_name);
      } catch {
        // Keep the placeholder when the vault cannot decrypt the name.
      }
      const id = startTransfer('upload', name, null, {
        isRecovery: true,
        pendingData: pending,
      });
      const item = transfers.value.find((transfer) => transfer.id === id)!;
      item.control.paused = true;
      updateTransfer(id, {
        status: 'paused',
        statusMessage: 'Aguardando arquivo original...',
        progress:
          pending.total_chunks > 0
            ? Math.round((pending.uploaded_chunks_count / pending.total_chunks) * 100)
            : 0,
      });
    }
  } catch {
    // Pending upload discovery is best-effort.
  }
}

function openRecoveryPicker(item: TransferItem): void {
  if (!item.pendingData || !recoveryInput.value) return;
  recoveryTargetId.value = item.id;
  recoveryInput.value.value = '';
  recoveryInput.value.click();
}

async function runUploadAttempt(item: TransferItem, execute: () => Promise<void>): Promise<void> {
  const attempt = execute();
  uploadAttempts.set(item.id, attempt);
  try {
    await attempt;
  } finally {
    uploadAttempts.delete(item.id);
  }
}

async function onRecoveryFileSelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  const target = transfers.value.find((transfer) => transfer.id === recoveryTargetId.value);
  recoveryTargetId.value = null;
  const pending = target?.pendingData;
  if (!file || !target || !pending || target.status !== 'paused' || closingTransfers.value) return;
  await runUploadAttempt(target, () => recoverUpload(target, pending, file));
}

async function recoverUpload(
  target: TransferItem,
  pending: PendingUploadInfo,
  file: File,
): Promise<void> {
  target.control = {
    paused: false,
    aborted: false,
    cancelRequested: false,
    controller: new AbortController(),
  };
  updateTransfer(target.id, {
    status: 'processing',
    statusMessage: 'Retomando upload...',
    isRecovery: false,
  });
  try {
    await resumeUploadFile(
      pending,
      file,
      ({ loaded, total }) => updateTransferProgress(target.id, loaded, total),
      controlFor(target),
    );
    updateTransfer(target.id, {
      status: 'success',
      progress: 100,
      statusMessage: null,
      isRecovery: false,
      pendingData: null,
      uploadRef: null,
    });
    await drive.loadTree();
    await refreshStorageMetrics();
  } catch (error) {
    if (target.control.cancelRequested) {
      await finishCancelledUpload(target);
    } else if (target.control.aborted) {
      updateTransfer(target.id, { status: 'cancelled', statusMessage: 'Cancelado' });
    } else {
      updateTransfer(target.id, {
        status: 'paused',
        isRecovery: true,
        statusMessage: 'Aguardando arquivo original...',
        error: error instanceof Error ? error.message : 'Falha ao retomar o upload.',
      });
      if (isUnlocked.value) transferNotice.value = target.error;
    }
  }
}

const reservedUploadNames = new Set<string>();

async function uploadNewFile(
  file: File,
  folderId: number | null,
  provider: PendingUploadRef['provider'],
  item: TransferItem,
  batchNames: Set<string>,
): Promise<void> {
  let reservedName: string | undefined;
  try {
    if (item.uploadRef) {
      await cancelPendingUpload(item.uploadRef);
      updateTransfer(item.id, { uploadRef: null });
    }
    controlFor(item).signal?.throwIfAborted();
    const fileId = await trackOperation('drive_upload', 'private', () =>
      uploadFile(
        file,
        folderId,
        ({ loaded, total }) => updateTransferProgress(item.id, loaded, total),
        {
          ...controlFor(item),
          onUploadInitialized: (upload) => updateTransfer(item.id, { uploadRef: upload }),
        },
        provider,
        (message) => updateTransfer(item.id, { statusMessage: message }),
        async (name) => {
          const key = `${folderId ?? 'root'}:${driveNameKey(name)}`;
          if (reservedUploadNames.has(key)) {
            throw new Error('Já existe um envio com esse nome na pasta de destino.');
          }
          reservedUploadNames.add(key);
          reservedName = key;
          await drive.assertNameAvailable(name, folderId);
        },
      ),
    );
    if (reservedName !== undefined) batchNames.add(reservedName);
    if (isUnlocked.value && !item.control.aborted) {
      void drive.refreshUploadedFile(fileId).catch(() => {
        // The final batch refresh will reconcile the catalog.
      });
    }
  } finally {
    if (reservedName !== undefined && !batchNames.has(reservedName)) {
      reservedUploadNames.delete(reservedName);
    }
  }
}

async function finishUploadBatch(batchNames: Set<string>): Promise<void> {
  try {
    await drive.loadTree();
    await refreshStorageMetrics();
  } finally {
    for (const key of batchNames) reservedUploadNames.delete(key);
  }
}

async function onUploadFolder(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = '';
  if (!isUnlocked.value) return;
  if (files.length === 0) {
    workspaceNotice.value =
      'Nenhum arquivo foi recebido da pasta selecionada. Pastas vazias ou links simbólicos (symlinks) costumam ser bloqueados pelo navegador — selecione a pasta real de destino.';
    return;
  }
  if (!ensureUploadDestination()) return;

  workspaceNotice.value = null;
  let parsedFiles: ReturnType<typeof parseDirectorySources>;
  try {
    parsedFiles = parseDirectorySources(
      files.map((file) => ({
        file,
        relativePath: file.webkitRelativePath || file.name,
      })),
    );
    for (const item of parsedFiles) {
      for (const segment of item.segments) normalizeDriveName(segment);
    }
  } catch (error) {
    workspaceNotice.value = error instanceof Error ? error.message : 'Caminho de pasta inválido';
    return;
  }

  const folderIds = new Map<string, Promise<number>>();
  const batchNames = new Set<string>();
  const waitingUploads = new Set<() => void>();
  let activeUploads = 0;

  async function scheduleUpload(execute: () => Promise<void>): Promise<void> {
    if (activeUploads < FOLDER_UPLOAD_CONCURRENCY) {
      activeUploads += 1;
    } else {
      await new Promise<void>((resolve) => waitingUploads.add(resolve));
    }
    try {
      await execute();
    } finally {
      const nextUpload = waitingUploads.values().next().value;
      if (nextUpload) {
        waitingUploads.delete(nextUpload);
        nextUpload();
      } else {
        activeUploads -= 1;
      }
    }
  }

  const rootParent = drive.currentFolderId.value;
  const provider = drive.storageProvider.value;
  const rootFolder = parsedFiles[0]?.segments[0] || 'Pasta';
  const groupId = startTransferGroup(`Pasta ${rootFolder}`, true);
  const batch = parsedFiles.map(({ file, segments }) => {
    const id = startTransfer('upload', segments.join('/'), groupId, {
      initialStatus: 'pending',
      uploadFolderId: rootParent,
    });
    return { file, segments, id };
  });
  await Promise.all(
    batch.map(async ({ file, segments, id }) => {
      const directories = segments.slice(0, -1);
      const item = transferById.value.get(id);
      if (!item) return;
      const executeFolderUpload = async (refreshTreeAfter: boolean): Promise<void> => {
        const names = refreshTreeAfter ? new Set<string>() : batchNames;
        const control = controlFor(item);
        try {
          await waitWhilePaused(control);
          updateTransfer(id, { status: 'processing', statusMessage: null });
          let parentId = rootParent;
          let pathKey = '';
          for (const directory of directories) {
            const key = pathKey ? `${pathKey}/${directory}` : directory;
            let folderId = folderIds.get(key);
            if (!folderId) {
              folderId = drive.createFolder(directory, parentId).catch((error: unknown) => {
                folderIds.delete(key);
                throw error;
              });
              folderIds.set(key, folderId);
            }
            parentId = await folderId;
            pathKey = key;
            await waitWhilePaused(control);
          }
          updateTransfer(id, { uploadFolderId: parentId });
          await uploadNewFile(file, parentId, provider, item, names);
          updateTransfer(id, {
            status: 'success',
            progress: 100,
            statusMessage: null,
            uploadRef: null,
          });
          if (refreshTreeAfter) {
            await finishUploadBatch(names);
          }
        } catch (error) {
          if (item.control.cancelRequested) {
            await finishCancelledUpload(item);
          } else if (item.control.aborted) {
            updateTransfer(id, { status: 'cancelled', statusMessage: 'Cancelado' });
          } else {
            const message = error instanceof Error ? error.message : 'Erro ao importar pasta.';
            updateTransfer(id, { status: 'error', error: message });
            workspaceNotice.value ??= `Falha ao importar a pasta: ${message}`;
          }
        }
      };
      const queueUpload = (retry: boolean) => {
        const queuedControl = item.control;
        return scheduleUpload(async () => {
          if (
            item.control !== queuedControl ||
            queuedControl.aborted ||
            !transferById.value.has(id)
          )
            return;
          await runUploadAttempt(item, () => executeFolderUpload(retry));
        });
      };
      item.retryAction = () => {
        updateTransfer(id, { status: 'pending' });
        return queueUpload(true);
      };
      await queueUpload(false);
    }),
  );
  await finishUploadBatch(batchNames);
}

async function onUploadFiles(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = '';
  if (files.length === 0 || !isUnlocked.value) return;
  if (!ensureUploadDestination()) return;

  transferNotice.value = null;
  const folderId = drive.currentFolderId.value;
  const provider = drive.storageProvider.value;
  const groupId = null;
  const batchNames = new Set<string>();
  const batch = files.map((file) => ({
    file,
    id: startTransfer('upload', file.name, groupId, {
      initialStatus: 'pending',
      uploadFolderId: folderId,
    }),
  }));
  for (const { file, id } of batch) {
    const item = transfers.value.find((transfer) => transfer.id === id);
    if (!item) continue;
    const executeFileUpload = async (refreshTreeAfter: boolean): Promise<void> => {
      if (item.control.aborted) {
        updateTransfer(id, { status: 'cancelled', statusMessage: 'Cancelado' });
        return;
      }
      updateTransfer(id, { status: 'processing', statusMessage: null });
      try {
        await uploadNewFile(file, folderId, provider, item, batchNames);
        updateTransfer(id, {
          status: 'success',
          progress: 100,
          statusMessage: null,
          uploadRef: null,
        });
        if (refreshTreeAfter) {
          await finishUploadBatch(batchNames);
        }
      } catch (error) {
        if (item.control.cancelRequested) {
          await finishCancelledUpload(item);
        } else if (item.control.aborted) {
          updateTransfer(id, { status: 'cancelled', statusMessage: 'Cancelado' });
        } else {
          const message = error instanceof Error ? error.message : 'Erro ao enviar.';
          updateTransfer(id, { status: 'error', error: message });
          transferNotice.value ??= `${file.name}: ${message}`;
        }
      }
    };
    item.retryAction = () => runUploadAttempt(item, () => executeFileUpload(true));
    await runUploadAttempt(item, () => executeFileUpload(false));
  }
  await finishUploadBatch(batchNames);
}

// New folder / folder properties state
const showNewFolderModal = ref(false);
const editingFolderTarget = ref<DriveEntry | null>(null);
const newFolderOpener = ref<HTMLElement | null>(null);
const newFolderName = ref('');
const newFolderIcon = ref('');
const newFolderError = ref<string | null>(null);
const isCreatingFolder = ref(false);

type ActionDialogKind = 'rename' | 'restore-rename' | 'trash' | 'permanent-delete';
const showActionDialog = ref(false);
const showBulkDeleteModal = ref(false);
const bulkDeleteEntries = ref<DriveEntry[]>([]);
const bulkDeletePermanent = ref(false);
const isBulkDeleting = ref(false);
const bulkDeleteError = ref<string | null>(null);
const actionDialogKind = ref<ActionDialogKind>('rename');
const actionDialogEntry = ref<DriveEntry | null>(null);
const actionDialogName = ref('');
const newFolderDialog = ref<HTMLElement | null>(null);
const entryActionDialog = ref<HTMLElement | null>(null);
const bulkDeleteDialog = ref<HTMLElement | null>(null);
const emptyTrashDialog = ref<HTMLElement | null>(null);
const unlinkDialog = ref<HTMLElement | null>(null);
useDialogFocus(newFolderDialog, { getOpener: () => newFolderOpener.value });
useDialogFocus(entryActionDialog, { onEscape: closeActionDialog, inertBackground: true });
useDialogFocus(bulkDeleteDialog, { onEscape: closeBulkDeleteModal, inertBackground: true });
useDialogFocus(emptyTrashDialog, { onEscape: closeEmptyTrashModal, inertBackground: true });
useDialogFocus(unlinkDialog, { onEscape: closeUnlinkDialog });

const actionDialogInput = ref<HTMLInputElement | null>(null);
const actionDialogHasName = computed(
  () => actionDialogKind.value === 'rename' || actionDialogKind.value === 'restore-rename',
);
const actionDialogError = ref<string | null>(null);
const isActionDialogBusy = ref(false);

const actionDialogTitle = computed(() => {
  switch (actionDialogKind.value) {
    case 'rename':
      return 'Renomear';
    case 'restore-rename':
      return 'Restaurar com outro nome';
    case 'trash':
      return 'Mover para a lixeira?';
    default:
      return 'Excluir permanentemente?';
  }
});

const actionDialogMessage = computed(() => {
  const entry = actionDialogEntry.value;
  if (!entry) return '';
  const name =
    entry.decryptedName || (entry.kind === 'folder' ? 'Pasta protegida' : 'Arquivo protegido');
  if (actionDialogKind.value === 'restore-rename') {
    return 'Já existe um item com esse nome no destino. Escolha outro nome para preservar os dois.';
  }
  if (actionDialogKind.value === 'trash') {
    if (entry.kind === 'file' && entry.storageProvider === 'google_drive') {
      return `Mover "${name}" para a Lixeira? O item está armazenado no Google Drive e sairá dessa unidade.`;
    }
    return `Tem certeza de que deseja mover "${name}" para a lixeira?`;
  }
  if (actionDialogKind.value === 'permanent-delete') {
    return `O item "${name}" será excluído permanentemente. Não é possível desfazer essa ação.`;
  }
  return '';
});

const actionDialogConfirmText = computed(() => {
  switch (actionDialogKind.value) {
    case 'trash':
      return 'Mover para a lixeira';
    case 'restore-rename':
      return 'Restaurar';
    case 'permanent-delete':
      return 'Excluir permanentemente';
    default:
      return 'OK';
  }
});

const actionDialogIsDanger = computed(() => actionDialogKind.value === 'permanent-delete');

const showEmptyTrashModal = ref(false);
const isEmptyingTrash = ref(false);
const emptyTrashError = ref<string | null>(null);
const trashUndoEntry = ref<DriveEntry | null>(null);
const trashUndoButton = ref<HTMLButtonElement | null>(null);
let trashUndoTimer: ReturnType<typeof setTimeout> | null = null;

const movePicker = ref<{ entries: DriveEntry[]; busy: boolean; error: string | null } | null>(null);
const showBatchRename = ref(false);
const bulkRenameEntries = ref<DriveEntry[]>([]);

const moveExcludedIds = computed(() => {
  const excluded = new Set(
    (movePicker.value?.entries ?? [])
      .filter((entry) => entry.kind === 'folder')
      .map((entry) => entry.id),
  );
  if (excluded.size === 0) return excluded;
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of drive.entries.value) {
      if (
        candidate.kind === 'folder' &&
        candidate.parentId !== null &&
        excluded.has(candidate.parentId) &&
        !excluded.has(candidate.id)
      ) {
        excluded.add(candidate.id);
        changed = true;
      }
    }
  }
  return excluded;
});

const sharedMoveOrigin = computed(() => {
  const entries = movePicker.value?.entries ?? [];
  const parentId = entries[0]?.parentId;
  return entries.every((entry) => entry.parentId === parentId) ? parentId : undefined;
});

function clearTrashUndo(): void {
  if (trashUndoTimer !== null) {
    clearTimeout(trashUndoTimer);
    trashUndoTimer = null;
  }
  trashUndoEntry.value = null;
}

function showTrashUndo(entry: DriveEntry): void {
  clearTrashUndo();
  trashUndoEntry.value = entry;
  scheduleTrashUndoExpiry();
}

function scheduleTrashUndoExpiry(): void {
  if (!trashUndoEntry.value || trashUndoTimer !== null) return;
  trashUndoTimer = setTimeout(() => {
    trashUndoEntry.value = null;
    trashUndoTimer = null;
  }, 8000);
}

function pauseTrashUndoExpiry(): void {
  if (trashUndoTimer === null) return;
  clearTimeout(trashUndoTimer);
  trashUndoTimer = null;
}

async function undoTrash(): Promise<void> {
  const entry = trashUndoEntry.value;
  clearTrashUndo();
  if (!entry) return;
  await handleRestore(entry);
}

// Change phrase settings state
const showSettingsModal = ref(false);
const settingsOpener = shallowRef<HTMLElement | null>(null);
const showLinkRequiredModal = ref(false);
const linkRequiredBusy = ref(false);
const linkRequiredError = ref<string | null>(null);
const showProfileNameModal = ref(false);
const profileNameInput = ref('');
const profileNameError = ref<string | null>(null);
const isProfileNameSaving = ref(false);
const unlinkTargetId = ref<number | null>(null);
const unlinkForce = ref(false);
const unlinkBusy = ref(false);
const unlinkError = ref<string | null>(null);
const oldPhrase = ref('');
const newPhrase = ref('');
const confirmNewPhrase = ref('');
const changePhraseError = ref<string | null>(null);
const changePhraseSuccess = ref<string | null>(null);
const changePhraseWarning = ref<string | null>(null);
const isChangingPhrase = ref(false);
let committedNewPhrase = '';

function cleanupForms(): void {
  oldPhrase.value = '';
  newPhrase.value = '';
  confirmNewPhrase.value = '';
  committedNewPhrase = '';
}

async function openDriveFromRoute(): Promise<void> {
  await trackOperation(
    'drive_open',
    'private',
    async () => {
      let routeApplied = false;
      const ready = async () => {
        if (routeApplied) return;
        routeApplied = true;
        routeStateReady = true;
        const currentPath = route.path;
        if (applyPubshareRoute(currentPath)) return;
        if (applyComputerRoute(currentPath)) return;
        if (currentPath === '/drive/trash') {
          handleViewChange('trash');
          return;
        }
        await applyFolderFromRoute();
      };
      await trackOperation(
        'drive_catalog',
        'private',
        () => drive.loadTree({ folderId: folderIdFromRoute(), ready }),
        () => !drive.error.value,
      );
      await ready();
    },
    () => !drive.error.value,
  );
}

async function refreshStorageMetrics(): Promise<void> {
  await Promise.all([
    drive.loadQuota(),
    drive.loadStorageTargets(),
    computer.loadTargets({ force: true }),
  ]);
}

function refreshDriveDetails(): Promise<void> {
  void loadPendingUploads();
  void drive.loadQuota();
  void drive.loadLinkedAccounts();
  void drive.loadTrashRetention();
  return drive.loadStorageTargets();
}

function onBrowserPopState(): void {
  closeNewFolderModal();
  if (pdfPreviewHistory.value) {
    pdfPreviewHistory.value = false;
    previewEntry.value = null;
  }
  const pathname = window.location.pathname;
  if (pathname === '/pubshare' || pathname.startsWith('/pubshare/')) {
    if (!appConfig.pubshareEnabled) {
      showPubshareView.value = false;
      void router.replace('/drive/home');
      return;
    }
    showComputerView.value = false;
    showKasumiView.value = false;
    showPubshareView.value = true;
    void nextTick(() => embeddedPubshareRef.value?.applyExternalPath?.(pathname));
    return;
  }
  if (pathname === '/kasumi' || pathname.startsWith('/kasumi/')) {
    showComputerView.value = false;
    showPubshareView.value = false;
    showKasumiView.value = true;
    void nextTick(() => embeddedKasumiRef.value?.applyExternalPath?.(pathname));
    return;
  }
  if (pathname === '/drive/trash') {
    showComputerView.value = false;
    showPubshareView.value = false;
    showKasumiView.value = false;
    drive.resetToRoot();
    void drive.setViewMode('trash');
    return;
  }
  if (pathname === '/drive/home' || pathname.startsWith('/drive/home/')) {
    showPubshareView.value = false;
    showKasumiView.value = false;
    showComputerView.value = false;
    if (drive.viewMode.value === 'trash') void drive.setViewMode('drive');
  }
}

let focusRefresh: Promise<void> | null = null;

function refreshCatalogOnFocus(): void {
  if (
    document.visibilityState === 'hidden' ||
    !isUnlocked.value ||
    !routeStateReady ||
    preparingUnlock.value ||
    drive.isLoading.value ||
    focusRefresh ||
    showKasumiView.value ||
    showPubshareView.value
  )
    return;
  focusRefresh = (async () => {
    await drive.loadTree({ silent: true });
    if (!isUnlocked.value) return;
    if (drive.error.value) {
      workspaceNotice.value ??= 'Não foi possível atualizar a lista de arquivos.';
      return;
    }
    if (drive.viewMode.value === 'trash') await drive.loadTrash({ silent: true });
    if (showComputerView.value) await computer.refresh({ silent: true });
  })()
    .catch(() => {
      if (isUnlocked.value)
        workspaceNotice.value ??= 'Não foi possível atualizar a lista de arquivos.';
    })
    .finally(() => {
      focusRefresh = null;
    });
}

onMounted(() => {
  window.addEventListener('keydown', onGlobalDialogKeydown);
  window.addEventListener('popstate', onBrowserPopState);
  window.addEventListener('focus', refreshCatalogOnFocus);
  document.addEventListener('visibilitychange', refreshCatalogOnFocus);
  void drive.loadPinnedFolders();
  void openDriveFromRoute().then(async () => {
    await refreshDriveDetails();
    await moveEngine.loadActive(drive.storageTargets.value, drive.entries.value);
  });
});

function openUnlockModal(opener?: HTMLElement): void {
  unlockOpener.value = opener ?? currentFocus();
  showUnlockModal.value = true;
}

function closeUnlockModal(): void {
  showUnlockModal.value = false;
}

async function handleUnlocked(): Promise<void> {
  let waiting = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const prepare = async () => {
    await openDriveFromRoute();
    if (!isUnlocked.value) return;
    if (drive.viewMode.value === 'trash') {
      await drive.loadTrash();
      if (!isUnlocked.value) return;
    }
    void refreshDriveDetails();
    void moveEngine.loadActive(drive.storageTargets.value, drive.entries.value);
    if (showComputerView.value) {
      void computer.refresh();
      return;
    }
    await nextTick();
    if (waiting && preparingUnlock.value) await driveFileList.value?.prepareInitialThumbnails();
  };

  try {
    await Promise.race([
      prepare(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, UNLOCK_REQUEST_DEADLINE_MS);
      }),
    ]);
  } finally {
    waiting = false;
    if (timer !== undefined) clearTimeout(timer);
  }
}

function openNewFolderModal(): void {
  editingFolderTarget.value = null;
  newFolderOpener.value = null;
  newFolderName.value = '';
  newFolderIcon.value = '';
  newFolderError.value = null;
  isCreatingFolder.value = false;
  showNewFolderModal.value = true;
}

function openFolderPropertiesModal(entry: DriveEntry, opener?: HTMLElement): void {
  if (entry.kind !== 'folder') return;
  editingFolderTarget.value = entry;
  newFolderOpener.value = opener ?? null;
  newFolderName.value = entry.decryptedName ?? entry.encryptedName;
  newFolderIcon.value = entry.folderIcon ?? '';
  newFolderError.value = null;
  isCreatingFolder.value = false;
  showNewFolderModal.value = true;
}

function closeNewFolderModal(): void {
  if (isCreatingFolder.value) return;
  showNewFolderModal.value = false;
  editingFolderTarget.value = null;
  newFolderOpener.value = null;
  newFolderName.value = '';
  newFolderIcon.value = '';
  newFolderError.value = null;
}

function bulkActionError(error: unknown): string {
  const status = (error as { status?: number })?.status;
  if (status === 409) return 'Já existe um item com esse nome na pasta de destino.';
  const data = (error as { data?: { error?: string } })?.data;
  if (data?.error) return data.error;
  const message = error instanceof Error ? error.message : '';
  if (message === 'Drive trancado') return 'Desbloqueie o drive para continuar.';
  return message || 'Não foi possível concluir a operação.';
}

function openBulkMove(entries: DriveEntry[], opener?: HTMLElement): void {
  if (entries.length === 0) return;
  folderMoveOpener.value = opener ?? currentFocus();
  movePicker.value = { entries: [...entries], busy: false, error: null };
}

function openBatchRename(entries: DriveEntry[], opener?: HTMLElement): void {
  if (entries.length === 0) return;
  batchRenameOpener.value = opener ?? currentFocus();
  bulkRenameEntries.value = [...entries];
  showBatchRename.value = true;
}

function closeBatchRename(): void {
  showBatchRename.value = false;
  bulkRenameEntries.value = [];
}

async function handleBatchRename(
  entries: Array<{ entry: DriveEntry; name: string }>,
): Promise<void> {
  showBatchRename.value = false;
  bulkRenameEntries.value = [];
  if (entries.length === 0) return;
  try {
    await drive.renameEntries(entries);
    drive.clearSelection();
  } catch (error) {
    alert(bulkActionError(error));
  }
}

function openMoveDialog(entry: DriveEntry, opener?: HTMLElement): void {
  openBulkMove([entry], opener);
}

function closeMovePicker(): void {
  if (!movePicker.value?.busy) movePicker.value = null;
}

function clearMoveError(): void {
  if (movePicker.value) movePicker.value.error = null;
}

async function handleMoveConfirm(targetFolderId: number | null): Promise<void> {
  const picker = movePicker.value;
  if (!picker || picker.busy) return;
  if (picker.entries.every((entry) => entry.parentId === targetFolderId)) {
    picker.error = 'Os itens já estão nesta pasta. Escolha outro destino.';
    return;
  }
  picker.busy = true;
  picker.error = null;
  try {
    await drive.moveEntries(picker.entries, targetFolderId);
    if (movePicker.value === picker) {
      if (picker.entries.length > 1) drive.clearSelection();
      movePicker.value = null;
    }
  } catch (error: unknown) {
    picker.error = error instanceof Error ? error.message : 'Não foi possível mover o item.';
  } finally {
    picker.busy = false;
  }
}

function openActionDialog(kind: ActionDialogKind, entry: DriveEntry): void {
  actionDialogKind.value = kind;
  actionDialogEntry.value = entry;
  actionDialogName.value = actionDialogHasName.value ? (entry.decryptedName ?? '') : '';
  actionDialogError.value = null;
  isActionDialogBusy.value = false;
  showActionDialog.value = true;
}

async function handleBulkDownload(entries: DriveEntry[]): Promise<void> {
  const selected = entries.filter((entry) => entry.id > 0 && !entry.isHidden);
  if (!isUnlocked.value || selected.length === 0) return;
  transferNotice.value = null;
  await runDownloadTransfer(
    'Seleção.zip',
    async (progress, control) => {
      await assertFoldersHaveNoPendingUploads(selected);
      await downloadSelection(selected, drive.entries.value, progress, control);
    },
    true,
  );
}

async function handleBulkRestore(entries: DriveEntry[]): Promise<void> {
  if (entries.length === 0) return;
  try {
    await drive.restoreEntries(entries);
    clearTrashUndoFor(entries);
    drive.clearSelection();
    void refreshStorageMetrics();
  } catch (error) {
    alert(error instanceof Error ? error.message : 'Não foi possível restaurar os itens.');
  }
}

function clearTrashUndoFor(entries: readonly DriveEntry[]): void {
  const undo = trashUndoEntry.value;
  if (undo && entries.some((entry) => entry.kind === undo.kind && entry.id === undo.id))
    clearTrashUndo();
}

const BULK_DELETE_LIMIT = 100;

function openBulkDelete(entries: DriveEntry[], permanent = false): void {
  if (entries.length === 0) return;
  const fileCount = entries.filter((entry) => entry.kind === 'file').length;
  if (fileCount > BULK_DELETE_LIMIT || entries.length - fileCount > BULK_DELETE_LIMIT) {
    workspaceNotice.value = `A exclusão aceita até ${BULK_DELETE_LIMIT} arquivos e ${BULK_DELETE_LIMIT} pastas por vez. Reduza a seleção e tente novamente.`;
    return;
  }
  workspaceNotice.value = null;
  bulkDeleteEntries.value = [...entries];
  bulkDeletePermanent.value = permanent;
  bulkDeleteError.value = null;
  showBulkDeleteModal.value = true;
}

function closeBulkDeleteModal(): void {
  if (isBulkDeleting.value) return;
  showBulkDeleteModal.value = false;
  bulkDeleteEntries.value = [];
  bulkDeleteError.value = null;
}

function focusAfterDeletion(deleted: readonly DriveEntry[]): () => Promise<void> {
  const folder = drive.currentFolderId.value;
  const view = drive.viewMode.value;
  const listItems = () =>
    Array.from(
      workspaceRoot.value?.querySelectorAll<HTMLElement>(
        '.file-list-container [data-item-key][tabindex="0"]',
      ) ?? [],
    );
  const removed = new Set(deleted.map(({ kind, id }) => getEntryKey(kind, id)));
  const start = Math.max(
    0,
    listItems().findIndex((element) => removed.has(element.dataset['itemKey'] ?? '')),
  );
  return async () => {
    await nextTick();
    if (
      !isUnlocked.value ||
      view !== drive.viewMode.value ||
      folder !== drive.currentFolderId.value ||
      showComputerView.value ||
      showKasumiView.value ||
      showPubshareView.value
    )
      return;
    const remaining = listItems().filter(
      (element) => !removed.has(element.dataset['itemKey'] ?? ''),
    );
    const next = remaining[Math.min(start, remaining.length - 1)];
    (next ?? workspaceRoot.value?.querySelector<HTMLElement>('.avatar-btn'))?.focus();
  };
}

async function confirmBulkDelete(): Promise<void> {
  if (isBulkDeleting.value) return;
  const entries = [...bulkDeleteEntries.value];
  if (entries.length === 0) return;
  const restoreFocus = focusAfterDeletion(entries);
  isBulkDeleting.value = true;
  bulkDeleteError.value = null;
  try {
    if (bulkDeletePermanent.value) await drive.permanentDeleteEntries(entries);
    else {
      await assertFoldersHaveNoPendingUploads(entries);
      await drive.trashSelectedEntries(entries);
    }
    if (bulkDeletePermanent.value) clearTrashUndoFor(entries);
    void refreshStorageMetrics();
    drive.clearSelection();
    showBulkDeleteModal.value = false;
    bulkDeleteEntries.value = [];
    await restoreFocus();
  } catch (error) {
    bulkDeleteError.value =
      error instanceof Error ? error.message : 'Não foi possível concluir a operação.';
  } finally {
    isBulkDeleting.value = false;
  }
}

function openRenameDialog(entry: DriveEntry): void {
  openActionDialog('rename', entry);
}

function openTrashDialog(entry: DriveEntry): void {
  openActionDialog('trash', entry);
}

function openPermanentDeleteDialog(entry: DriveEntry): void {
  openActionDialog('permanent-delete', entry);
}

function closeActionDialog(): void {
  if (isActionDialogBusy.value) return;
  showActionDialog.value = false;
  actionDialogEntry.value = null;
  actionDialogName.value = '';
  actionDialogError.value = null;
}

async function submitActionDialog(event?: MouseEvent | KeyboardEvent): Promise<void> {
  const entry = actionDialogEntry.value;
  if (!entry || isActionDialogBusy.value) return;

  if (actionDialogHasName.value) {
    const name = actionDialogName.value.trim();
    if (!name) {
      actionDialogError.value = 'Digite o novo nome.';
      actionDialogInput.value?.focus();
      return;
    }
    if (name.includes('/') || name.includes('\\')) {
      actionDialogError.value = 'O nome não pode conter barras (/ ou \\).';
      return;
    }
  }

  isActionDialogBusy.value = true;
  actionDialogError.value = null;
  const restoreFocus = actionDialogHasName.value ? null : focusAfterDeletion([entry]);
  try {
    if (actionDialogKind.value === 'rename') {
      await drive.renameEntry(entry, actionDialogName.value);
    } else if (actionDialogKind.value === 'restore-rename') {
      const returnsToRoot = restoreFolderGoesToRoot(entry);
      await drive.restoreEntry(entry, actionDialogName.value);
      clearTrashUndoFor([entry]);
      if (returnsToRoot) showRestoreToRootNotice();
      void refreshStorageMetrics();
    } else if (actionDialogKind.value === 'trash') {
      await assertFoldersHaveNoPendingUploads([entry]);
      await drive.trashEntry(entry);
      showTrashUndo(entry);
    } else {
      await drive.permanentDeleteEntry(entry);
      clearTrashUndoFor([entry]);
    }
    if (!actionDialogHasName.value) void refreshStorageMetrics();
    showActionDialog.value = false;
    actionDialogEntry.value = null;
    await restoreFocus?.();
    if (
      actionDialogKind.value === 'trash' &&
      (event instanceof KeyboardEvent || (event?.isTrusted && event.detail === 0))
    ) {
      await nextTick();
      trashUndoButton.value?.focus();
    }
  } catch (err: unknown) {
    const code = err instanceof ApiError ? (err.data as { code?: string } | null)?.code : null;
    if (code === 'FILE_ALREADY_TRASHED') {
      workspaceNotice.value = 'Este arquivo já está na Lixeira.';
      showActionDialog.value = false;
      actionDialogEntry.value = null;
      await drive.loadTree();
      await restoreFocus?.();
      return;
    }

    actionDialogError.value =
      err instanceof Error ? err.message : 'Não foi possível concluir a operação.';
  } finally {
    isActionDialogBusy.value = false;
  }
}

function restoreFolderGoesToRoot(entry: DriveEntry): boolean {
  return (
    entry.kind === 'folder' &&
    entry.parentId !== null &&
    drive.trashEntries.value.some((item) => item.kind === 'folder' && item.id === entry.parentId)
  );
}

function showRestoreToRootNotice(): void {
  workspaceNotice.value =
    'A pasta foi restaurada na raiz do Meu Drive porque a pasta original está na Lixeira.';
}

async function handleRestore(entry: DriveEntry): Promise<void> {
  workspaceNotice.value = null;
  const returnsToRoot = restoreFolderGoesToRoot(entry);
  try {
    await drive.restoreEntry(entry);
    clearTrashUndoFor([entry]);
    if (returnsToRoot) showRestoreToRootNotice();
    void refreshStorageMetrics();
  } catch (error) {
    const code =
      error instanceof ApiError ? (error.data as { code?: string } | null)?.code : undefined;
    if (
      error instanceof ApiError &&
      error.status === 409 &&
      code !== 'RESTORE_PARENT_UNAVAILABLE' &&
      isUnlocked.value
    ) {
      openActionDialog('restore-rename', entry);
      void nextTick(() => actionDialogInput.value?.select());
      return;
    }
    workspaceNotice.value =
      error instanceof Error ? error.message : 'Não foi possível restaurar o item.';
  }
}

function handleEmptyTrash(): void {
  emptyTrashError.value = null;
  showEmptyTrashModal.value = true;
}

function closeEmptyTrashModal(): void {
  if (isEmptyingTrash.value) return;
  showEmptyTrashModal.value = false;
  emptyTrashError.value = null;
}

async function confirmEmptyTrash(): Promise<void> {
  if (isEmptyingTrash.value) return;
  isEmptyingTrash.value = true;
  emptyTrashError.value = null;
  try {
    await drive.emptyTrash();
    clearTrashUndo();
    void refreshStorageMetrics();
    showEmptyTrashModal.value = false;
  } catch (error) {
    emptyTrashError.value =
      error instanceof Error ? error.message : 'Não foi possível esvaziar a lixeira.';
  } finally {
    isEmptyingTrash.value = false;
  }
}

let dialogMouseDownInside = false;

function onDialogBackdropMouseDown(event: MouseEvent): void {
  dialogMouseDownInside = event.target !== event.currentTarget;
}

function handleDialogBackdropClick(closeFn: () => void): void {
  if (!dialogMouseDownInside) closeFn();
  dialogMouseDownInside = false;
}

function onGlobalDialogKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented) return;
  if (
    trashUndoEntry.value &&
    isUnlocked.value &&
    !showComputerView.value &&
    !showPubshareView.value &&
    !showKasumiView.value &&
    (event.ctrlKey || event.metaKey) &&
    !event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === 'z' &&
    !(
      event.target instanceof Element &&
      event.target.closest('input, textarea, select, [contenteditable]')
    ) &&
    !document.querySelector('[aria-modal="true"]')
  ) {
    event.preventDefault();
    void undoTrash();
    return;
  }
  if (event.key === 'Escape') {
    if (showLinkRequiredModal.value) {
      event.preventDefault();
      closeLinkRequiredModal();
      return;
    }
    if (unlinkTargetId.value !== null) {
      event.preventDefault();
      closeUnlinkDialog();
      return;
    }
    if (showProfileNameModal.value) {
      event.preventDefault();
      closeProfileNameDialog();
      return;
    }
    if (showEmptyTrashModal.value) {
      event.preventDefault();
      closeEmptyTrashModal();
      return;
    }
    if (showBulkDeleteModal.value) {
      event.preventDefault();
      closeBulkDeleteModal();
      return;
    }
    if (showActionDialog.value) {
      event.preventDefault();
      closeActionDialog();
      return;
    }
    if (showNewFolderModal.value) {
      event.preventDefault();
      closeNewFolderModal();
    }
    return;
  }

  if (event.key !== 'Enter') return;
  if ((event.target as HTMLElement | null)?.closest?.('button, a, [role="button"]')) return;

  if (unlinkTargetId.value !== null) {
    event.preventDefault();
    void confirmUnlinkAccount();
    return;
  }
  if (showProfileNameModal.value) {
    event.preventDefault();
    void submitProfileName();
    return;
  }
  if (showEmptyTrashModal.value) {
    event.preventDefault();
    void confirmEmptyTrash();
    return;
  }
  if (showBulkDeleteModal.value) {
    event.preventDefault();
    void confirmBulkDelete();
    return;
  }
  if (showActionDialog.value) {
    event.preventDefault();
    void submitActionDialog(event);
    return;
  }
  if (showNewFolderModal.value) {
    event.preventDefault();
    void submitNewFolder();
  }
}

async function submitNewFolder(): Promise<void> {
  if (isCreatingFolder.value) return;
  const name = newFolderName.value;
  if (!name || name.trim().length === 0) {
    newFolderError.value = 'Digite o nome da pasta.';
    return;
  }
  if (name.includes('/') || name.includes('\\')) {
    newFolderError.value = 'O nome não pode conter barras (/ ou \\).';
    return;
  }
  isCreatingFolder.value = true;
  newFolderError.value = null;
  try {
    const selectedIcon = newFolderIcon.value.trim();
    if (editingFolderTarget.value) {
      if (drive.updateFolderProperties) {
        await drive.updateFolderProperties(editingFolderTarget.value, name, selectedIcon || null);
      } else {
        await drive.renameEntry(editingFolderTarget.value, name);
      }
      editingFolderTarget.value = null;
      newFolderOpener.value = null;
    } else if (selectedIcon) {
      await drive.createFolder(name, undefined, selectedIcon);
    } else {
      await drive.createFolder(name);
    }
    showNewFolderModal.value = false;
    newFolderName.value = '';
    newFolderIcon.value = '';
  } catch (err: unknown) {
    newFolderError.value =
      err instanceof Error
        ? err.message
        : editingFolderTarget.value
          ? 'Falha ao salvar propriedades da pasta.'
          : 'Falha ao criar pasta.';
  } finally {
    isCreatingFolder.value = false;
  }
}

function abortAndClearTransfers(): void {
  folderStorageMove?.abort();
  for (const item of transfers.value) {
    if (!isTerminalStatus(item.status)) {
      item.control.aborted = true;
      item.control.controller.abort();
    }
  }
  transfers.value = [];
  transferGroups.value = [];
  transfersClosed.value = true;
}

function resetUnlockedUiState(): void {
  if (embeddedKasumiRef.value) embeddedKasumiRef.value.lock();
  else void deploymentManifest.lockKasumiVault?.();
  workspaceNotice.value = null;
  drive.setSearchQuery('');
  transferNotice.value = null;
  previewOpener.value = null;
  unlockOpener.value = null;
  settingsOpener.value = null;
  closePreview();
  shareEntry.value = null;
  showSettingsModal.value = false;
  showUnlockModal.value = false;
  showNewFolderModal.value = false;
  showActionDialog.value = false;
  actionDialogEntry.value = null;
  actionDialogName.value = '';
  actionDialogError.value = null;
  showBatchRename.value = false;
  bulkRenameEntries.value = [];
  movePicker.value = null;
  moveSelection.value = [];
  storageMoveBusy.value = false;
  storageMoveFeedback.value = null;
  showBulkDeleteModal.value = false;
  bulkDeleteEntries.value = [];
  bulkDeleteError.value = null;
  showEmptyTrashModal.value = false;
  emptyTrashError.value = null;
  showProfileNameModal.value = false;
  profileNameInput.value = '';
  profileNameError.value = null;
  unlinkTargetId.value = null;
  unlinkForce.value = false;
  unlinkError.value = null;
  clearTrashUndo();
  clearDraggedDriveEntries();
  abortAndClearTransfers();
  cleanupForms();
}

watch(
  () => isUnlocked.value,
  (unlocked, wasUnlocked) => {
    moveEngine.setLocked(!unlocked);
    if (!unlocked && wasUnlocked) {
      moveLockNotice.value =
        storageMoveBusy.value ||
        Boolean(folderStorageMove) ||
        moveEngine.jobs.value.some((job) =>
          ['prepared', 'transferring', 'target_uploaded', 'paused'].includes(job.status),
        );
    }
  },
  { immediate: true, flush: 'sync' },
);

watch(
  () => isUnlocked.value,
  (unlocked) => {
    if (!unlocked) resetUnlockedUiState();
  },
);

async function handlePinnedFolder(folderId: number): Promise<void> {
  if (!isUnlocked.value) return;
  if (showComputerView.value && computer.selectedTarget.value !== null) {
    const folder = computer.files.value.find(
      (entry) => entry.kind === 'folder' && entry.id === folderId,
    );
    if (folder) await computer.openFolder(folder);
    return;
  }
  handleViewChange('drive');
  await drive.navigateTo(folderId);
}

onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalDialogKeydown);
  window.removeEventListener('popstate', onBrowserPopState);
  window.removeEventListener('focus', refreshCatalogOnFocus);
  document.removeEventListener('visibilitychange', refreshCatalogOnFocus);
  clearTrashUndo();
  abortAndClearTransfers();
  cleanupForms();
});

function doLock(): void {
  vaultSession.lockVault();
  resetUnlockedUiState();
}

function closeSettings(): void {
  if (isChangingPhrase.value || changePhraseWarning.value) return;
  showSettingsModal.value = false;
  oldPhrase.value = '';
  newPhrase.value = '';
  confirmNewPhrase.value = '';
  committedNewPhrase = '';
  changePhraseError.value = null;
  changePhraseSuccess.value = null;
  changePhraseWarning.value = null;
}

function doLogoutGlobalFromSettings(): void {
  showSettingsModal.value = false;
  void doLogoutGlobal();
}

function tryDownloadRecovery(): boolean {
  try {
    downloadSecurityPhraseRecoveryFile(committedNewPhrase, {
      email: authState.user.value?.email,
      vaultVerification: vaultSession.vaultVerification?.value,
    });
    return true;
  } catch {
    changePhraseWarning.value =
      'Não foi possível baixar o novo arquivo de recuperação. O arquivo anterior não é mais válido. Guarde sua nova Frase de Segurança em local seguro antes de continuar para não perder o acesso ao cofre.';
    return false;
  }
}

async function doChangePhrase(): Promise<void> {
  changePhraseError.value = null;
  changePhraseSuccess.value = null;
  changePhraseWarning.value = null;

  if (!oldPhrase.value) {
    changePhraseError.value = 'Digite a frase de segurança atual.';
    return;
  }
  if (!newPhrase.value || newPhrase.value.length < 8) {
    changePhraseError.value = 'A nova frase deve ter pelo menos 8 caracteres.';
    return;
  }
  if (newPhrase.value !== confirmNewPhrase.value) {
    changePhraseError.value = 'A confirmação não coincide com a nova frase.';
    return;
  }

  isChangingPhrase.value = true;
  committedNewPhrase = newPhrase.value;
  const currentOld = oldPhrase.value;

  try {
    await vaultSession.changeSecurityPhrase(currentOld, committedNewPhrase);

    // Wipe sensitive form inputs immediately after confirmed rotation
    oldPhrase.value = '';
    newPhrase.value = '';
    confirmNewPhrase.value = '';

    if (!tryDownloadRecovery()) {
      return;
    }

    changePhraseSuccess.value =
      'Frase de segurança alterada com sucesso! O novo arquivo de recuperação (nanika-recovery.txt) foi baixado. O arquivo anterior não é mais válido e deve ser descartado.';
    committedNewPhrase = '';
  } catch (err: unknown) {
    committedNewPhrase = '';
    if (err instanceof SecurityPhraseChangeError) {
      if (err.code === 'CURRENT_PHRASE_INCORRECT') {
        changePhraseError.value = 'Frase atual incorreta.';
      } else if (err.code === 'SESSION_EXPIRED') {
        changePhraseError.value = 'Sessão expirada. Faça login novamente.';
      } else {
        changePhraseError.value = 'Não foi possível alterar a frase de segurança.';
      }
    } else {
      changePhraseError.value = 'Erro ao alterar frase de segurança.';
    }
  } finally {
    isChangingPhrase.value = false;
  }
}

function retryRecoveryDownload(): void {
  if (!committedNewPhrase) return;
  changePhraseWarning.value = null;

  if (!tryDownloadRecovery()) {
    return;
  }

  changePhraseSuccess.value =
    'Novo arquivo de recuperação baixado com sucesso! O arquivo anterior não é mais válido e deve ser substituído pelo novo.';
  committedNewPhrase = '';
}

function continueWithoutRecovery(): void {
  committedNewPhrase = '';
  changePhraseWarning.value = null;
  changePhraseSuccess.value =
    'Frase de segurança alterada com sucesso. O arquivo de recuperação anterior não é mais válido. Guarde a nova frase com segurança.';
}

async function doLogout(): Promise<void> {
  if (isLoggingOut.value) return;
  isLoggingOut.value = true;
  logoutWarning.value = null;
  vaultSession.lockVault();
  resetUnlockedUiState();
  try {
    const res = await authSession.logout();
    if (!res.success) {
      const msg = `Sessão local encerrada, mas a revogação remota no servidor não foi confirmada: ${res.error ?? 'Falha remota'}`;
      logoutWarning.value = msg;
      authSession.setTransientLogoutWarning(msg);
    }
    await router.push('/login');
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : 'Falha de conexão';
    const msg = `Sessão local encerrada com falha de conexão remota: ${errMsg}`;
    logoutWarning.value = msg;
    authSession.setTransientLogoutWarning(msg);
    await router.push('/login');
  } finally {
    isLoggingOut.value = false;
  }
}

async function doLogoutGlobal(): Promise<void> {
  if (isLoggingOut.value) return;
  isLoggingOut.value = true;
  logoutWarning.value = null;
  vaultSession.lockVault();
  resetUnlockedUiState();
  try {
    const res = await authSession.logoutGlobal();
    if (!res.success) {
      const msg = `Sessão local encerrada, mas a revogação remota global não foi confirmada: ${res.error ?? 'Falha remota'}`;
      logoutWarning.value = msg;
      authSession.setTransientLogoutWarning(msg);
    }
    await router.push('/login');
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : 'Falha de conexão';
    const msg = `Sessão local encerrada com falha de conexão remota: ${errMsg}`;
    logoutWarning.value = msg;
    authSession.setTransientLogoutWarning(msg);
    await router.push('/login');
  } finally {
    isLoggingOut.value = false;
  }
}
</script>

<template>
  <div ref="workspaceRoot" class="vault-home-page">
    <DriveShell
      :state="drive"
      :locked="!isUnlocked"
      :pubshare-active="showPubshareView"
      :pubshare-state="pubshareState"
      :kasumi-active="showKasumiView"
      :kasumi-state="kasumiDriveState"
      :kasumi-unlocked="kasumiUnlocked"
      :kasumi-browsing="kasumiBrowsing"
      :settings-available="showPubshareView && pubshareIsAdmin"
      :computer-active="showComputerView"
      :computer-can-go-back="computer.canGoBack.value"
      :computer-can-go-forward="computer.canGoForward.value"
      :computer-can-go-up="computer.canGoUp.value"
      :computer-has-target="computer.selectedTarget.value !== null"
      :computer-path="computerPath"
      @unlock="openUnlockModal"
      @lock="doLock"
      @create-folder="
        showPubshareView ? embeddedPubshareRef?.openCreateFolder($event) : openNewFolderModal()
      "
      @settings="embeddedPubshareRef?.openSettings($event)"
      @kasumi-link="embeddedKasumiRef?.openLinkModal($event)"
      @kasumi-lock="embeddedKasumiRef?.lock()"
      @kasumi-vaults="embeddedKasumiRef?.showVaultList()"
      @manage-account="openSettingsModal"
      @logout="doLogout"
      @view-change="handleViewChange"
      @computer-back="computer.goBack"
      @computer-forward="computer.goForward"
      @computer-up="computer.goUp"
      @computer-address="computer.navigateBreadcrumb"
      @pinned-folder="handlePinnedFolder"
      @edit-name="openProfileNameDialog"
      @link-google="handleLinkGoogle"
      @refresh="handleRefresh"
      @upload-files="showPubshareView ? embeddedPubshareRef?.openFilePicker() : openFilePicker()"
      @upload-folder="
        showPubshareView ? embeddedPubshareRef?.openFolderPicker() : openFolderPicker()
      "
    >
      <template #commandbar-actions>
        <div
          v-if="
            drive.viewMode.value === 'trash' &&
            drive.trashEntries.value.length > 0 &&
            !showPubshareView &&
            !showKasumiView &&
            !showComputerView
          "
          class="trash-banner"
        >
          <span class="trash-banner-text"
            >Os itens da lixeira serão excluídos permanentemente após
            {{ drive.trashRetentionDays.value }} dias</span
          >
          <button class="command-btn empty-trash-btn" type="button" @click="handleEmptyTrash">
            <span class="material-symbols-outlined">delete_sweep</span>
            Esvaziar lixeira
          </button>
        </div>
        <div
          v-if="showHeaderBulkActions"
          class="commandbar-selection-actions"
          role="group"
          aria-label="Ações da seleção"
        >
          <span class="commandbar-selection-count" role="status">
            {{ drive.selectedEntries.value.length }} selecionados
          </span>
          <button
            class="command-btn"
            type="button"
            @click="openBulkMove(drive.selectedEntries.value, $event.currentTarget as HTMLElement)"
          >
            <span class="material-symbols-outlined">drive_file_move</span>
            Mover
          </button>
          <button
            v-if="canMoveSelectionBetweenDisks"
            class="command-btn"
            type="button"
            @click="
              openBulkStorageMove(drive.selectedEntries.value, $event.currentTarget as HTMLElement)
            "
          >
            <span class="material-symbols-outlined">swap_horiz</span>
            Mover entre discos
          </button>
          <button
            class="command-btn"
            type="button"
            @click="
              openBatchRename(drive.selectedEntries.value, $event.currentTarget as HTMLElement)
            "
          >
            <span class="material-symbols-outlined">edit</span>
            Renomear
          </button>
          <button
            class="command-btn"
            type="button"
            @click="handleBulkDownload(drive.selectedEntries.value)"
          >
            <span class="material-symbols-outlined">download</span>
            Baixar
          </button>
          <button
            class="command-btn danger"
            type="button"
            @click="openBulkDelete(drive.selectedEntries.value)"
          >
            <span class="material-symbols-outlined">delete</span>
            Excluir
          </button>
        </div>
      </template>
      <div
        class="drive-workspace"
        :class="{ 'preparing-unlock': preparingUnlock }"
        :inert="preparingUnlock"
      >
        <div v-if="moveLockNotice" class="drive-operation-message" role="status">
          {{
            isUnlocked
              ? 'Confira as movimentações interrompidas no painel de transferências para retomá-las.'
              : 'O bloqueio interrompe as movimentações neste navegador. Desbloqueie o Drive para retomá-las.'
          }}
          <button
            type="button"
            aria-label="Dispensar aviso de movimentação"
            @click="moveLockNotice = false"
          >
            ×
          </button>
        </div>
        <div v-if="transferNotice" class="drive-operation-message" role="alert">
          {{ transferNotice }}
          <button
            type="button"
            aria-label="Dispensar aviso de transferência"
            @click="transferNotice = null"
          >
            ×
          </button>
        </div>
        <div v-if="workspaceNotice" class="drive-operation-message" role="alert">
          {{ workspaceNotice }}
          <button type="button" aria-label="Dispensar mensagem" @click="workspaceNotice = null">
            ×
          </button>
        </div>
        <PubsharePage
          v-if="showPubshareView"
          ref="embeddedPubshareRef"
          embedded
          :external-state="pubshareState"
          @url-change="syncPubshareUrl"
        />
        <component
          :is="KasumiWorkspace"
          v-else-if="showKasumiView && KasumiWorkspace"
          ref="embeddedKasumiRef"
          embedded
          @drive-state="kasumiDriveState = $event"
          @unlocked-change="kasumiUnlocked = $event"
          @browsing-change="kasumiBrowsing = $event"
          @url-change="syncBrowserUrl"
        />
        <template v-else>
          <ComputerView
            v-if="showComputerView"
            :computer="computer"
            :drive-state="computerDriveState"
            :storage-catalog="drive.entries.value"
            :locked="!isUnlocked"
            @unlock="openUnlockModal"
            @preview="openPreview"
            @download="handleDownload"
            @share="openShare"
            @storage-move="openStorageMove"
          />
          <template v-else>
            <DriveFileList
              ref="driveFileList"
              :state="drive"
              :locked="!isUnlocked"
              :preparing-unlock="preparingUnlock"
              @rename="openRenameDialog"
              @properties="openFolderPropertiesModal"
              @trash="openTrashDialog"
              @restore="handleRestore"
              @permanent-delete="openPermanentDeleteDialog"
              @move="openMoveDialog"
              @preview="openPreview"
              @download="handleDownload"
              @share="openShare"
              @create-folder="openNewFolderModal"
              @upload-files="openFilePicker"
              @upload-folder="openFolderPicker"
              @storage-move="openStorageMove"
              @unlock="openUnlockModal"
              @bulk-move="openBulkMove"
              @bulk-storage-move="openBulkStorageMove"
              @bulk-rename="openBatchRename"
              @bulk-trash="openBulkDelete($event)"
              @bulk-permanent-delete="openBulkDelete($event, true)"
              @bulk-download="handleBulkDownload"
              @bulk-restore="handleBulkRestore"
            />
            <div
              v-if="trashUndoEntry"
              class="trash-undo-toast"
              role="status"
              @focusin="pauseTrashUndoExpiry"
              @focusout="scheduleTrashUndoExpiry"
            >
              <span class="material-symbols-outlined">delete</span>
              <span>Item movido para a lixeira.</span>
              <button
                ref="trashUndoButton"
                type="button"
                aria-keyshortcuts="Control+Z Meta+Z"
                @click="undoTrash"
              >
                Desfazer
              </button>
            </div>
          </template>
        </template>
      </div>
    </DriveShell>

    <div v-if="hasTransferItems && !transfersClosed" class="upload-panel" role="status">
      <div class="upload-panel-title">
        <span>
          {{
            activeTransferCount > 0
              ? `Transferindo ${activeTransferCount} arquivo${activeTransferCount > 1 ? 's' : ''}`
              : 'Transferências'
          }}
        </span>
        <div class="upload-panel-header-actions">
          <button
            v-if="hasCompletedTransfers"
            class="upload-panel-clear"
            type="button"
            aria-label="Limpar concluídos"
            title="Limpar concluídos"
            :disabled="closingTransfers"
            @click="clearCompletedTransfers"
          >
            <span class="material-symbols-outlined">clear_all</span>
          </button>
          <button
            class="upload-panel-minimize"
            type="button"
            :aria-label="
              transfersMinimized ? 'Expandir transferências' : 'Minimizar transferências'
            "
            :title="transfersMinimized ? 'Expandir transferências' : 'Minimizar transferências'"
            @click="transfersMinimized = !transfersMinimized"
          >
            <span class="material-symbols-outlined">{{
              transfersMinimized ? 'expand_less' : 'expand_more'
            }}</span>
          </button>
          <button
            class="upload-panel-close"
            type="button"
            aria-label="Fechar transferências"
            :title="
              closingTransfers
                ? 'Cancelando e limpando transferências'
                : hasRunningTransfers
                  ? 'Não é possível fechar enquanto há transferências em andamento'
                  : 'Fechar e cancelar pendências'
            "
            :disabled="hasRunningTransfers || closingTransfers"
            @click="closeTransfers"
          >
            <span class="material-symbols-outlined">close</span>
          </button>
        </div>
      </div>

      <div v-if="transferCloseFailed" class="upload-close-error" role="alert">
        Não foi possível cancelar ou limpar todas as transferências. Tente fechar novamente.
      </div>
      <div
        v-show="!transfersMinimized"
        class="upload-panel-body"
        :inert="closingTransfers || undefined"
      >
        <div v-for="move in moveEngine.jobs.value" :key="`move-${move.id}`" class="upload-row">
          <div class="upload-copy">
            <span :title="isUnlocked ? move.fileName : undefined">{{
              isUnlocked ? move.fileName : `Arquivo ${move.fileId}`
            }}</span>
            <span class="upload-side">
              <span :class="{ 'upload-error': move.status === 'failed' }">
                {{ moveStatusLabel(move.status)
                }}<template v-if="!isMoveTerminal(move.status)">
                  · {{ moveProgress(move) }}%</template
                >
              </span>
              <span class="upload-actions">
                <button
                  v-if="move.status === 'paused'"
                  class="upload-action"
                  type="button"
                  title="Retomar"
                  aria-label="Retomar"
                  @click="moveEngine.resume(move.id)"
                >
                  <span class="material-symbols-outlined">play_arrow</span>
                </button>
                <button
                  v-else-if="move.status === 'transferring' || move.status === 'prepared'"
                  class="upload-action"
                  type="button"
                  title="Pausar"
                  aria-label="Pausar"
                  @click="moveEngine.pause(move.id)"
                >
                  <span class="material-symbols-outlined">pause</span>
                </button>
                <button
                  v-if="!isMoveTerminal(move.status) && move.status !== 'cleanup_pending'"
                  class="upload-action"
                  type="button"
                  title="Cancelar"
                  aria-label="Cancelar"
                  @click="moveEngine.cancel(move.id)"
                >
                  <span class="material-symbols-outlined">close</span>
                </button>
                <button
                  v-else-if="isMoveTerminal(move.status)"
                  class="upload-action"
                  type="button"
                  title="Limpar"
                  aria-label="Limpar"
                  @click="moveEngine.clear(move.id)"
                >
                  <span class="material-symbols-outlined">delete</span>
                </button>
              </span>
            </span>
          </div>
          <div class="upload-subline">
            <span>{{ move.sourceLabel }} → {{ move.targetLabel }}</span>
            <span
              >{{ formatBytes(move.transferredBytes) }} / {{ formatBytes(move.totalBytes) }}</span
            >
          </div>
          <div v-if="move.errorDetail" class="upload-subline upload-error">
            {{ move.errorDetail }}
          </div>
          <div class="upload-track">
            <div
              class="upload-fill"
              :class="moveFillClass(move)"
              :style="{ width: `${moveProgress(move)}%` }"
            ></div>
          </div>
        </div>

        <div v-for="group in transferGroups" :key="`group-${group.id}`" class="upload-group">
          <div class="upload-group-top">
            <button class="upload-group-header" type="button" @click="toggleGroup(group)">
              <span class="material-symbols-outlined upload-group-chevron">{{
                group.expanded ? 'expand_more' : 'chevron_right'
              }}</span>
              <span class="upload-group-name" :title="group.label">{{ group.label }}</span>
              <span class="upload-group-count"
                >{{ groupCompleted(group) }}/{{ group.itemIds.length }}</span
              >
              <span class="upload-group-status"
                >{{ transferGroupStatusLabel(group) }} · {{ groupProgress(group) }}%</span
              >
            </button>
            <span class="upload-actions upload-group-actions">
              <button
                v-if="groupCanPause(group)"
                class="upload-action"
                type="button"
                title="Pausar grupo"
                aria-label="Pausar grupo"
                @click="pauseGroup(group)"
              >
                <span class="material-symbols-outlined">pause</span>
              </button>
              <button
                v-if="groupCanResume(group)"
                class="upload-action"
                type="button"
                title="Retomar grupo"
                aria-label="Retomar grupo"
                @click="resumeGroup(group)"
              >
                <span class="material-symbols-outlined">play_arrow</span>
              </button>
              <button
                v-if="groupCanCancel(group)"
                class="upload-action"
                type="button"
                title="Cancelar grupo"
                aria-label="Cancelar grupo"
                @click="cancelGroup(group)"
              >
                <span class="material-symbols-outlined">close</span>
              </button>
              <button
                v-if="groupCanClear(group)"
                class="upload-action"
                type="button"
                title="Limpar grupo"
                aria-label="Limpar grupo"
                @click="clearGroup(group)"
              >
                <span class="material-symbols-outlined">delete</span>
              </button>
            </span>
          </div>
          <div v-if="groupTotalBytes(group) > 0" class="upload-subline upload-group-subline">
            <span
              >{{ formatBytes(groupTransferredBytes(group)) }} /
              {{ formatBytes(groupTotalBytes(group)) }}</span
            >
          </div>
          <div class="upload-track upload-group-track">
            <div
              class="upload-fill"
              :class="groupFillClass(group)"
              :style="{ width: `${groupProgress(group)}%` }"
            ></div>
          </div>
          <div v-if="group.expanded" class="upload-group-items">
            <div
              v-for="transfer in groupItems(group)"
              :key="transfer.id"
              class="upload-row upload-row-nested"
            >
              <div class="upload-copy">
                <span :title="transfer.name">{{ transfer.name }}</span>
                <span class="upload-side">
                  <span :class="{ 'upload-error': transfer.status === 'error' }">
                    {{ transferStatusLabel(transfer)
                    }}<template v-if="transfer.status === 'processing'">
                      · {{ transfer.progress }}%</template
                    >
                  </span>
                  <span class="upload-actions">
                    <button
                      v-if="transferCanPause(transfer)"
                      class="upload-action"
                      type="button"
                      title="Pausar"
                      aria-label="Pausar"
                      @click="pauseTransfer(transfer)"
                    >
                      <span class="material-symbols-outlined">pause</span>
                    </button>
                    <button
                      v-else-if="transferCanResume(transfer)"
                      class="upload-action"
                      type="button"
                      title="Retomar"
                      aria-label="Retomar"
                      @click="resumeTransfer(transfer)"
                    >
                      <span class="material-symbols-outlined">play_arrow</span>
                    </button>
                    <button
                      v-else-if="transferCanRecover(transfer)"
                      class="upload-action"
                      type="button"
                      title="Selecionar arquivo para retomar"
                      aria-label="Selecionar arquivo para retomar"
                      @click="openRecoveryPicker(transfer)"
                    >
                      <span class="material-symbols-outlined">upload_file</span>
                    </button>
                    <button
                      v-if="transferCanRetry(transfer)"
                      class="upload-action"
                      type="button"
                      title="Tentar novamente"
                      aria-label="Tentar novamente"
                      @click="retryTransfer(transfer)"
                    >
                      <span class="material-symbols-outlined">replay</span>
                    </button>
                    <button
                      v-if="transferCanCancel(transfer)"
                      class="upload-action"
                      type="button"
                      title="Cancelar"
                      aria-label="Cancelar"
                      @click="cancelTransfer(transfer)"
                    >
                      <span class="material-symbols-outlined">close</span>
                    </button>
                    <button
                      v-if="canClearTransfer(transfer)"
                      class="upload-action"
                      type="button"
                      title="Limpar"
                      aria-label="Limpar"
                      @click="clearTransfer(transfer)"
                    >
                      <span class="material-symbols-outlined">delete</span>
                    </button>
                  </span>
                </span>
              </div>
              <div
                v-if="
                  transfer.status === 'processing' ||
                  transfer.totalBytes > 0 ||
                  transfer.statusMessage ||
                  transfer.error
                "
                class="upload-subline"
                :class="{ 'upload-error': Boolean(transfer.error) }"
              >
                <span v-if="transfer.error">{{ transfer.error }}</span>
                <template v-else>
                  <span v-if="transfer.status === 'processing'">
                    <template v-if="transfer.statusMessage"
                      >{{ transfer.statusMessage }} · </template
                    >{{ transfer.speed || 'Calculando...'
                    }}<template v-if="transfer.eta"> · {{ transfer.eta }}</template>
                  </span>
                  <span v-else-if="transfer.statusMessage">{{ transfer.statusMessage }}</span>
                  <span v-if="transfer.totalBytes > 0" title="Bytes processados na transferência">
                    {{ formatBytes(transfer.bytesTransferred) }} /
                    {{ formatBytes(transfer.totalBytes) }}
                  </span>
                </template>
              </div>
              <div class="upload-track">
                <div
                  class="upload-fill"
                  :class="transferFillClass(transfer)"
                  :style="{ width: `${transfer.progress}%` }"
                ></div>
              </div>
            </div>
          </div>
        </div>

        <div v-for="transfer in ungroupedTransfers" :key="transfer.id" class="upload-row">
          <div class="upload-copy">
            <span :title="transfer.name">{{ transfer.name }}</span>
            <span class="upload-side">
              <span :class="{ 'upload-error': transfer.status === 'error' }">
                {{ transferStatusLabel(transfer)
                }}<template v-if="transfer.status === 'processing'">
                  · {{ transfer.progress }}%</template
                >
              </span>
              <span class="upload-actions">
                <button
                  v-if="transferCanPause(transfer)"
                  class="upload-action"
                  type="button"
                  title="Pausar"
                  aria-label="Pausar"
                  @click="pauseTransfer(transfer)"
                >
                  <span class="material-symbols-outlined">pause</span>
                </button>
                <button
                  v-else-if="transferCanResume(transfer)"
                  class="upload-action"
                  type="button"
                  title="Retomar"
                  aria-label="Retomar"
                  @click="resumeTransfer(transfer)"
                >
                  <span class="material-symbols-outlined">play_arrow</span>
                </button>
                <button
                  v-else-if="transferCanRecover(transfer)"
                  class="upload-action"
                  type="button"
                  title="Selecionar arquivo para retomar"
                  aria-label="Selecionar arquivo para retomar"
                  @click="openRecoveryPicker(transfer)"
                >
                  <span class="material-symbols-outlined">upload_file</span>
                </button>
                <button
                  v-if="transferCanRetry(transfer)"
                  class="upload-action"
                  type="button"
                  title="Tentar novamente"
                  aria-label="Tentar novamente"
                  @click="retryTransfer(transfer)"
                >
                  <span class="material-symbols-outlined">replay</span>
                </button>
                <button
                  v-if="transferCanCancel(transfer)"
                  class="upload-action"
                  type="button"
                  title="Cancelar"
                  aria-label="Cancelar"
                  @click="cancelTransfer(transfer)"
                >
                  <span class="material-symbols-outlined">close</span>
                </button>
                <button
                  v-if="canClearTransfer(transfer)"
                  class="upload-action"
                  type="button"
                  title="Limpar"
                  aria-label="Limpar"
                  @click="clearTransfer(transfer)"
                >
                  <span class="material-symbols-outlined">delete</span>
                </button>
              </span>
            </span>
          </div>
          <div
            v-if="
              transfer.status === 'processing' ||
              transfer.totalBytes > 0 ||
              transfer.statusMessage ||
              transfer.error
            "
            class="upload-subline"
            :class="{ 'upload-error': Boolean(transfer.error) }"
          >
            <span v-if="transfer.error">{{ transfer.error }}</span>
            <template v-else>
              <span v-if="transfer.status === 'processing'">
                <template v-if="transfer.statusMessage">{{ transfer.statusMessage }} · </template
                >{{ transfer.speed || 'Calculando...'
                }}<template v-if="transfer.eta"> · {{ transfer.eta }}</template>
              </span>
              <span v-else-if="transfer.statusMessage">{{ transfer.statusMessage }}</span>
              <span v-if="transfer.totalBytes > 0" title="Bytes processados na transferência">
                {{ formatBytes(transfer.bytesTransferred) }} /
                {{ formatBytes(transfer.totalBytes) }}
              </span>
            </template>
          </div>
          <div class="upload-track">
            <div
              class="upload-fill"
              :class="transferFillClass(transfer)"
              :style="{ width: `${transfer.progress}%` }"
            ></div>
          </div>
        </div>
      </div>
    </div>

    <StorageTargetPicker
      v-if="moveTargetFile"
      :file="moveTargetFile"
      :opener="storageMoveOpener"
      :folder-files="isBatchStorageMove ? (moveTargetFiles ?? []) : undefined"
      :selection-label="
        moveSelection.length > 1 ? `${moveSelection.length} itens selecionados` : undefined
      "
      :busy="storageMoveBusy"
      :checking-destination="checkingStorageDestination"
      :destination-conflict="storageDestinationConflict"
      :error="storageMoveFeedback"
      :targets="drive.storageTargets.value"
      @confirmed="confirmStorageMove"
      @destination-change="checkStorageMoveDestination"
      @cancelled="moveSelection = []"
    />

    <FolderTreePicker
      v-if="movePicker"
      :opener="folderMoveOpener"
      :folders="drive.entries.value"
      root-label="Meu Drive"
      :excluded-ids="moveExcludedIds"
      :current-location="sharedMoveOrigin"
      :busy="movePicker.busy"
      :error="movePicker.error"
      @confirmed="handleMoveConfirm"
      @selection-change="clearMoveError"
      @cancelled="closeMovePicker"
    />

    <BatchRenameDialog
      v-if="showBatchRename"
      :opener="batchRenameOpener"
      :files="bulkRenameEntries"
      @confirmed="handleBatchRename"
      @cancelled="closeBatchRename"
    />

    <UnlockModal
      v-if="showUnlockModal"
      :opener="unlockOpener"
      :prepare-drive="handleUnlocked"
      @closed="closeUnlockModal"
    />

    <div
      v-if="showLinkRequiredModal"
      class="dialog-backdrop"
      @mousedown="onDialogBackdropMouseDown"
      @click.self="handleDialogBackdropClick(closeLinkRequiredModal)"
    >
      <div
        class="dialog-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="link-required-title"
      >
        <h3 id="link-required-title" class="dialog-title">Conta Google necessária</h3>
        <p class="dialog-message">Vincule uma conta Google Drive para enviar arquivos.</p>
        <p v-if="linkRequiredError" class="error-msg" role="alert">{{ linkRequiredError }}</p>
        <div class="dialog-actions">
          <button
            class="dialog-btn cancel-btn"
            type="button"
            :disabled="linkRequiredBusy"
            @click="closeLinkRequiredModal"
          >
            Agora não
          </button>
          <button
            class="dialog-btn confirm-btn"
            type="button"
            :disabled="linkRequiredBusy"
            @click="linkGoogleFromUpload"
          >
            {{ linkRequiredBusy ? 'Abrindo...' : 'Vincular conta' }}
          </button>
        </div>
      </div>
    </div>

    <!-- New Folder Dialog -->
    <div
      v-if="showNewFolderModal"
      class="dialog-backdrop"
      @mousedown="onDialogBackdropMouseDown"
      @click="handleDialogBackdropClick(closeNewFolderModal)"
    >
      <div
        ref="newFolderDialog"
        class="dialog-card dialog-card--folder"
        tabindex="-1"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-folder-title"
        @click.stop
      >
        <h3 id="new-folder-title" class="dialog-title">
          {{ editingFolderTarget ? 'Propriedades da pasta' : 'Nova pasta' }}
        </h3>
        <div class="dialog-input-wrapper">
          <input
            v-model="newFolderName"
            class="dialog-input"
            type="text"
            placeholder="Nome da pasta"
            :disabled="isCreatingFolder"
            data-initial-focus
            @input="newFolderError = null"
          />
        </div>
        <FolderIconPicker v-model="newFolderIcon" :disabled="isCreatingFolder" />
        <div v-if="newFolderError" class="error-msg" role="alert">{{ newFolderError }}</div>
        <div class="dialog-actions">
          <button
            type="button"
            class="dialog-btn cancel-btn"
            :disabled="isCreatingFolder"
            @click="closeNewFolderModal"
          >
            Cancelar
          </button>
          <button
            type="button"
            class="dialog-btn confirm-btn"
            :disabled="isCreatingFolder || !newFolderName.trim()"
            @click="submitNewFolder"
          >
            {{ editingFolderTarget ? 'Salvar' : 'Criar' }}
          </button>
        </div>
      </div>
    </div>

    <div
      v-if="showBulkDeleteModal"
      class="dialog-backdrop"
      @mousedown="onDialogBackdropMouseDown"
      @click="handleDialogBackdropClick(closeBulkDeleteModal)"
    >
      <div
        ref="bulkDeleteDialog"
        class="dialog-card"
        :class="{ 'danger-card': bulkDeletePermanent }"
        role="dialog"
        aria-modal="true"
        aria-labelledby="bulk-delete-title"
        tabindex="-1"
        @click.stop
      >
        <h3 id="bulk-delete-title" class="dialog-title">
          {{ bulkDeletePermanent ? 'Excluir selecionados?' : 'Mover para a lixeira?' }}
        </h3>
        <p class="dialog-message">
          {{
            bulkDeletePermanent
              ? `Tem certeza de que deseja excluir permanentemente ${bulkDeleteEntries.length === 1 ? 'o item selecionado' : `os ${bulkDeleteEntries.length} itens selecionados`}?`
              : `Tem certeza de que deseja mover ${bulkDeleteEntries.length === 1 ? 'o item selecionado' : `os ${bulkDeleteEntries.length} itens selecionados`} para a lixeira?`
          }}
        </p>
        <ul class="bulk-delete-names" aria-label="Itens selecionados">
          <li v-for="item in bulkDeleteEntries" :key="getEntryKey(item.kind, item.id)">
            {{ item.decryptedName ?? item.encryptedName }}
          </li>
        </ul>
        <div v-if="bulkDeleteError" class="error-msg" role="alert">{{ bulkDeleteError }}</div>
        <div class="dialog-actions">
          <button
            type="button"
            class="dialog-btn cancel-btn"
            :disabled="isBulkDeleting"
            @click="closeBulkDeleteModal"
          >
            Cancelar
          </button>
          <button
            type="button"
            class="dialog-btn"
            :class="bulkDeletePermanent ? 'confirm-pill-btn' : 'confirm-btn'"
            :disabled="isBulkDeleting"
            @click="confirmBulkDelete"
          >
            {{
              isBulkDeleting
                ? 'Processando...'
                : bulkDeletePermanent
                  ? 'Excluir permanentemente'
                  : 'Mover para a lixeira'
            }}
          </button>
        </div>
      </div>
    </div>

    <div
      v-if="showEmptyTrashModal"
      class="dialog-backdrop"
      @mousedown="onDialogBackdropMouseDown"
      @click="handleDialogBackdropClick(closeEmptyTrashModal)"
    >
      <div
        ref="emptyTrashDialog"
        class="dialog-card danger-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="empty-trash-title"
        tabindex="-1"
        @click.stop
      >
        <h3 id="empty-trash-title" class="dialog-title">Esvaziar lixeira?</h3>
        <p class="dialog-message">
          Todos os itens da lixeira serão excluídos permanentemente. Não é possível desfazer essa
          ação.
        </p>
        <div v-if="emptyTrashError" class="error-msg" role="alert">{{ emptyTrashError }}</div>
        <div class="dialog-actions">
          <button
            type="button"
            class="dialog-btn cancel-btn"
            :disabled="isEmptyingTrash"
            data-initial-focus
            @click="closeEmptyTrashModal"
          >
            Cancelar
          </button>
          <button
            type="button"
            class="dialog-btn confirm-pill-btn"
            :disabled="isEmptyingTrash"
            @click="confirmEmptyTrash"
          >
            {{ isEmptyingTrash ? 'Esvaziando...' : 'Esvaziar lixeira' }}
          </button>
        </div>
      </div>
    </div>

    <!-- Rename / Trash / Permanent Delete Dialog -->
    <div
      v-if="showActionDialog"
      class="dialog-backdrop"
      @mousedown="onDialogBackdropMouseDown"
      @click="handleDialogBackdropClick(closeActionDialog)"
    >
      <div
        ref="entryActionDialog"
        class="dialog-card"
        tabindex="-1"
        :class="{ 'danger-card': actionDialogIsDanger }"
        role="dialog"
        aria-modal="true"
        aria-labelledby="entry-action-title"
        @click.stop
      >
        <h3 id="entry-action-title" class="dialog-title">{{ actionDialogTitle }}</h3>
        <p v-if="actionDialogMessage" class="dialog-message">{{ actionDialogMessage }}</p>
        <div v-if="actionDialogHasName" class="dialog-input-wrapper">
          <input
            ref="actionDialogInput"
            v-model="actionDialogName"
            class="dialog-input"
            type="text"
            placeholder="Nome do item"
            aria-label="Novo nome do item"
            data-initial-focus
            :disabled="isActionDialogBusy"
          />
        </div>
        <div v-if="actionDialogError" class="error-msg" role="alert">
          {{ actionDialogError }}
        </div>
        <div class="dialog-actions">
          <button
            type="button"
            class="dialog-btn cancel-btn"
            :disabled="isActionDialogBusy"
            :data-initial-focus="actionDialogHasName ? undefined : ''"
            @click="closeActionDialog"
          >
            Cancelar
          </button>
          <button
            type="button"
            class="dialog-btn"
            :class="actionDialogIsDanger ? 'confirm-pill-btn' : 'confirm-btn'"
            :disabled="isActionDialogBusy"
            @click="submitActionDialog"
          >
            {{ actionDialogConfirmText }}
          </button>
        </div>
      </div>
    </div>

    <div
      v-if="showProfileNameModal"
      class="dialog-backdrop"
      @mousedown="onDialogBackdropMouseDown"
      @click="handleDialogBackdropClick(closeProfileNameDialog)"
    >
      <div class="dialog-card" role="dialog" aria-modal="true" @click.stop>
        <h3 class="dialog-title">Editar Nome</h3>
        <div class="dialog-input-wrapper">
          <input
            v-model="profileNameInput"
            class="dialog-input"
            type="text"
            placeholder="Seu novo nome"
            autofocus
            :disabled="isProfileNameSaving"
            @keyup.enter="submitProfileName"
          />
        </div>
        <div v-if="profileNameError" class="error-msg" role="alert">{{ profileNameError }}</div>
        <div class="dialog-actions">
          <button
            type="button"
            class="dialog-btn cancel-btn"
            :disabled="isProfileNameSaving"
            @click="closeProfileNameDialog"
          >
            Cancelar
          </button>
          <button
            type="button"
            class="dialog-btn confirm-btn"
            :disabled="isProfileNameSaving || !profileNameInput"
            @click="submitProfileName"
          >
            {{ isProfileNameSaving ? 'Salvando...' : 'Salvar' }}
          </button>
        </div>
      </div>
    </div>

    <SettingsModal
      v-if="showSettingsModal"
      :opener="settingsOpener"
      :storage-provider="drive.storageProvider.value"
      :linked-accounts="drive.linkedAccounts.value"
      :google-reauth-error="googleReauthError"
      :google-reauth-busy="googleReauthBusy"
      :local-uploads-enabled="
        drive.storageTargets.value.some((target) => target.provider === 'local')
      "
      :trash-retention-days="drive.trashRetentionDays.value"
      :old-phrase="oldPhrase"
      :new-phrase="newPhrase"
      :confirm-new-phrase="confirmNewPhrase"
      :is-changing-phrase="isChangingPhrase"
      :change-phrase-error="changePhraseError"
      :change-phrase-success="changePhraseSuccess"
      :change-phrase-warning="changePhraseWarning"
      :vault-unlocked="isUnlocked"
      @update:old-phrase="oldPhrase = $event"
      @update:new-phrase="newPhrase = $event"
      @update:confirm-new-phrase="confirmNewPhrase = $event"
      @close="closeSettings"
      @change-phrase="doChangePhrase"
      @retry-recovery="retryRecoveryDownload"
      @continue-without-recovery="continueWithoutRecovery"
      @logout-global="doLogoutGlobalFromSettings"
      @set-provider="drive.setStorageProvider"
      @link-google="handleLinkGoogle"
      @reauthorize-google="handleReauthorizeGoogle"
      @unlink-google="openUnlinkDialog"
      @set-trash-retention="handleSetTrashRetention"
    />

    <div
      v-if="unlinkTargetId !== null"
      class="dialog-backdrop"
      @mousedown="onDialogBackdropMouseDown"
      @click.self="handleDialogBackdropClick(closeUnlinkDialog)"
    >
      <div
        ref="unlinkDialog"
        class="dialog-card"
        role="dialog"
        aria-modal="true"
        tabindex="-1"
        @click.stop
      >
        <h3 class="dialog-title">
          {{ unlinkForce ? 'Limpeza externa pendente' : 'Desvincular conta?' }}
        </h3>
        <p class="dialog-message">
          {{
            unlinkForce
              ? 'Existem arquivos externos aguardando exclusão no Google Drive e a conta não consegue concluir essa limpeza. Se forçar o desvínculo, esses arquivos podem ficar órfãos na conta Google. Deseja continuar?'
              : 'Deseja realmente desvincular esta conta do Google Drive? Todos os arquivos associados a ela deixarão de estar acessíveis.'
          }}
        </p>
        <p v-if="unlinkError" class="dialog-error" role="alert">{{ unlinkError }}</p>
        <div class="dialog-actions">
          <button
            class="dialog-btn"
            type="button"
            :disabled="unlinkBusy"
            @click="closeUnlinkDialog"
          >
            Cancelar
          </button>
          <button
            class="dialog-btn confirm-pill-btn"
            type="button"
            :disabled="unlinkBusy"
            @click="confirmUnlinkAccount"
          >
            {{ unlinkForce ? 'Forçar desvínculo' : 'Desvincular' }}
          </button>
        </div>
      </div>
    </div>

    <MediaViewer
      v-if="previewEntry"
      :entry="previewEntry"
      :opener="previewOpener"
      :playlist="previewPlaylist"
      @close="closePreview"
      @change="previewEntry = $event"
      @download="handleDownload"
      @share-status="updateShareStatus"
    />
    <ShareModal
      v-if="shareEntry"
      :entry="shareEntry"
      @close="shareEntry = null"
      @share-status="updateShareStatus"
    />

    <input
      ref="uploadInput"
      data-testid="upload-input"
      type="file"
      multiple
      hidden
      @change="onUploadFiles"
    />
    <input
      ref="recoveryInput"
      data-testid="recovery-input"
      type="file"
      hidden
      @change="onRecoveryFileSelected"
    />
    <input
      ref="folderInput"
      data-testid="folder-input"
      type="file"
      webkitdirectory
      directory
      multiple
      hidden
      @change="onUploadFolder"
    />
  </div>
</template>

<style scoped>
.commandbar-selection-actions {
  display: inline-flex;
  flex-wrap: wrap;
  min-width: 0;
  max-width: 100%;
  align-items: center;
  gap: 2px;
  margin-left: 6px;
  padding-left: 8px;
  border-left: 1px solid var(--default-border);
}

.commandbar-selection-count {
  padding: 0 6px;
  font-size: 12px;
  color: var(--default-muted);
  white-space: nowrap;
}

.commandbar-selection-actions .command-btn {
  white-space: nowrap;
}

.commandbar-selection-actions .command-btn.danger {
  color: var(--default-danger, #c62828);
}

.drive-workspace.preparing-unlock {
  pointer-events: none;
  user-select: none;
}

.vault-home-page {
  display: flex;
  flex-direction: column;
  height: 100vh;
  min-height: 0;
  overflow: hidden;
  background: var(--default-window-bg);
}

.modal-backdrop,
.dialog-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: grid;
  place-items: center;
  background: rgba(0, 0, 0, 0.58);
  padding: 24px;
}

.modal-card,
.dialog-card {
  width: min(440px, 100%);
  max-height: calc(100vh - 48px);
  overflow-y: auto;
  box-sizing: border-box;
  padding: 16px 20px;
  background: var(--default-context-bg);
  border: 1px solid var(--default-context-border);
  box-shadow: var(--default-context-shadow);
  color: var(--default-workspace-text);
  font-family: 'Segoe UI', sans-serif;
}

.dialog-card {
  width: min(420px, 100%);
  padding: 16px;
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--default-border);
}

.modal-header h3,
.dialog-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.close-btn {
  border: 0;
  background: transparent;
  color: var(--default-workspace-muted);
  cursor: pointer;
  font-size: 16px;
  padding: 2px 4px;
}

.close-btn:hover:not(:disabled) {
  color: var(--default-workspace-text);
}

.modal-description {
  color: var(--default-workspace-muted);
  font-size: 13px;
  line-height: 1.5;
  margin: 10px 0;
}

.form-group {
  margin: 12px 0;
}

.form-group label {
  display: block;
  margin-bottom: 6px;
  color: var(--default-workspace-muted);
  font-size: 12px;
}

.form-group input,
.dialog-input {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  background: var(--default-workspace-surface-alt);
  border: 1px solid var(--default-context-border);
  color: var(--default-workspace-text);
  font: inherit;
  outline: none;
}

.form-group input:focus,
.dialog-input:focus {
  border-color: var(--default-workspace-muted);
}

.dialog-input-wrapper {
  margin: 14px 0;
}

.modal-actions,
.dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}

.dialog-actions {
  margin-top: 14px;
}

.dialog-btn,
.cancel-btn,
.primary-btn,
.secondary-btn {
  border: 1px solid var(--default-border-strong);
  background: transparent;
  color: var(--default-workspace-text);
  padding: 7px 12px;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.primary-btn,
.confirm-btn {
  background: var(--default-accent);
  color: #10202d;
  border-color: var(--default-border-strong);
}

.dialog-btn:hover:not(:disabled),
.cancel-btn:hover:not(:disabled),
.secondary-btn:hover:not(:disabled) {
  background: var(--default-context-hover);
}

.primary-btn:hover:not(:disabled),
.confirm-btn:hover:not(:disabled) {
  background: #d0d0d0;
}

.dialog-btn:disabled,
.cancel-btn:disabled,
.primary-btn:disabled,
.secondary-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.error-msg {
  color: #f28b82;
  font-size: 13px;
  margin: 8px 0;
}

.success-msg {
  color: #81c995;
  font-size: 13px;
  margin: 8px 0;
}

.recovery-warning-box {
  border: 1px solid #6b2b2b;
  background: #3a1f1f;
  color: #f28b82;
  padding: 10px;
  font-size: 13px;
  margin: 8px 0;
}

.recovery-warning-box p {
  margin: 6px 0;
}

.recovery-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}

.vault-home-page:has(.action-menu) .upload-panel {
  visibility: hidden;
}

.bulk-delete-names {
  max-height: 7rem;
  overflow: auto;
  overflow-wrap: anywhere;
}

.drive-workspace {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  overflow: hidden;
  isolation: isolate;
}

.drive-workspace :deep(.file-list-container) {
  flex: 1 1 auto;
  min-height: 0;
  height: auto;
}

.trash-banner {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-left: 6px;
  padding: 0 0 0 8px;
  border-left: 1px solid var(--default-border);
  background: transparent;
  min-width: 0;
}

.trash-banner-text {
  color: var(--default-muted);
  font-family: inherit;
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.empty-trash-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 0;
  background: transparent;
  color: var(--default-text);
  font-family: inherit;
  font-size: 12px;
  font-weight: 400;
  white-space: nowrap;
  cursor: pointer;
  flex-shrink: 0;
}

.empty-trash-btn .material-symbols-outlined {
  font-size: 16px;
}

.empty-trash-btn:hover {
  background: var(--default-hover);
  border-color: var(--default-border);
}

.dialog-error {
  margin: 0;
  color: #f28b82;
  font-size: 13px;
}

.dialog-message {
  font-size: 14px;
  line-height: 20px;
  color: var(--default-workspace-muted);
  margin: 0;
  font-family: 'Roboto', sans-serif;
}

.dialog-card.danger-card {
  width: 440px;
}

.dialog-btn.confirm-pill-btn {
  background: var(--default-accent, #1a73e8);
  color: #10202d;
  border-radius: 0;
  padding: 10px 24px;
}

.dialog-btn.confirm-pill-btn:hover:not(:disabled) {
  background: #d0d0d0;
}

.trash-undo-toast {
  position: fixed;
  left: 50%;
  bottom: 26px;
  transform: translateX(-50%);
  z-index: 5000;
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: calc(100vw - 32px);
  padding: 10px 14px;
  border: 1px solid var(--default-workspace-border);
  background: var(--default-window-bg);
  color: var(--default-workspace-text);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  font-family: 'Segoe UI', sans-serif;
  font-size: 13px;
  box-sizing: border-box;
}

.trash-undo-toast .material-symbols-outlined {
  font-size: 18px;
  color: var(--default-muted);
}

.trash-undo-toast button {
  border: 0;
  background: transparent;
  color: var(--default-accent);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
  padding: 2px 4px;
}

.trash-undo-toast button:hover {
  text-decoration: underline;
}

.upload-panel {
  position: fixed;
  right: 24px;
  bottom: 24px;
  width: min(410px, calc(100vw - 48px));
  border: 1px solid var(--default-workspace-border, #dadce0);
  border-radius: 0;
  background: var(--default-workspace-surface, #fff);
  color: var(--default-workspace-text, #202124);
  box-shadow: var(--default-context-shadow, 0 4px 12px rgba(0, 0, 0, 0.25));
  z-index: 35;
  overflow: hidden;
  font-family: inherit;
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

.upload-panel-clear,
.upload-panel-close,
.upload-panel-minimize {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--default-workspace-muted, #5f6368);
  cursor: pointer;
}

.upload-panel-clear:hover:not(:disabled),
.upload-panel-close:hover:not(:disabled),
.upload-panel-minimize:hover {
  background: var(--default-context-hover, #f1f3f4);
  color: var(--default-workspace-text, #202124);
}

.upload-panel-clear:disabled,
.upload-panel-close:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.upload-panel-clear .material-symbols-outlined,
.upload-panel-close .material-symbols-outlined,
.upload-panel-minimize .material-symbols-outlined {
  font-size: 16px;
}

.upload-panel-body {
  max-height: min(60vh, 420px);
  overflow-y: auto;
}

.upload-close-error {
  padding: 8px 10px;
  border-top: 1px solid var(--default-workspace-border, #e8eaed);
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

.upload-subline {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  margin-top: 3px;
  font-size: 10px;
  color: var(--default-workspace-muted, #5f6368);
}

.upload-subline > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.upload-side {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--default-workspace-muted, #5f6368);
  white-space: nowrap;
}

.upload-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.upload-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--default-workspace-muted, #5f6368);
  cursor: pointer;
}

.upload-action:hover {
  background: var(--default-context-hover, #f1f3f4);
  color: var(--default-workspace-text, #202124);
}

.upload-action .material-symbols-outlined {
  font-size: 16px;
}

.upload-error {
  color: #f28b82 !important;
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

.upload-group-top {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-right: 6px;
}

.upload-group-top:hover {
  background: var(--default-context-hover, #f1f3f4);
}

.upload-group-header {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 4px 8px 10px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.upload-group-actions {
  flex-shrink: 0;
}

.upload-group-subline {
  padding: 0 10px 2px 32px;
  margin-top: 0;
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
  margin: 4px 10px 8px;
}

.upload-row-nested {
  padding-left: 20px;
}

.upload-group-items .upload-row {
  border-top: 1px solid var(--default-workspace-border, #e8eaed);
}

/* Diálogo de prompt do Explorer: dimensões e tipografia do Angular. */
.dialog-backdrop {
  z-index: 3000;
  background: rgba(0, 0, 0, 0.58);
}

.dialog-card {
  width: 360px;
  max-width: 90%;
  max-height: none;
  overflow: visible;
  padding: 24px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.dialog-card.dialog-card--folder {
  width: min(460px, calc(100vw - 32px));
  max-height: calc(100dvh - 24px);
  overflow: auto;
  overscroll-behavior: contain;
}

.dialog-title {
  font-size: 22px;
  font-weight: 400;
  line-height: 28px;
  color: var(--default-workspace-text);
  font-family: 'Roboto', 'Google Sans', sans-serif;
}

.dialog-input-wrapper {
  width: 100%;
  margin: 8px 0;
}

.dialog-input {
  width: 100%;
  height: 56px;
  padding: 0 16px;
  line-height: normal;
  border: 2px solid var(--default-context-border);
  border-radius: 0;
  font-size: 16px;
  color: var(--default-workspace-text);
  background: var(--default-workspace-surface-alt);
  outline: none;
  box-sizing: border-box;
  font-family: 'Roboto', sans-serif;
}

.dialog-input:focus {
  border-color: var(--default-workspace-muted);
}

.dialog-actions {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
}

.dialog-btn {
  background: transparent;
  border: none;
  font-size: 14px;
  font-weight: 500;
  line-height: normal;
  padding: 10px 16px;
  cursor: pointer;
  border-radius: 0;
  font-family: 'Roboto', 'Google Sans', sans-serif;
  display: flex;
  align-items: center;
  justify-content: center;
}

.dialog-btn.cancel-btn {
  color: var(--default-workspace-muted);
}

.dialog-btn.cancel-btn:hover:not(:disabled) {
  background: var(--default-context-hover);
}

.dialog-btn.confirm-btn {
  background: var(--default-accent);
  color: #10202d;
}

.dialog-btn.confirm-btn:hover:not(:disabled) {
  background: #d0d0d0;
}

.dialog-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

@media (max-width: 768px) {
  .vault-home-page {
    height: 100dvh;
  }

  .trash-banner {
    gap: 6px;
    padding-left: 6px;
  }

  .trash-banner-text {
    display: none;
  }

  .empty-trash-btn {
    white-space: nowrap;
  }

  .trash-undo-toast {
    bottom: calc(16px + env(safe-area-inset-bottom, 0px));
    max-width: calc(100vw - 24px);
    flex-wrap: wrap;
  }

  .upload-panel {
    left: 12px;
    right: 12px;
    bottom: calc(12px + env(safe-area-inset-bottom, 0px));
    width: auto;
  }

  .upload-panel-body {
    max-height: min(50dvh, 340px);
  }

  .upload-panel-clear,
  .upload-panel-close,
  .upload-panel-minimize,
  .upload-action {
    width: 30px;
    height: 30px;
  }

  .upload-group-header {
    gap: 6px;
  }

  .upload-group-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .dialog-backdrop {
    padding: 16px;
  }

  .dialog-card,
  .dialog-card.danger-card {
    width: 100%;
    max-width: calc(100vw - 32px);
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    padding: 18px;
  }

  .dialog-actions {
    flex-wrap: wrap;
    gap: 8px;
  }

  .dialog-btn.confirm-pill-btn,
  .confirm-pill-btn {
    padding: 10px 16px;
  }
}
</style>
