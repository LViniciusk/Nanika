<script setup lang="ts">
import { ThumbnailLru } from '@/shared/lib/media/thumbnail-lru';
import {
  openDownloadWritable,
  requireBufferedLimit,
} from '@/shared/lib/transfers/download-destination';
import { safeDownloadFilename } from '@/shared/utils/safe-media';
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import DriveFileList from '@/widgets/drive-explorer/ui/DriveFileList.vue';
import DriveShell from '@/widgets/drive-shell/ui/DriveShell.vue';
import KasumiVaultTile from '@/entities/kasumi/ui/KasumiVaultTile.vue';
import FolderIconPicker from '@/shared/ui/FolderIconPicker.vue';
import { useDialogFocus, type DialogOpener } from '@/shared/ui/useDialogFocus';
import {
  driveState,
  type DriveEntry,
  type DriveState,
} from '@/entities/drive-entry/model/drive-state';
import { generateThumbnail } from '@/features/file-transfer/model/file-transfer';
import type { KasumiVaultRecord } from '@/entities/kasumi/api/kasumi-api';
import {
  createKasumiDriveState,
  inferKasumiMimeType,
} from '@/entities/kasumi/model/kasumi-drive-state';
import {
  kasumiVaultSession,
  type KasumiTreeEntry,
  type KasumiVaultSession,
} from '@/entities/kasumi/model/kasumi-vault-state';
import {
  attachKasumiMp4Stream,
  preloadKasumiVideoStart,
  supportsKasumiMp4Mse,
} from '@/entities/kasumi/model/kasumi-video-stream';
import { generateKasumiVideoThumbnail } from '@/entities/kasumi/model/kasumi-video-thumbnail';
import { backgroundLimit } from '@/shared/lib/transfers/request-scheduler';
import { formatBytes } from '@/shared/utils/format-bytes';

const MediaViewer = Object.assign(
  defineAsyncComponent(() => import('@/widgets/media-viewer/ui/MediaViewer.vue')),
  { name: 'MediaViewer' },
);

const THUMBNAIL_CONCURRENCY = 6;
const IMAGE_THUMBNAIL_CONCURRENCY = 2;
const THUMBNAIL_CACHE_LIMIT = 160;

const props = withDefaults(
  defineProps<{
    session?: KasumiVaultSession;
    embedded?: boolean;
  }>(),
  {
    session: () => kasumiVaultSession,
    embedded: false,
  },
);

const emit = defineEmits<{
  'drive-state': [state: DriveState];
  'unlocked-change': [unlocked: boolean];
  'browsing-change': [browsing: boolean];
  'url-change': [path: string, replace: boolean];
}>();

const route = useRoute();
const router = useRouter();
const session = props.session;
const kasumiDriveState = createKasumiDriveState(session);

const browsingVault = ref(session.unlocked.value);
const selectedVaultId = ref<number | null>(null);

const vaultSortLabel = computed(
  () =>
    ({
      name: 'Nome',
      type: 'Tipo',
      modified: 'Última modificação',
      size: 'Tamanho',
    })[kasumiDriveState.sortColumn.value],
);

const vaultSortIcon = computed(() =>
  kasumiDriveState.sortDirection.value === 'asc' ? 'arrow_upward' : 'arrow_downward',
);

const sortedVaults = computed(() => {
  const query = session.searchQuery.value.trim().toLowerCase();
  const list = query
    ? session.vaults.value.filter((vault) => vault.name.toLowerCase().includes(query))
    : [...session.vaults.value];
  const dir = kasumiDriveState.sortDirection.value === 'asc' ? 1 : -1;
  const col = kasumiDriveState.sortColumn.value;
  return list.sort((a, b) => {
    if (col === 'modified') {
      const timeA = Date.parse(a.created_at) || 0;
      const timeB = Date.parse(b.created_at) || 0;
      if (timeA !== timeB) return (timeA - timeB) * dir;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) * dir;
  });
});

function toggleVaultSort(): void {
  kasumiDriveState.setSort(kasumiDriveState.sortColumn.value);
}
const showLinkModal = ref(false);
const linkDialog = ref<HTMLElement | null>(null);
const linkOpener = ref<HTMLElement | null>(null);
useDialogFocus(linkDialog, { getOpener: () => linkOpener.value, onEscape: closeLinkModal });
const linkFolderInput = ref('');
const linkNameInput = ref('');
const linkIconPreset = ref('folder-sync');
const linkSubmitting = ref(false);
const linkError = ref<string | null>(null);

interface KasumiContextMenuState {
  x: number;
  y: number;
  vault: KasumiVaultRecord | null;
  opener: HTMLElement | null;
}
const contextMenu = ref<KasumiContextMenuState | null>(null);

const unlockTarget = ref<KasumiVaultRecord | null>(null);
const unlockDialog = ref<HTMLElement | null>(null);
const unlockOpener = ref<HTMLElement | null>(null);
useDialogFocus(unlockDialog, { getOpener: () => unlockOpener.value, onEscape: closeUnlockModal });
const unlockPhrase = ref('');
const unlockSalt = ref('');
const unlockError = ref<string | null>(null);
const unlockAttempt = ref<AbortController | null>(null);
let unlockSubPath = '';
let vaultListLoaded = false;
let pendingExternalPath: string | undefined;
let disposed = false;

const removeTarget = ref<KasumiVaultRecord | null>(null);
const removingVault = ref(false);
const removeError = ref<string | null>(null);

const activeAbort = ref<AbortController | null>(null);
const previewEntry = ref<DriveEntry | null>(null);
const previewOpener = ref<DialogOpener | null>(null);
let readPreviewChunk: ReturnType<typeof preloadKasumiVideoStart> | null = null;
const thumbnailsById = ref<Record<number, string>>({});

interface ThumbnailJob {
  id: number;
  entry: KasumiTreeEntry;
  mimeType: string;
  coverFolder: string | null;
}

let thumbnailScope = new Map<number, ThumbnailJob>();
const pendingThumbnails = new Map<number, ThumbnailJob>();
const activeThumbnails = new Map<number, AbortController>();
const thumbnailLru = new ThumbnailLru(THUMBNAIL_CACHE_LIMIT);
const attemptedThumbnails = new Set<number>();
const evictableThumbnails = new Set<number>();
const foldersWithCover = new Set<string>();
let activeImageThumbnails = 0;

const previewPlaylist = computed<DriveEntry[]>(() => {
  const current = previewEntry.value;
  const selected = kasumiDriveState.selectedEntries.value.filter((entry) => entry.kind === 'file');
  if (current && selected.length > 1 && selected.some((entry) => entry.id === current.id)) {
    const order = new Map(
      kasumiDriveState.currentEntries.value.map((entry, index) => [entry.id, index]),
    );
    return [...selected].sort(
      (left, right) =>
        (order.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(right.id) ?? Number.MAX_SAFE_INTEGER),
    );
  }
  return kasumiDriveState.currentEntries.value.filter((entry) => entry.kind === 'file');
});

const previewThumbnail = computed(() =>
  previewEntry.value ? (thumbnailsById.value[previewEntry.value.id] ?? '') : '',
);

const formattedSpeed = computed(() => {
  const speed = session.transferProgress.value?.speedBytesPerSec ?? 0;
  return `${formatBytes(speed)}/s`;
});

function abortThumbnails(): void {
  for (const controller of activeThumbnails.values()) controller.abort();
}

function clearThumbnails(): void {
  thumbnailScope.clear();
  pendingThumbnails.clear();
  abortThumbnails();
  thumbnailLru.clear();
  attemptedThumbnails.clear();
  evictableThumbnails.clear();
  foldersWithCover.clear();
  thumbnailsById.value = {};
}

function keepThumbnailInView(id: number): boolean {
  const job = thumbnailScope.get(id);
  if (!job || !thumbnailsById.value[id]) return false;
  if (job.coverFolder === null) return true;
  if (foldersWithCover.has(job.coverFolder)) return false;
  foldersWithCover.add(job.coverFolder);
  return true;
}

function trimThumbnails(): void {
  while (evictableThumbnails.size > THUMBNAIL_CACHE_LIMIT) {
    const oldest = evictableThumbnails.values().next().value!;
    evictableThumbnails.delete(oldest);
    attemptedThumbnails.delete(oldest);
    thumbnailLru.remove(oldest);
    delete thumbnailsById.value[oldest];
  }
}

async function generateVaultThumbnail(
  job: ThumbnailJob,
  signal: AbortSignal,
): Promise<string | null> {
  const { entry, mimeType } = job;
  if (mimeType.startsWith('image/')) {
    const blob = await session.readFileBlob(entry.row, mimeType, { signal, silent: true });
    if (signal.aborted) return null;
    return generateThumbnail(new File([blob], entry.name, { type: mimeType }));
  }

  const bytes = await session.readVideoPrefix(entry.row, signal);
  try {
    return await generateKasumiVideoThumbnail(
      bytes,
      mimeType,
      signal,
      session.getChunkedFileEntry(entry.row.hashHex),
      session.readVideoThumbnailChunk,
    );
  } finally {
    bytes.fill(0);
  }
}

async function loadThumbnail(job: ThumbnailJob, signal: AbortSignal): Promise<void> {
  const { id, entry } = job;
  const { hashHex } = entry.row;
  const isImage = job.mimeType.startsWith('image/');
  try {
    const cached = await session.readCachedThumbnail(hashHex, signal);
    if (signal.aborted) return;
    const thumbnail = cached ?? (await generateVaultThumbnail(job, signal));
    if (thumbnail && !signal.aborted) {
      thumbnailLru.store(id, thumbnail, thumbnailsById.value, evictableThumbnails, (oldest) =>
        attemptedThumbnails.delete(oldest),
      );
      if (!cached) void session.cacheThumbnail(hashHex, thumbnail);
    }
  } catch {
    // A file with an unavailable preview keeps its generic icon.
  } finally {
    activeThumbnails.delete(id);
    if (isImage) activeImageThumbnails -= 1;
    if (!signal.aborted) {
      pendingThumbnails.delete(id);
      attemptedThumbnails.add(id);
      if (!keepThumbnailInView(id)) evictableThumbnails.add(id);
      trimThumbnails();
    }
    drainThumbnails();
  }
}

function drainThumbnails(): void {
  if (!session.unlocked.value || !browsingVault.value || previewEntry.value || activeAbort.value)
    return;
  for (const [id, job] of pendingThumbnails) {
    if (activeThumbnails.size >= Math.min(THUMBNAIL_CONCURRENCY, backgroundLimit())) break;
    if (activeThumbnails.has(id)) continue;
    const isImage = job.mimeType.startsWith('image/');
    if (isImage && activeImageThumbnails >= IMAGE_THUMBNAIL_CONCURRENCY) continue;
    const controller = new AbortController();
    activeThumbnails.set(id, controller);
    if (isImage) activeImageThumbnails += 1;
    void loadThumbnail(job, controller.signal);
  }
}

function thumbnailJobs(
  entries: readonly KasumiTreeEntry[],
  coverFolder: string | null,
  budget = entries.length,
): ThumbnailJob[] {
  const jobs: ThumbnailJob[] = [];
  for (const entry of entries) {
    if (budget-- <= 0) break;
    if (entry.isDirectory) continue;
    const mimeType = inferKasumiMimeType(entry.name);
    const supported =
      entry.storageKind === 'packed'
        ? mimeType.startsWith('image/') && entry.sizeBytes <= 10 * 1024 * 1024
        : mimeType.startsWith('video/');
    if (!supported) continue;
    const id = kasumiDriveState.ensureDriveIdForPath(entry.path);
    jobs.push({ id, entry, mimeType, coverFolder });
  }
  return jobs;
}

function refreshThumbnails(view: DriveEntry[] = []): void {
  pendingThumbnails.clear();
  const scope = new Map<number, ThumbnailJob>();
  if (session.unlocked.value && browsingVault.value) {
    const entries: KasumiTreeEntry[] = [];
    for (const entry of view) {
      const source = kasumiDriveState.getKasumiEntryByDriveId(entry.id);
      if (source) entries.push(source);
    }
    if (entries.length) session.warmWindow(entries);
    const current = thumbnailJobs(entries, null);
    const covers: ThumbnailJob[] = [];
    const remaining: ThumbnailJob[] = [];
    if (!session.searchQuery.value.trim()) {
      let budget = THUMBNAIL_CACHE_LIMIT;
      for (const folder of entries) {
        if (budget <= 0) break;
        if (!folder.isDirectory) continue;
        const children = session.getFolderEntries(folder.path);
        const jobs = thumbnailJobs(children, folder.path, Math.min(32, budget));
        budget -= Math.min(children.length, 32);
        const cover = jobs.shift();
        if (cover) covers.push(cover);
        for (const job of jobs) remaining.push(job);
      }
    }
    // Folder covers are visible on this level, ahead of the rest of their contents.
    for (const batch of [current, covers, remaining]) {
      for (const job of batch) scope.set(job.id, job);
    }
  }
  thumbnailScope = scope;

  for (const [id, controller] of activeThumbnails) {
    if (!scope.has(id)) controller.abort();
  }
  foldersWithCover.clear();
  evictableThumbnails.clear();
  for (const id of attemptedThumbnails) {
    if (keepThumbnailInView(id)) thumbnailLru.touch(id);
    else evictableThumbnails.add(id);
  }
  trimThumbnails();
  for (const [id, job] of scope) {
    if (!attemptedThumbnails.has(id)) pendingThumbnails.set(id, job);
  }
  drainThumbnails();
}

watch(session.unlocked, (isUnlocked) => {
  emit('unlocked-change', isUnlocked);
  browsingVault.value = isUnlocked;
  if (!isUnlocked) previewEntry.value = null;
});

watch([session.activeVault, session.activeCommit, session.unlocked], clearThumbnails);
watch(browsingVault, (open) => {
  if (!open) {
    session.warmWindow([]);
    refreshThumbnails();
  }
});
watch([previewEntry, activeAbort], ([preview, transfer]) => {
  if (preview || transfer) abortThumbnails();
  else drainThumbnails();
});

watch(
  [
    () => session.unlocked.value,
    () => browsingVault.value,
    () => session.activeVault.value?.id,
    () => session.currentPath.value,
    () => unlockTarget.value,
  ],
  ([isUnlocked, isBrowsing, activeVaultId, currentSubPath, pendingUnlock]) => {
    emit('browsing-change', isUnlocked && isBrowsing);
    if (pendingUnlock) return;
    const subPath = currentSubPath
      ? '/' + currentSubPath.split('/').filter(Boolean).map(encodeURIComponent).join('/')
      : '';
    const targetUrl =
      isUnlocked && isBrowsing && activeVaultId ? `/kasumi/${activeVaultId}${subPath}` : '/kasumi';
    if (props.embedded) {
      emit('url-change', targetUrl, false);
    } else if (route.path.startsWith('/kasumi') && route.path !== targetUrl) {
      void router.replace(targetUrl).catch(() => undefined);
    }
  },
);

function clearUnlockInputs(): void {
  unlockPhrase.value = '';
  unlockSalt.value = '';
}

function closeContextMenu(): void {
  contextMenu.value = null;
}

let backdropPress: { target: EventTarget; pointerId: number; releasedOutside: boolean } | null =
  null;

function onDialogBackdropPointerDown(event: PointerEvent): void {
  if (!event.isPrimary) return;
  const target = event.currentTarget;
  backdropPress =
    target && event.button === 0 && event.target === target
      ? { target, pointerId: event.pointerId, releasedOutside: false }
      : null;
}

function onDialogBackdropPointerUp(event: PointerEvent): void {
  if (backdropPress?.pointerId !== event.pointerId) return;
  // Touch and pen can deliver pointerup to the element that received pointerdown.
  const releaseTarget =
    event.pointerType === 'mouse'
      ? event.target
      : document.elementFromPoint(event.clientX, event.clientY);
  backdropPress.releasedOutside = releaseTarget === backdropPress.target;
}

function onDialogBackdropPointerCancel(event: PointerEvent): void {
  if (backdropPress?.pointerId === event.pointerId) backdropPress = null;
}

function onDialogBackdropClick(event: MouseEvent, close: () => void): void {
  const press = backdropPress;
  backdropPress = null;
  if (
    press?.releasedOutside &&
    press.target === event.currentTarget &&
    event.target === press.target
  )
    close();
}

function selectVault(vault: KasumiVaultRecord): void {
  closeContextMenu();
  selectedVaultId.value = vault.id;
}

function clearVaultSelection(): void {
  closeContextMenu();
  selectedVaultId.value = null;
}

function clampContextPosition(clientX: number, clientY: number): { x: number; y: number } {
  const maxWidth =
    typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
  const maxHeight =
    typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 720;
  return {
    x: Math.max(8, Math.min(clientX, maxWidth - 200)),
    y: Math.max(8, Math.min(clientY, maxHeight - 160)),
  };
}

function openWorkspaceContextMenu(event: MouseEvent): void {
  selectedVaultId.value = null;
  const { x, y } = clampContextPosition(event.clientX, event.clientY);
  contextMenu.value = {
    x,
    y,
    vault: null,
    opener: event.currentTarget as HTMLElement | null,
  };
}

function openVaultContextMenu(vault: KasumiVaultRecord, event: MouseEvent): void {
  selectedVaultId.value = vault.id;
  const { x, y } = clampContextPosition(event.clientX, event.clientY);
  contextMenu.value = {
    x,
    y,
    vault,
    opener: event.currentTarget as HTMLElement | null,
  };
}

function runContextMenuLink(): void {
  const opener = contextMenu.value?.opener ?? undefined;
  closeContextMenu();
  openLinkModal(opener);
}

function runContextMenuUnlockOrOpen(): void {
  const target = contextMenu.value;
  closeContextMenu();
  if (!target?.vault) return;
  openOrUnlockVault(target.vault, target.opener ?? undefined);
}

function runContextMenuLock(): void {
  closeContextMenu();
  handleLock();
}

function runContextMenuRemove(): void {
  const vault = contextMenu.value?.vault;
  closeContextMenu();
  if (!vault) return;
  openRemoveModal(vault);
}

function onWindowKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented || previewEntry.value) return;
  if (event.key === 'Escape') {
    if (contextMenu.value) {
      closeContextMenu();
      return;
    }
    if (removeTarget.value) {
      closeRemoveModal();
      return;
    }
    if (
      !browsingVault.value &&
      selectedVaultId.value !== null &&
      !showLinkModal.value &&
      !unlockTarget.value
    ) {
      selectedVaultId.value = null;
    }
    return;
  }
  if (event.key === 'Enter') {
    if (
      browsingVault.value ||
      selectedVaultId.value === null ||
      showLinkModal.value ||
      unlockTarget.value ||
      removeTarget.value ||
      contextMenu.value
    ) {
      return;
    }
    const target = event.target;
    if (
      target instanceof Element &&
      (target.closest('input, textarea, select, button, a, .vault-card') ||
        (target as HTMLElement).isContentEditable)
    ) {
      return;
    }
    const vault = session.vaults.value.find((item) => item.id === selectedVaultId.value);
    if (!vault) return;
    event.preventDefault();
    openOrUnlockVault(vault);
  }
}

function onDocumentPointerDown(event: PointerEvent): void {
  if (!contextMenu.value) return;
  const target = event.target as HTMLElement | null;
  if (!target?.closest('.kasumi-context-menu')) {
    closeContextMenu();
  }
}

onMounted(async () => {
  window.addEventListener('keydown', onWindowKeydown);
  document.addEventListener('pointerdown', onDocumentPointerDown);
  window.addEventListener('resize', closeContextMenu);
  emit('drive-state', kasumiDriveState);
  emit('unlocked-change', session.unlocked.value);
  emit('browsing-change', session.unlocked.value && browsingVault.value);
  if (!props.embedded) {
    void driveState.loadQuota();
    void driveState.loadStorageTargets();
  }
  try {
    await Promise.all([session.loadConfig(), session.loadVaults()]);
    if (disposed) return;
    vaultListLoaded = true;
    const path = pendingExternalPath ?? (!props.embedded ? route.path : undefined);
    if (path) applyExternalPath(path);
  } catch {
    // session.error exposes error state
  }
});

watch(
  () => route.path,
  (path) => {
    if (!props.embedded) applyExternalPath(path);
  },
);

onUnmounted(() => {
  disposed = true;
  session.warmWindow([]);
  window.removeEventListener('keydown', onWindowKeydown);
  document.removeEventListener('pointerdown', onDocumentPointerDown);
  window.removeEventListener('resize', closeContextMenu);
  closeContextMenu();
  closeUnlockModal();
  cancelActiveTransfer();
  previewEntry.value = null;
  clearThumbnails();
});

function openLinkModal(opener?: HTMLElement): void {
  linkOpener.value = opener ?? null;
  linkFolderInput.value = '';
  linkNameInput.value = '';
  linkIconPreset.value = 'folder-sync';
  linkError.value = null;
  showLinkModal.value = true;
}

function closeLinkModal(): void {
  showLinkModal.value = false;
}

async function submitLinkVault(): Promise<void> {
  if (!linkFolderInput.value.trim()) {
    linkError.value = 'Informe o link ou ID da pasta no Google Drive.';
    return;
  }
  linkSubmitting.value = true;
  linkError.value = null;
  try {
    const folder = linkFolderInput.value.trim();
    const name = linkNameInput.value.trim() || undefined;
    const rawPreset = linkIconPreset.value.trim();
    const iconPreset = rawPreset === '' ? 'folder' : rawPreset;
    const created =
      iconPreset !== 'folder-sync'
        ? await session.linkVault(folder, name, iconPreset)
        : await session.linkVault(folder, name);
    closeLinkModal();
    openUnlockModal(created, '', linkOpener.value ?? undefined);
  } catch (err: unknown) {
    linkError.value = err instanceof Error ? err.message : 'Falha ao vincular cofre Kasumi.';
  } finally {
    linkSubmitting.value = false;
  }
}

function openRemoveModal(vault: KasumiVaultRecord): void {
  removeTarget.value = vault;
  removeError.value = null;
}

function closeRemoveModal(): void {
  if (removingVault.value) return;
  removeTarget.value = null;
  removeError.value = null;
}

async function confirmRemoveVault(): Promise<void> {
  if (!removeTarget.value) return;
  removingVault.value = true;
  removeError.value = null;
  try {
    const removedId = removeTarget.value.id;
    await session.deleteVault(removedId);
    if (selectedVaultId.value === removedId) {
      selectedVaultId.value = null;
    }
    removeTarget.value = null;
  } catch (err: unknown) {
    removeError.value =
      err instanceof Error ? err.message : 'Não foi possível desvincular o cofre.';
  } finally {
    removingVault.value = false;
  }
}

function isVaultUnlocked(vault: KasumiVaultRecord): boolean {
  return session.unlocked.value && session.activeVault.value?.id === vault.id;
}

function openOrUnlockVault(vault: KasumiVaultRecord, opener?: HTMLElement): void {
  if (isVaultUnlocked(vault)) {
    browsingVault.value = true;
    return;
  }
  openUnlockModal(vault, '', opener);
}

function showVaultList(): void {
  previewEntry.value = null;
  browsingVault.value = false;
  selectedVaultId.value = null;
  session.setSearchQuery('');
}

function applyExternalPath(pathname: string): void {
  if (!vaultListLoaded) {
    pendingExternalPath = pathname;
    return;
  }
  pendingExternalPath = undefined;
  if (pathname === '/kasumi' || pathname === '/kasumi/') {
    closeUnlockModal();
    showVaultList();
    return;
  }
  if (!pathname.startsWith('/kasumi/')) return;
  const [idPart, ...segments] = pathname.slice('/kasumi/'.length).split('/');
  const id = Number(idPart);
  const target =
    /^\d+$/.test(idPart ?? '') && Number.isSafeInteger(id)
      ? session.vaults.value.find((vault) => vault.id === id)
      : undefined;
  if (!target) {
    closeUnlockModal();
    showVaultList();
    if (props.embedded) emit('url-change', '/kasumi', true);
    else void router.replace('/kasumi');
    return;
  }
  const subPath = segments
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join('/');
  if (isVaultUnlocked(target)) {
    closeUnlockModal();
    browsingVault.value = true;
    session.navigateTo(subPath);
  } else {
    openUnlockModal(target, subPath);
    showVaultList();
  }
}

function handleStandaloneViewChange(
  view: 'drive' | 'trash' | 'computer' | 'pubshare' | 'kasumi',
): void {
  if (view === 'pubshare') {
    void router.push('/pubshare');
    return;
  }
  if (view === 'drive' || view === 'trash' || view === 'computer') {
    void router.push('/drive/home');
  }
}

function openUnlockModal(vault: KasumiVaultRecord, subPath = '', opener?: HTMLElement): void {
  closeUnlockModal();
  unlockOpener.value = opener ?? null;
  unlockSubPath = subPath;
  unlockTarget.value = vault;
  unlockError.value = null;
  clearUnlockInputs();
}

function closeUnlockModal(): void {
  unlockAttempt.value?.abort();
  unlockAttempt.value = null;
  unlockTarget.value = null;
  unlockSubPath = '';
  unlockError.value = null;
  clearUnlockInputs();
}

async function submitUnlock(): Promise<void> {
  if (!unlockTarget.value || unlockAttempt.value) return;
  const controller = new AbortController();
  unlockAttempt.value = controller;
  unlockError.value = null;
  try {
    await session.unlockWithPassword(
      unlockTarget.value,
      unlockPhrase.value,
      unlockSalt.value,
      controller.signal,
    );
    if (controller.signal.aborted) return;
    browsingVault.value = true;
    if (unlockSubPath) session.navigateTo(unlockSubPath);
    closeUnlockModal();
  } catch (err: unknown) {
    if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError'))
      return;
    unlockError.value =
      err instanceof Error ? err.message : 'Não foi possível desbloquear o cofre.';
  } finally {
    if (unlockAttempt.value === controller) unlockAttempt.value = null;
  }
}

function handleLock(): void {
  closeUnlockModal();
  cancelActiveTransfer();
  previewEntry.value = null;
  browsingVault.value = false;
  clearThumbnails();
  session.lock();
}

function cancelActiveTransfer(): void {
  if (activeAbort.value) {
    activeAbort.value.abort();
    activeAbort.value = null;
  }
}

function openPreview(entry: DriveEntry, opener?: DialogOpener): void {
  if (entry.kind !== 'file') return;
  previewOpener.value = opener ?? null;
  previewEntry.value = entry;
}

async function decryptKasumiBlob(
  entry: DriveEntry,
  signal: AbortSignal,
  onProgress?: (progress: { loaded: number; total: number }) => void,
): Promise<Blob> {
  const treeEntry = kasumiDriveState.getKasumiEntryByDriveId(entry.id);
  if (!treeEntry || treeEntry.isDirectory) {
    throw new Error('Arquivo Kasumi indisponível.');
  }
  return session.readFileBlob(treeEntry.row, inferKasumiMimeType(treeEntry.name), {
    signal,
    silent: true,
    onProgress: onProgress
      ? (p) => onProgress({ loaded: p.loadedBytes, total: p.totalBytes })
      : undefined,
  });
}

function getPlayableKasumiEntry(entry: DriveEntry) {
  const treeEntry = kasumiDriveState.getKasumiEntryByDriveId(entry.id);
  if (!treeEntry || treeEntry.isDirectory || treeEntry.storageKind !== 'chunked') {
    return null;
  }
  const dot = treeEntry.name.lastIndexOf('.');
  const ext = dot >= 0 ? treeEntry.name.slice(dot + 1).toLowerCase() : '';
  if ((ext !== 'mp4' && ext !== 'm4v') || !supportsKasumiMp4Mse()) {
    return null;
  }
  return session.getChunkedFileEntry(treeEntry.row.hashHex);
}

watch(previewEntry, (entry, _previous, onCleanup) => {
  const chunkedEntry = entry && getPlayableKasumiEntry(entry);
  if (!chunkedEntry) return;
  const controller = new AbortController();
  readPreviewChunk = preloadKasumiVideoStart(
    chunkedEntry,
    session.readFastCdcChunk,
    controller.signal,
  );
  onCleanup(() => {
    controller.abort();
    readPreviewChunk = null;
  });
});

function attachKasumiVideoStream(
  videoEl: HTMLVideoElement,
  entry: DriveEntry,
  onError: (err: Error) => void,
  startPlayback: () => void,
): { destroy: () => void } | null {
  const chunkedEntry = getPlayableKasumiEntry(entry);
  if (!chunkedEntry) {
    return null;
  }
  return attachKasumiMp4Stream({
    videoEl,
    entry: chunkedEntry,
    readChunk: readPreviewChunk ?? session.readFastCdcChunk,
    onError,
    startPlayback,
  });
}

async function downloadEntry(entry: DriveEntry): Promise<void> {
  if (entry.kind !== 'file') return;
  const treeEntry = kasumiDriveState.getKasumiEntryByDriveId(entry.id);
  if (!treeEntry) return;

  cancelActiveTransfer();
  const controller = new AbortController();
  activeAbort.value = controller;

  try {
    const safeDownloadName = safeDownloadFilename(treeEntry.name, 'download');
    if (treeEntry.storageKind === 'chunked') {
      const writable = await openDownloadWritable(
        safeDownloadName,
        treeEntry.sizeBytes,
        controller.signal,
      );
      if (writable) {
        await session.saveChunkedFile(treeEntry.row, writable, controller.signal);
        return;
      }
    }
    requireBufferedLimit(treeEntry.sizeBytes);
    const blob = await session.readFileBlob(treeEntry.row, inferKasumiMimeType(treeEntry.name), {
      signal: controller.signal,
    });
    controller.signal.throwIfAborted();
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeDownloadName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err: unknown) {
    if (!(err instanceof DOMException && err.name === 'AbortError')) {
      session.error.value =
        err instanceof Error ? err.message : 'Falha ao baixar arquivo do cofre Kasumi.';
    }
  } finally {
    if (activeAbort.value === controller) {
      activeAbort.value = null;
    }
  }
}

defineExpose({
  openLinkModal,
  lock: handleLock,
  showVaultList,
  applyExternalPath,
  reload: () => session.loadVaults(),
  driveState: kasumiDriveState,
});
</script>

<template>
  <div class="kasumi-page" :class="{ embedded }">
    <template v-if="embedded">
      <div v-if="session.error.value" class="kasumi-banner error">
        <span>{{ session.error.value }}</span>
        <button class="banner-close" type="button" @click="session.error.value = null">
          Fechar
        </button>
      </div>

      <div v-if="session.transferProgress.value" class="kasumi-transfer-bar">
        <span>
          {{ session.transferProgress.value.fileName }} —
          {{ Math.round(session.transferProgress.value.percent) }}% · {{ formattedSpeed }}
        </span>
        <button v-if="activeAbort" class="kasumi-btn" type="button" @click="cancelActiveTransfer">
          Cancelar
        </button>
      </div>

      <DriveFileList
        v-if="session.unlocked.value && browsingVault"
        :state="kasumiDriveState"
        :locked="false"
        readonly-mode
        :thumbnail-source="thumbnailsById"
        @thumbnail-window="refreshThumbnails"
        @preview="openPreview"
        @download="downloadEntry"
      />

      <div
        v-else
        class="kasumi-vaults-view"
        @click="clearVaultSelection"
        @contextmenu.prevent="openWorkspaceContextMenu"
      >
        <div class="grid-sort-header">
          <button class="sort-dropdown-btn" type="button" @click.stop="toggleVaultSort">
            {{ vaultSortLabel }}
            <span class="material-symbols-outlined sort-icon-small">{{ vaultSortIcon }}</span>
          </button>
        </div>

        <p v-if="session.loading.value" class="state">Carregando...</p>

        <div v-else-if="session.vaults.value.length === 0" class="empty-vaults">
          <p class="state">
            Compartilhe a pasta do cofre Kasumi no Google Drive como Leitor com a Service Account
            exibida em <strong>Vincular cofre</strong>.
          </p>
          <button
            class="kasumi-btn primary"
            type="button"
            @click.stop="openLinkModal($event.currentTarget as HTMLElement)"
          >
            Vincular cofre
          </button>
        </div>

        <div v-else class="vault-cards">
          <KasumiVaultTile
            v-for="vault in sortedVaults"
            :key="vault.id"
            :vault="vault"
            :unlocked="isVaultUnlocked(vault)"
            :selected="selectedVaultId === vault.id"
            @select="selectVault(vault)"
            @open="openOrUnlockVault(vault, $event)"
            @lock="handleLock"
            @remove="openRemoveModal(vault)"
            @contextmenu.prevent.stop="openVaultContextMenu(vault, $event)"
          />
        </div>
      </div>
    </template>

    <DriveShell
      v-else
      :state="driveState"
      :locked="false"
      kasumi-active
      :kasumi-state="kasumiDriveState"
      :kasumi-unlocked="session.unlocked.value"
      :kasumi-browsing="browsingVault"
      @kasumi-link="openLinkModal"
      @kasumi-lock="handleLock"
      @kasumi-vaults="showVaultList"
      @view-change="handleStandaloneViewChange"
      @refresh="session.loadVaults()"
    >
      <div class="drive-workspace">
        <div v-if="session.error.value" class="kasumi-banner error">
          <span>{{ session.error.value }}</span>
          <button class="banner-close" type="button" @click="session.error.value = null">
            Fechar
          </button>
        </div>

        <div v-if="session.transferProgress.value" class="kasumi-transfer-bar">
          <span>
            {{ session.transferProgress.value.fileName }} —
            {{ Math.round(session.transferProgress.value.percent) }}% · {{ formattedSpeed }}
          </span>
          <button v-if="activeAbort" class="kasumi-btn" type="button" @click="cancelActiveTransfer">
            Cancelar
          </button>
        </div>

        <DriveFileList
          v-if="session.unlocked.value && browsingVault"
          :state="kasumiDriveState"
          :locked="false"
          readonly-mode
          :thumbnail-source="thumbnailsById"
          @thumbnail-window="refreshThumbnails"
          @preview="openPreview"
          @download="downloadEntry"
        />

        <div
          v-else
          class="kasumi-vaults-view"
          @click="clearVaultSelection"
          @contextmenu.prevent="openWorkspaceContextMenu"
        >
          <div class="grid-sort-header">
            <button class="sort-dropdown-btn" type="button" @click.stop="toggleVaultSort">
              {{ vaultSortLabel }}
              <span class="material-symbols-outlined sort-icon-small">{{ vaultSortIcon }}</span>
            </button>
          </div>

          <p v-if="session.loading.value" class="state">Carregando...</p>

          <div v-else-if="session.vaults.value.length === 0" class="empty-vaults">
            <p class="state">
              Compartilhe a pasta do cofre Kasumi no Google Drive como Leitor com a Service Account
              exibida em <strong>Vincular cofre</strong>.
            </p>
            <button
              class="kasumi-btn primary"
              type="button"
              @click.stop="openLinkModal($event.currentTarget as HTMLElement)"
            >
              Vincular cofre
            </button>
          </div>

          <div v-else class="vault-cards">
            <KasumiVaultTile
              v-for="vault in sortedVaults"
              :key="vault.id"
              :vault="vault"
              :unlocked="isVaultUnlocked(vault)"
              :selected="selectedVaultId === vault.id"
              @select="selectVault(vault)"
              @open="openOrUnlockVault(vault, $event)"
              @lock="handleLock"
              @remove="openRemoveModal(vault)"
              @contextmenu.prevent.stop="openVaultContextMenu(vault, $event)"
            />
          </div>
        </div>
      </div>
    </DriveShell>

    <!-- Link Vault Dialog -->
    <div
      v-if="showLinkModal"
      class="dialog-backdrop"
      @pointerdown.capture="onDialogBackdropPointerDown"
      @pointerup.capture="onDialogBackdropPointerUp"
      @pointercancel.capture="onDialogBackdropPointerCancel"
      @click="onDialogBackdropClick($event, closeLinkModal)"
    >
      <div
        ref="linkDialog"
        class="dialog-card"
        role="dialog"
        aria-modal="true"
        aria-label="Vincular cofre Kasumi"
        tabindex="-1"
      >
        <div class="dialog-header">
          <h3>Vincular cofre Kasumi</h3>
          <button class="close-btn" type="button" aria-label="Fechar" @click="closeLinkModal">
            <span class="material-symbols-outlined">close</span>
          </button>
        </div>
        <form class="dialog-body" @submit.prevent="submitLinkVault">
          <p class="dialog-desc">
            Compartilhe a pasta raiz do cofre no Google Drive como Leitor com
            <code>{{ session.config.value?.service_account_email || 'a Service Account' }}</code>
            e informe o link ou ID abaixo.
          </p>
          <div v-if="linkError" class="error-msg">{{ linkError }}</div>
          <label class="field-label">
            Link ou ID da pasta do Google Drive
            <input
              v-model="linkFolderInput"
              class="dialog-input"
              data-initial-focus
              type="text"
              placeholder="https://drive.google.com/drive/folders/..."
              required
            />
          </label>
          <label class="field-label">
            Nome de exibição (opcional)
            <input
              v-model="linkNameInput"
              class="dialog-input"
              type="text"
              placeholder="Ex.: Backup Desktop"
            />
          </label>
          <FolderIconPicker v-model="linkIconPreset" :disabled="linkSubmitting" />
          <div class="dialog-actions">
            <button class="kasumi-btn" type="button" @click="closeLinkModal">Cancelar</button>
            <button class="kasumi-btn primary" type="submit" :disabled="linkSubmitting">
              {{ linkSubmitting ? 'Vinculando...' : 'Vincular' }}
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- Unlock Vault Dialog -->
    <div
      v-if="unlockTarget"
      class="dialog-backdrop"
      @pointerdown.capture="onDialogBackdropPointerDown"
      @pointerup.capture="onDialogBackdropPointerUp"
      @pointercancel.capture="onDialogBackdropPointerCancel"
      @click="onDialogBackdropClick($event, closeUnlockModal)"
    >
      <div
        ref="unlockDialog"
        class="dialog-card"
        role="dialog"
        aria-modal="true"
        aria-label="Desbloquear cofre Kasumi"
        tabindex="-1"
      >
        <div class="dialog-header">
          <h3>Desbloquear "{{ unlockTarget.name }}"</h3>
          <button class="close-btn" type="button" aria-label="Fechar" @click="closeUnlockModal">
            <span class="material-symbols-outlined">close</span>
          </button>
        </div>
        <form class="dialog-body" @submit.prevent="submitUnlock">
          <p class="dialog-desc">A decifragem acontece localmente em memória no navegador.</p>
          <div v-if="unlockError" class="error-msg" role="alert">{{ unlockError }}</div>
          <label class="field-label">
            Frase do cofre
            <input
              v-model="unlockPhrase"
              class="dialog-input"
              data-initial-focus
              name="phrase"
              type="password"
              autocomplete="off"
              required
            />
          </label>
          <label class="field-label">
            Salt do cofre
            <input
              v-model="unlockSalt"
              class="dialog-input"
              name="salt"
              type="password"
              autocomplete="off"
              required
            />
          </label>
          <div class="dialog-actions">
            <button class="kasumi-btn" type="button" @click="closeUnlockModal">Cancelar</button>
            <button
              class="kasumi-btn primary"
              type="submit"
              :disabled="Boolean(unlockAttempt)"
              :aria-label="unlockAttempt ? 'Descriptografando…' : undefined"
              :aria-busy="Boolean(unlockAttempt)"
            >
              <span v-if="unlockAttempt" class="spinner-small" aria-hidden="true"></span>
              <template v-else>Desbloquear</template>
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- Remove Vault Confirmation Dialog -->
    <div
      v-if="removeTarget"
      class="dialog-backdrop"
      @pointerdown.capture="onDialogBackdropPointerDown"
      @pointerup.capture="onDialogBackdropPointerUp"
      @pointercancel.capture="onDialogBackdropPointerCancel"
      @click="onDialogBackdropClick($event, closeRemoveModal)"
    >
      <div class="dialog-card" role="dialog" aria-modal="true" aria-label="Remover cofre Kasumi">
        <div class="dialog-header">
          <h3>Remover vínculo</h3>
          <button class="close-btn" type="button" @click="closeRemoveModal">
            <span class="material-symbols-outlined">close</span>
          </button>
        </div>
        <div class="dialog-body">
          <p class="dialog-desc">
            Deseja remover o vínculo de <strong>{{ removeTarget.name }}</strong
            >? Os arquivos no Google Drive não serão alterados.
          </p>
          <div v-if="removeError" class="error-msg">{{ removeError }}</div>
          <div class="dialog-actions">
            <button
              class="kasumi-btn"
              type="button"
              :disabled="removingVault"
              @click="closeRemoveModal"
            >
              Cancelar
            </button>
            <button
              class="kasumi-btn danger"
              type="button"
              :disabled="removingVault"
              @click="confirmRemoveVault"
            >
              {{ removingVault ? 'Removendo...' : 'Remover vínculo' }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <div
      v-if="contextMenu"
      class="kasumi-context-menu"
      role="menu"
      aria-label="Ações do Kasumi"
      :style="{ top: `${contextMenu.y}px`, left: `${contextMenu.x}px` }"
      @click.stop
    >
      <template v-if="contextMenu.vault === null">
        <button
          class="kasumi-context-item"
          type="button"
          role="menuitem"
          @click="runContextMenuLink"
        >
          <span class="material-symbols-outlined">add_link</span>
          Vincular cofre
        </button>
      </template>
      <template v-else>
        <button
          class="kasumi-context-item"
          type="button"
          role="menuitem"
          @click="runContextMenuUnlockOrOpen"
        >
          <span class="material-symbols-outlined">
            {{ isVaultUnlocked(contextMenu.vault) ? 'folder_open' : 'lock_open' }}
          </span>
          {{ isVaultUnlocked(contextMenu.vault) ? 'Abrir' : 'Desbloquear' }}
        </button>
        <button
          v-if="isVaultUnlocked(contextMenu.vault)"
          class="kasumi-context-item"
          type="button"
          role="menuitem"
          @click="runContextMenuLock"
        >
          <span class="material-symbols-outlined">lock</span>
          Trancar cofre
        </button>
        <div class="kasumi-context-divider"></div>
        <button
          class="kasumi-context-item danger"
          type="button"
          role="menuitem"
          @click="runContextMenuRemove"
        >
          <span class="material-symbols-outlined">delete</span>
          Remover
        </button>
      </template>
    </div>

    <MediaViewer
      v-if="previewEntry"
      :entry="previewEntry"
      :opener="previewOpener"
      :playlist="previewPlaylist"
      :thumbnail-url="previewThumbnail"
      readonly-mode
      retry-muted-on-playback-block
      :decrypt-blob="decryptKasumiBlob"
      :attach-video-stream="attachKasumiVideoStream"
      @close="previewEntry = null"
      @download="downloadEntry"
      @change="previewEntry = $event"
    />
  </div>
</template>

<style scoped>
.kasumi-page {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--default-content-bg);
  color: var(--default-text);
  font-family: 'Segoe UI', sans-serif;
}

.kasumi-page.embedded {
  flex: 1;
}

.drive-workspace {
  position: relative;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--default-content-bg);
}

.kasumi-banner.error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 16px;
  border-bottom: 1px solid #d93025;
  background: rgba(217, 48, 37, 0.14);
  color: #f28b82;
  font-size: 13px;
}

.banner-close {
  border: 1px solid var(--default-border);
  border-radius: 0;
  background: var(--default-surface);
  color: var(--default-text);
  padding: 4px 10px;
  font-size: 12px;
}

.kasumi-transfer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--default-border);
  background: var(--default-surface);
  font-size: 12px;
  color: var(--default-muted);
}

.kasumi-vaults-view {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 8px 12px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--default-workspace-bg);
  color: var(--default-workspace-text);
  box-sizing: border-box;
}

.grid-sort-header {
  display: flex;
  align-items: center;
  position: relative;
  min-height: 30px;
  margin: 0;
  border-bottom: 1px solid var(--default-workspace-border);
}

.sort-dropdown-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 16px;
  height: 40px;
  border: 1px solid transparent;
  border-radius: 0;
  background: transparent;
  color: var(--default-workspace-muted);
  font-family: inherit;
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
}

.sort-dropdown-btn:hover {
  background: var(--default-context-hover);
  border-color: var(--default-context-border);
  color: var(--default-workspace-text);
}

.sort-icon-small {
  font-size: 16px;
}

.kasumi-context-menu {
  position: fixed;
  z-index: 2100;
  min-width: 188px;
  padding: 4px;
  border: 1px solid var(--default-border-strong);
  background: var(--default-surface);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
}

.kasumi-context-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border: 0;
  background: transparent;
  color: var(--default-text);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}

.kasumi-context-item:hover {
  background: var(--default-hover);
}

.kasumi-context-item .material-symbols-outlined {
  font-size: 17px;
  color: var(--default-muted);
}

.kasumi-context-item.danger {
  color: #f28b82;
}

.kasumi-context-item.danger .material-symbols-outlined {
  color: #f28b82;
}

.kasumi-context-divider {
  height: 1px;
  margin: 4px 0;
  background: var(--default-border);
}

.state {
  color: var(--default-muted);
  font-size: 13px;
}

.empty-vaults {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 12px;
  padding: 12px 0;
}

.vault-cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, 160px);
  gap: 6px;
  align-content: start;
  align-items: start;
}

.dialog-backdrop {
  position: fixed;
  inset: 0;
  z-index: 4000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(0, 0, 0, 0.55);
}

.dialog-card {
  width: 100%;
  max-width: 460px;
  max-height: calc(100vh - 32px);
  overflow-y: auto;
  border: 1px solid var(--default-context-border);
  border-radius: 0;
  background: var(--default-context-bg);
  color: var(--default-text);
  box-shadow: var(--default-context-shadow);
}

.dialog-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 16px;
  border-bottom: 1px solid var(--default-border);
}

.dialog-header h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 500;
}

.close-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: 0;
  background: transparent;
  color: var(--default-muted);
}

.close-btn:hover {
  background: var(--default-context-hover);
  color: var(--default-text);
}

.dialog-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
}

.dialog-desc {
  margin: 0;
  font-size: 13px;
  color: var(--default-muted);
}

.dialog-desc code {
  color: var(--default-text);
  word-break: break-all;
}

.field-label {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
  color: var(--default-muted);
}

.dialog-input {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--default-border-strong);
  border-radius: 0;
  background: var(--default-window-bg);
  color: var(--default-text);
  outline: none;
}

.dialog-input:focus {
  border-color: var(--default-accent);
}

.dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}

.kasumi-btn {
  padding: 7px 14px;
  border: 1px solid var(--default-border-strong);
  border-radius: 0;
  background: var(--default-workspace-surface-alt);
  color: var(--default-text);
  font-size: 13px;
  cursor: pointer;
}

.kasumi-btn:hover:not(:disabled) {
  background: var(--default-context-hover);
  border-color: var(--default-item-selected-border);
}

.kasumi-btn.primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 112px;
  border-color: var(--default-accent);
  background: var(--default-accent);
  color: #10202d;
  font-weight: 500;
}

.spinner-small {
  display: inline-block;
  flex-shrink: 0;
  width: 16px;
  height: 16px;
  border: 2px solid rgba(16, 32, 45, 0.25);
  border-top-color: #10202d;
  border-radius: 50%;
  animation: kasumi-spin 0.8s linear infinite;
}

@keyframes kasumi-spin {
  to {
    transform: rotate(360deg);
  }
}

.kasumi-btn.primary:hover:not(:disabled) {
  background: #d0d0d0;
  border-color: #d0d0d0;
  color: #10202d;
}

.kasumi-btn.danger {
  border-color: rgba(242, 139, 130, 0.35);
  background: transparent;
  color: #f28b82;
}

.kasumi-btn.danger:hover:not(:disabled) {
  border-color: #d93025;
  background: rgba(217, 48, 37, 0.16);
  color: #f28b82;
}

.kasumi-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.error-msg {
  padding: 8px 10px;
  border: 1px solid #d93025;
  background: rgba(217, 48, 37, 0.14);
  color: #f28b82;
  font-size: 12px;
}

@media (max-width: 768px) {
  .vault-cards {
    grid-template-columns: repeat(auto-fill, minmax(136px, 1fr));
    justify-items: center;
    gap: 8px;
  }
}
</style>
