import { normalizeSearchText } from '@/shared/utils/search-text';
import { safeDownloadFilename } from '@/shared/utils/safe-media';
import { entryTimestamp } from '@/entities/drive-entry/model/drive-state';
import { computed, ref, type Ref } from 'vue';
import type {
  BreadcrumbItem,
  DriveEntry,
  DriveState,
  QuotaState,
  StorageTarget,
} from '@/entities/drive-entry/model/drive-state';
import {
  sortEntries,
  type FileSortColumn,
  type SortDirection,
} from '@/entities/drive-entry/lib/file-list-sort';
import { previewKind } from '@/entities/drive-entry/lib/preview-kind';
import { formatBytes } from '@/shared/utils/format-bytes';
import { isSafeThumbnailDisplayUrl } from '@/shared/utils/safe-media';
import * as pubshareApi from '@/entities/pubshare/api/pubshare-api';
import type { PubshareConfig, PubshareItem } from '@/entities/pubshare/api/pubshare-api';

type DisplayMode = 'list' | 'grid';

const DISPLAY_MODE_KEY = 'nanika.pubshare.view-mode';

export interface PubshareState extends DriveState {
  catalogError: Ref<string | null>;
  readonly config: Ref<PubshareConfig | null>;
  readonly previewFile: Ref<DriveEntry | null>;
  readonly thumbnails: Ref<Record<number, string>>;
  readonly isDownloading: Ref<boolean>;
  readonly downloadProgress: Ref<number>;
  readonly loading: Ref<boolean>;
  reload: (config?: PubshareConfig | null) => Promise<boolean>;
  downloadFile: (entry: DriveEntry) => Promise<void>;
  setThumbnail: (fileId: number, thumbnail: string) => void;
  getEntryByPublicId: (publicId: string) => Promise<DriveEntry | null>;
  openFile: (entry: DriveEntry) => void;
  closeFile: () => void;
  applyExternalFolder: (folderId: number | null) => void;
  setDetailsPaneOpen: (open: boolean) => void;
}

function readDisplayMode(): DisplayMode {
  try {
    return localStorage.getItem(DISPLAY_MODE_KEY) === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function toEntry(item: PubshareItem): DriveEntry {
  const folder = item.is_folder;
  return {
    id: item.id,
    kind: folder ? 'folder' : 'file',
    encryptedName: item.name,
    decryptedName: item.name,
    mimeType: item.mime_type,
    sizeBytes: item.size_bytes,
    sizeFormatted: folder ? '—' : formatBytes(item.size_bytes),
    modifiedAt: formatDate(item.updated_at),
    modifiedAtMs: entryTimestamp(item.updated_at),
    owner: 'Pubshare',
    storageProvider: 'local',
    parentId: item.parent_id,
    shareUuid: item.public_id,
    pubsharePlaintext: true,
    pubshareUrl: pubshareApi.contentUrl(item.id),
    pubshareDownloadUrl: pubshareApi.downloadUrl(item.id),
    pubshareThumbnailUrl: item.has_thumbnail ? pubshareApi.thumbnailUrl(item.id) : undefined,
    ...(folder && item.icon ? { folderIcon: item.icon } : {}),
  };
}

export function createPubshareState(): PubshareState {
  const allEntries = ref<DriveEntry[]>([]);
  const entries = allEntries;
  const currentFolderId = ref<number | null>(null);
  const searchQuery = ref('');
  const sortColumn = ref<FileSortColumn>('name');
  const sortDirection = ref<SortDirection>('asc');
  const foldersMode = ref<'mixed' | 'top'>('mixed');
  const displayMode = ref<DisplayMode>(readDisplayMode());
  const selectedKeys = ref<Set<string>>(new Set());
  const loading = ref(true);
  const isLoading = loading;
  const error = ref<string | null>(null);
  const catalogError = ref<string | null>(null);
  const config = ref<PubshareConfig | null>(null);
  const previewFile = ref<DriveEntry | null>(null);
  const thumbnails = ref<Record<number, string>>({});
  const isDownloading = ref(false);
  const downloadProgress = ref(0);
  const detailsPaneOpen = ref(true);
  const storageTargets = ref<StorageTarget[]>([]);
  const pinnedFolderIds = ref<number[]>([]);
  const pinnedFoldersLoading = ref(false);
  const pinnedFoldersError = ref<string | null>(null);
  const trashEntries = ref<DriveEntry[]>([]);
  const viewMode = ref<'drive' | 'trash'>('drive');
  const storageProvider = ref<'local' | 'google_drive'>('local');
  const linkedAccounts = ref<
    Array<{
      id: number;
      accountEmail: string;
      accountPicture?: string;
      status: 'ready' | 'unlinking';
    }>
  >([]);

  const historyStack = ref<Array<number | null>>([null]);
  const historyIndex = ref(0);
  const canGoBack = computed(() => historyIndex.value > 0);
  const canGoForward = computed(() => historyIndex.value < historyStack.value.length - 1);
  const canGoUp = computed(() => currentFolderId.value !== null);

  const currentEntries = computed(() => {
    const query = normalizeSearchText(searchQuery.value.trim());
    const filtered = allEntries.value.filter((entry) => {
      if (entry.parentId !== currentFolderId.value) return false;
      if (!query) return true;
      return normalizeSearchText(entry.decryptedName ?? entry.encryptedName).includes(query);
    });
    const sorted = sortEntries(filtered, sortColumn.value, sortDirection.value, foldersMode.value);
    if (currentFolderId.value === null) return sorted;
    const currentFolder = allEntries.value.find(
      (entry) => entry.kind === 'folder' && entry.id === currentFolderId.value,
    );
    const parentEntry: DriveEntry = {
      id: -9999,
      kind: 'folder',
      encryptedName: '..',
      decryptedName: '..',
      parentId: currentFolder?.parentId ?? null,
      sizeBytes: 0,
      storageProvider: 'local',
    };
    return [parentEntry, ...sorted];
  });

  const currentPath = computed<BreadcrumbItem[]>(() => {
    const folders = new Map(
      allEntries.value.filter((entry) => entry.kind === 'folder').map((entry) => [entry.id, entry]),
    );
    const ancestors: BreadcrumbItem[] = [];
    let current = currentFolderId.value;
    while (current !== null) {
      const folder = folders.get(current);
      if (!folder) break;
      ancestors.push({
        id: folder.id,
        name: folder.decryptedName ?? folder.encryptedName,
      });
      current = folder.parentId;
    }
    return [{ id: null, name: 'Pubshare' }, ...ancestors.reverse()];
  });

  const selectedEntries = computed(() =>
    allEntries.value.filter((entry) => selectedKeys.value.has(`${entry.kind}-${entry.id}`)),
  );

  const visibleTrashEntries = computed<DriveEntry[]>(() => []);

  const quota = computed<QuotaState>(() => ({
    usedBytes: config.value?.used_bytes ?? 0,
    maxBytes: config.value?.capacity_bytes ?? 0,
    usedFiles: 0,
    maxFiles: 0,
    gdriveUsedBytes: 0,
    gdriveMaxBytes: 0,
  }));

  function clearSelection(): void {
    selectedKeys.value = new Set();
  }

  function toggleSelection(kind: 'file' | 'folder', id: number): void {
    const key = `${kind}-${id}`;
    const next = new Set(selectedKeys.value);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    selectedKeys.value = next;
  }

  async function reload(nextConfig?: PubshareConfig | null): Promise<boolean> {
    loading.value = true;
    error.value = null;
    catalogError.value = null;
    try {
      if (nextConfig) config.value = nextConfig;
      const [tree, resolvedConfig] = await Promise.all([
        pubshareApi.getTree(),
        nextConfig ? Promise.resolve(nextConfig) : pubshareApi.getConfig(),
      ]);
      config.value = resolvedConfig;
      allEntries.value = tree.items.map(toEntry);
      selectedKeys.value = new Set();
      thumbnailFailures.clear();
      pruneThumbnails();
      loadThumbnailsForCurrentEntries();
      prewarmThumbnails();
      return true;
    } catch (cause) {
      catalogError.value =
        'Não foi possível carregar o Pubshare. Verifique sua conexão e tente novamente.';
      error.value =
        cause instanceof Error ? cause.message : 'Não foi possível carregar o Pubshare.';
      allEntries.value = [];
      return false;
    } finally {
      loading.value = false;
    }
  }

  function isPubsharePreviewMedia(entry: DriveEntry): boolean {
    if (entry.kind !== 'file' || entry.isHidden) return false;
    if (entry.pubshareThumbnailUrl) return isSafeThumbnailDisplayUrl(entry.pubshareThumbnailUrl);
    const kind = previewKind(entry);
    if (kind === 'image') {
      return Boolean(entry.pubshareUrl && isSafeThumbnailDisplayUrl(entry.pubshareUrl));
    }
    return kind === 'video';
  }

  function folderPreviewCandidateIds(): Set<number> {
    const firstMediaByFolder = new Map<number, number>();
    const firstImageByFolder = new Map<number, number>();
    for (const entry of allEntries.value) {
      if (entry.parentId === null || !isPubsharePreviewMedia(entry)) continue;
      if (!firstMediaByFolder.has(entry.parentId)) {
        firstMediaByFolder.set(entry.parentId, entry.id);
      }
      if (!firstImageByFolder.has(entry.parentId) && !entry.mimeType?.startsWith('video/')) {
        firstImageByFolder.set(entry.parentId, entry.id);
      }
    }
    const candidates = new Set<number>();
    for (const id of firstMediaByFolder.values()) candidates.add(id);
    for (const id of firstImageByFolder.values()) candidates.add(id);
    return candidates;
  }

  function loadThumbnailsForCurrentEntries(): void {
    const visibleFolderIds = new Set(
      currentEntries.value.filter((entry) => entry.kind === 'folder').map((entry) => entry.id),
    );
    const previewCandidates = folderPreviewCandidateIds();
    for (const entry of currentEntries.value) {
      if (entry.kind === 'file') loadThumbnail(entry, true);
    }
    if (visibleFolderIds.size > 0 && previewCandidates.size > 0) {
      for (const entry of allEntries.value) {
        if (
          entry.kind === 'file' &&
          entry.parentId !== null &&
          visibleFolderIds.has(entry.parentId) &&
          previewCandidates.has(entry.id)
        ) {
          loadThumbnail(entry, true);
        }
      }
    }
  }

  function loadThumbnail(entry: DriveEntry, priority = false): void {
    if (entry.kind !== 'file' || thumbnails.value[entry.id] || thumbnailFailures.has(entry.id)) {
      return;
    }
    if (entry.pubshareThumbnailUrl) {
      if (isSafeThumbnailDisplayUrl(entry.pubshareThumbnailUrl)) {
        thumbnails.value = { ...thumbnails.value, [entry.id]: entry.pubshareThumbnailUrl };
      }
      return;
    }
    const kind = previewKind(entry);
    if (kind === 'image') {
      if (entry.pubshareUrl && isSafeThumbnailDisplayUrl(entry.pubshareUrl)) {
        thumbnails.value = { ...thumbnails.value, [entry.id]: entry.pubshareUrl };
      }
      return;
    }
    if (kind === 'video') {
      void generateVideoThumbnail(entry, priority);
    }
  }

  const MAX_VIDEO_THUMBNAIL_CONCURRENCY = 2;
  const thumbnailJobs = new Set<number>();
  const thumbnailFailures = new Set<number>();
  let activeVideoThumbnails = 0;
  const videoThumbnailWaiters: Array<() => void> = [];

  async function acquireVideoThumbnailSlot(): Promise<void> {
    if (activeVideoThumbnails < MAX_VIDEO_THUMBNAIL_CONCURRENCY) {
      activeVideoThumbnails += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      videoThumbnailWaiters.push(() => {
        activeVideoThumbnails += 1;
        resolve();
      });
    });
  }

  function releaseVideoThumbnailSlot(): void {
    activeVideoThumbnails = Math.max(0, activeVideoThumbnails - 1);
    videoThumbnailWaiters.shift()?.();
  }

  async function generateVideoThumbnail(entry: DriveEntry, priority: boolean): Promise<void> {
    if (
      thumbnailJobs.has(entry.id) ||
      thumbnails.value[entry.id] ||
      !isSafeThumbnailDisplayUrl(entry.pubshareUrl)
    ) {
      return;
    }
    const sourceUrl = entry.pubshareUrl;
    thumbnailJobs.add(entry.id);
    try {
      await acquireVideoThumbnailSlot();
      try {
        if (thumbnails.value[entry.id]) return;
        const url = await new Promise<string | null>((resolve) => {
          const video = document.createElement('video');
          video.muted = true;
          video.playsInline = true;
          video.preload = 'metadata';
          video.src = sourceUrl;
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | null = null;
          const finish = (value: string | null) => {
            if (settled) return;
            settled = true;
            if (timer !== null) {
              clearTimeout(timer);
              timer = null;
            }
            video.pause?.();
            video.removeAttribute('src');
            video.load();
            resolve(value);
          };
          timer = setTimeout(() => finish(null), 8_000);
          video.addEventListener(
            'loadeddata',
            () => {
              try {
                const width = video.videoWidth || 1280;
                const height = video.videoHeight || 720;
                const scale = Math.min(1, 480 / Math.max(width, height));
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(width * scale));
                canvas.height = Math.max(1, Math.round(height * scale));
                const context = canvas.getContext('2d');
                if (!context) throw new Error('CANVAS_UNAVAILABLE');
                context.drawImage(video, 0, 0, canvas.width, canvas.height);
                finish(canvas.toDataURL('image/webp', 0.7));
              } catch {
                finish(null);
              }
            },
            { once: true },
          );
          video.addEventListener('error', () => finish(null), { once: true });
          video.load();
        });
        if (url) {
          thumbnails.value = { ...thumbnails.value, [entry.id]: url };
        } else {
          thumbnailFailures.add(entry.id);
        }
      } finally {
        releaseVideoThumbnailSlot();
      }
    } finally {
      thumbnailJobs.delete(entry.id);
      if (priority) loadThumbnailsForCurrentEntries();
    }
  }

  function prewarmThumbnails(): void {
    const previewCandidates = folderPreviewCandidateIds();
    for (const entry of allEntries.value) {
      if (entry.kind !== 'file' || thumbnails.value[entry.id]) continue;
      const kind = previewKind(entry);
      const isInstantImage = Boolean(entry.pubshareThumbnailUrl) || kind === 'image';
      if (
        isInstantImage ||
        (kind === 'video' &&
          (entry.parentId === currentFolderId.value || previewCandidates.has(entry.id)))
      ) {
        loadThumbnail(entry);
      }
    }
  }

  function pruneThumbnails(): void {
    const valid = new Set(
      allEntries.value.filter((entry) => entry.kind === 'file').map((entry) => entry.id),
    );
    const next: Record<number, string> = {};
    for (const [key, value] of Object.entries(thumbnails.value)) {
      const id = Number(key);
      if (valid.has(id)) next[id] = value;
    }
    thumbnails.value = next;
  }

  function applyFolder(folderId: number | null): void {
    currentFolderId.value = folderId;
    searchQuery.value = '';
    previewFile.value = null;
    loadThumbnailsForCurrentEntries();
  }

  function navigateTo(folderId: number | null): void {
    if (folderId === currentFolderId.value) return;
    applyFolder(folderId);
    historyStack.value = [...historyStack.value.slice(0, historyIndex.value + 1), folderId];
    historyIndex.value += 1;
  }

  function applyExternalFolder(folderId: number | null): void {
    if (folderId === currentFolderId.value) return;
    applyFolder(folderId);
    historyStack.value = [folderId];
    historyIndex.value = 0;
  }

  function goBack(): void {
    if (historyIndex.value <= 0) return;
    historyIndex.value -= 1;
    applyFolder(historyStack.value[historyIndex.value] ?? null);
  }

  function goForward(): void {
    if (historyIndex.value >= historyStack.value.length - 1) return;
    historyIndex.value += 1;
    applyFolder(historyStack.value[historyIndex.value] ?? null);
  }

  function goUp(): void {
    const crumbs = currentPath.value;
    if (crumbs.length <= 1) {
      navigateTo(null);
      return;
    }
    navigateTo(crumbs[crumbs.length - 2]!.id);
  }

  function setDisplayMode(mode: 'list' | 'grid'): void {
    displayMode.value = mode;
    try {
      localStorage.setItem(DISPLAY_MODE_KEY, mode);
    } catch {
      // localStorage indisponível.
    }
  }

  function setSort(column: FileSortColumn, direction?: SortDirection): void {
    if (direction) {
      sortColumn.value = column;
      sortDirection.value = direction;
    } else if (sortColumn.value === column) {
      sortDirection.value = sortDirection.value === 'asc' ? 'desc' : 'asc';
    } else {
      sortColumn.value = column;
      sortDirection.value = 'asc';
    }
  }

  async function createFolder(
    name: string,
    _parentId?: number | null,
    icon?: string | null,
  ): Promise<number> {
    const normalizedIcon = icon?.trim() ?? '';
    const folder = normalizedIcon
      ? await pubshareApi.createFolder(name, currentFolderId.value, normalizedIcon)
      : await pubshareApi.createFolder(name, currentFolderId.value);
    await reload();
    return folder.id;
  }

  async function renameEntry(entry: DriveEntry, newName: string): Promise<void> {
    await pubshareApi.updateItem(entry.id, { name: newName });
    await reload();
  }

  async function updateFolderProperties(
    entry: DriveEntry,
    newName: string,
    icon?: string | null,
  ): Promise<void> {
    if (entry.kind !== 'folder') return;
    await pubshareApi.updateItem(entry.id, {
      ...(newName === entry.decryptedName ? {} : { name: newName }),
      icon: icon?.trim() || null,
    });
    await reload();
  }

  async function moveEntries(
    selected: readonly DriveEntry[],
    targetFolderId: number | null,
  ): Promise<void> {
    try {
      for (const entry of selected) {
        await pubshareApi.updateItem(entry.id, { parent_id: targetFolderId });
      }
    } finally {
      // A partial server-side move must still refresh the visible tree.
      await reload();
    }
  }

  async function deleteEntry(entry: DriveEntry): Promise<void> {
    await pubshareApi.deleteItem(entry.id);
    await reload();
  }

  async function deleteEntries(selected: readonly DriveEntry[]): Promise<void> {
    try {
      for (const entry of selected) await pubshareApi.deleteItem(entry.id);
    } finally {
      await reload();
    }
  }

  async function downloadFile(entry: DriveEntry): Promise<void> {
    if (entry.kind === 'folder' || entry.sizeBytes <= 0) return;
    const downloadHref = entry.pubshareDownloadUrl ?? pubshareApi.downloadUrl(entry.id);
    if (!isSafeThumbnailDisplayUrl(downloadHref)) {
      throw new Error('URL de download inválida');
    }
    const maxDirectBytes = 8 * 1024 * 1024;
    if (entry.sizeBytes > maxDirectBytes) {
      const chunkBytes = 4 * 1024 * 1024;
      const totalChunks = Math.ceil(entry.sizeBytes / chunkBytes);
      const downloadConcurrency = 4;
      isDownloading.value = true;
      downloadProgress.value = 0;
      try {
        const chunks = new Array<Blob>(totalChunks);
        let nextIndex = 0;
        let completedBytes = 0;
        const workerCount = Math.min(downloadConcurrency, totalChunks);
        const downloadWorker = async (): Promise<void> => {
          while (true) {
            const index = nextIndex++;
            if (index >= totalChunks) return;
            const start = index * chunkBytes;
            const end = Math.min(start + chunkBytes - 1, entry.sizeBytes - 1);
            chunks[index] = await pubshareApi.downloadRange(entry.id, start, end);
            completedBytes = Math.min(entry.sizeBytes, completedBytes + (end - start + 1));
            downloadProgress.value = Math.min(
              100,
              Math.round((completedBytes / entry.sizeBytes) * 100),
            );
          }
        };
        await Promise.all(Array.from({ length: workerCount }, () => downloadWorker()));
        const blob = new Blob(chunks, { type: entry.mimeType || 'application/octet-stream' });
        const blobUrl = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = blobUrl;
        anchor.download = safeDownloadFilename(entry.decryptedName || entry.encryptedName);
        anchor.rel = 'noopener noreferrer';
        document.body.appendChild(anchor);
        try {
          anchor.click();
        } finally {
          anchor.remove();
          URL.revokeObjectURL(blobUrl);
        }
      } finally {
        isDownloading.value = false;
        downloadProgress.value = 0;
      }
      return;
    }
    const anchor = document.createElement('a');
    anchor.href = downloadHref;
    anchor.download = safeDownloadFilename(entry.decryptedName || entry.encryptedName);
    anchor.rel = 'noopener noreferrer';
    document.body.appendChild(anchor);
    try {
      anchor.click();
    } finally {
      anchor.remove();
    }
  }

  async function getEntryByPublicId(publicId: string): Promise<DriveEntry | null> {
    try {
      return toEntry(await pubshareApi.getItem(publicId));
    } catch {
      return null;
    }
  }

  return {
    entries,
    currentEntries,
    currentFolderId,
    currentPath,
    canGoBack,
    canGoForward,
    canGoUp,
    isLoading,
    error,
    catalogError,
    selectedKeys,
    displayMode,
    sortColumn,
    sortDirection,
    foldersMode,
    searchQuery,
    viewMode,
    detailsPaneOpen,
    quota,
    storageTargets,
    pinnedFolderIds,
    pinnedFoldersLoading,
    pinnedFoldersError,
    trashEntries,
    trashRetentionDays: ref(30),
    visibleTrashEntries,
    selectedEntries,
    storageProvider,
    linkedAccounts,
    setStorageProvider: () => undefined,
    loadLinkedAccounts: async () => undefined,
    linkGoogleDrive: async () => undefined,
    unlinkGoogleAccount: async () => undefined,
    loadTree: async () => {
      await reload();
    },
    loadQuota: async () => {
      config.value = await pubshareApi.getConfig();
    },
    loadStorageTargets: async () => undefined,
    loadPinnedFolders: async () => undefined,
    togglePinnedFolder: async () => undefined,
    loadTrash: async () => undefined,
    loadTrashRetention: async () => undefined,
    setTrashRetention: async () => undefined,
    setViewMode: async () => undefined,
    createFolder,
    updateFolderProperties,
    renameEntry,
    renameEntries: async () => undefined,
    moveEntries,
    trashEntry: deleteEntry,
    trashSelectedEntries: deleteEntries,
    restoreEntry: async () => undefined,
    restoreEntries: async () => undefined,
    permanentDeleteEntry: deleteEntry,
    permanentDeleteEntries: deleteEntries,
    emptyTrash: async () => undefined,
    navigateTo,
    navigateUp: goUp,
    goBack,
    goForward,
    setDisplayMode,
    setSort,
    setSearchQuery: (query: string) => {
      searchQuery.value = query;
      loadThumbnailsForCurrentEntries();
    },
    toggleDetailsPane: () => {
      detailsPaneOpen.value = !detailsPaneOpen.value;
    },
    toggleSelection,
    clearSelection,
    resetToRoot: () => undefined,
    clearDecryptedPresentationData: () => undefined,
    config,
    previewFile,
    thumbnails,
    isDownloading,
    downloadProgress,
    loading,
    reload,
    downloadFile,
    setThumbnail: (fileId, thumbnail) => {
      thumbnails.value = { ...thumbnails.value, [fileId]: thumbnail };
    },
    getEntryByPublicId,
    openFile: (entry) => {
      previewFile.value = entry;
    },
    closeFile: () => {
      previewFile.value = null;
    },
    applyExternalFolder,
    setDetailsPaneOpen: (open) => {
      detailsPaneOpen.value = open;
    },
  };
}
