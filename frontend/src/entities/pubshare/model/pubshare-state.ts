import { ThumbnailLru } from '@/shared/lib/media/thumbnail-lru';
import { entryDateFormatter } from '@/shared/utils/entry-date';
import { requests } from '@/shared/lib/transfers/request-scheduler';
import {
  openDownloadWritable,
  requireBufferedLimit,
} from '@/shared/lib/transfers/download-destination';
import { backgroundLimit } from '@/shared/lib/transfers/request-scheduler';
import { normalizeSearchText } from '@/shared/utils/search-text';
import { safeDownloadFilename } from '@/shared/utils/safe-media';
import { entryTimestamp } from '@/entities/drive-entry/model/drive-state';
import { computed, ref, shallowRef, triggerRef, type Ref } from 'vue';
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
  reload: (config?: PubshareConfig | null, restored?: Promise<unknown>) => Promise<boolean>;
  cancelCatalog: () => void;
  downloadFile: (entry: DriveEntry, signal?: AbortSignal) => Promise<void>;
  setThumbnailWindow: (items: DriveEntry[]) => void;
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
  return entryDateFormatter.format(date);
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
  const allEntries = shallowRef<DriveEntry[]>([]);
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
  const catalogProgress = ref<string | null>(null);
  const error = ref<string | null>(null);
  const catalogError = ref<string | null>(null);
  const config = ref<PubshareConfig | null>(null);
  const previewFile = shallowRef<DriveEntry | null>(null);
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

  const catalog = computed(() => {
    const children = new Map<number | null, DriveEntry[]>();
    const folders = new Map<number, DriveEntry>();
    for (const item of allEntries.value) {
      if (item.kind === 'folder') folders.set(item.id, item);
      const bucket = children.get(item.parentId);
      if (bucket) bucket.push(item);
      else children.set(item.parentId, [item]);
    }
    return { children, folders };
  });
  const currentEntries = computed(() => {
    const query = normalizeSearchText(searchQuery.value.trim());
    const filtered = (catalog.value.children.get(currentFolderId.value) ?? []).filter((entry) => {
      if (!query) return true;
      return normalizeSearchText(entry.decryptedName ?? entry.encryptedName).includes(query);
    });
    const sorted = sortEntries(filtered, sortColumn.value, sortDirection.value, foldersMode.value);
    if (currentFolderId.value === null) return sorted;
    const currentFolder = catalog.value.folders.get(currentFolderId.value);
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
    const { folders } = catalog.value;
    const ancestors: BreadcrumbItem[] = [];
    let current = currentFolderId.value;
    const visited = new Set<number>();
    while (current !== null && !visited.has(current)) {
      visited.add(current);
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
    selectedKeys.value.size === 0
      ? []
      : allEntries.value.filter((entry) => selectedKeys.value.has(`${entry.kind}-${entry.id}`)),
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

  let catalogRequest: AbortController | undefined;
  let generation = 0;
  function cancelCatalog() {
    ++generation;
    catalogRequest?.abort();
    catalogRequest = undefined;
    catalogProgress.value = null;
    loading.value = false;
  }

  async function reload(
    nextConfig?: PubshareConfig | null,
    restored?: Promise<unknown>,
  ): Promise<boolean> {
    const request = ++generation;
    catalogRequest?.abort();
    const controller = new AbortController();
    catalogRequest = controller;
    // Ancestors can appear a second time in the unordered remainder.
    const staged = new Map<number, DriveEntry>();
    let published = 0;
    let folderDone = false;
    function publishPage(items: PubshareItem[], complete?: boolean) {
      if (request !== generation || controller.signal.aborted) return;
      for (const item of items) staged.set(item.id, toEntry(item));
      if (complete) folderDone = true;
      if (!published || complete || (!folderDone && staged.size >= published * 2)) {
        allEntries.value = [...staged.values()];
        published = staged.size;
        loading.value = false;
        loadThumbnailsForCurrentEntries();
      }
      catalogProgress.value = folderDone
        ? 'Carregando outras pastas…'
        : 'Carregando a pasta… Busca e seleção abrangem os itens já exibidos.';
    }
    catalogProgress.value = null;
    loading.value = true;
    error.value = null;
    catalogError.value = null;
    try {
      if (nextConfig) config.value = nextConfig;
      async function readConfig() {
        if (restored) await restored;
        controller.signal.throwIfAborted();
        const settings = nextConfig ?? (await pubshareApi.getConfig(controller.signal));
        if (request === generation) config.value = settings;
      }
      async function readTree() {
        const tree = await pubshareApi.getTree({
          signal: controller.signal,
          folderId: currentFolderId.value,
          onIntermediatePage: publishPage,
        });
        if (request !== generation || controller.signal.aborted) return;
        for (const item of tree.items) staged.set(item.id, toEntry(item));
        allEntries.value = [...staged.values()];
        if (selectedKeys.value.size) {
          selectedKeys.value = new Set(
            selectedEntries.value
              .filter((item) => item.parentId === currentFolderId.value)
              .map((item) => item.kind + '-' + item.id),
          );
        }
        thumbnailFailures.clear();
        pruneThumbnails();
        loadThumbnailsForCurrentEntries();
        catalogProgress.value = null;
        loading.value = false;
      }
      await Promise.all([readTree(), readConfig()]);
      return request === generation;
    } catch (cause) {
      controller.abort();
      if (request !== generation) return false;
      catalogError.value =
        'Não foi possível carregar o Pubshare. Verifique sua conexão e tente novamente.';
      error.value =
        cause instanceof Error ? cause.message : 'Não foi possível carregar o Pubshare.';
      allEntries.value = [];
      loadThumbnailsForCurrentEntries([]);
      return false;
    } finally {
      if (request === generation) {
        catalogRequest = undefined;
        catalogProgress.value = null;
        loading.value = false;
      }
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

  const folderPreviews = computed(() => {
    const first = new Map<number, DriveEntry>();
    const images = new Map<number, DriveEntry>();
    for (const entry of allEntries.value) {
      const parent = entry.parentId;
      if (parent === null || !isPubsharePreviewMedia(entry)) continue;
      if (!first.has(parent)) first.set(parent, entry);
      if (!images.has(parent) && !entry.mimeType?.startsWith('video/')) images.set(parent, entry);
    }
    return { first, images };
  });
  const thumbnailLru = new ThumbnailLru(400);
  function rememberThumbnail(id: number, url: string) {
    thumbnailLru.store(id, url, thumbnails.value);
  }
  const wantedVideos = new Set<number>();
  const videoStops = new Map<number, () => void>();
  const pendingVideos = new Map<number, DriveEntry>();
  function loadThumbnailsForCurrentEntries(
    view: DriveEntry[] = currentEntries.value.slice(0, 48),
  ): void {
    wantedVideos.clear();
    pendingVideos.clear();
    for (const entry of view) if (entry.kind === 'file') loadThumbnail(entry);
    for (const entry of view) {
      if (entry.kind !== 'folder' || entry.id <= 0) continue;
      const { first, images } = folderPreviews.value;
      const cover = first.get(entry.id),
        image = images.get(entry.id);
      if (cover) loadThumbnail(cover);
      if (image && image !== cover) loadThumbnail(image);
    }
    for (const [id, stop] of videoStops) if (!wantedVideos.has(id)) stop();
    drainVideoQueue();
  }

  function loadThumbnail(entry: DriveEntry): void {
    if (thumbnails.value[entry.id]) {
      thumbnailLru.touch(entry.id);
      return;
    }
    if (entry.kind !== 'file' || thumbnailFailures.has(entry.id)) {
      return;
    }
    if (entry.pubshareThumbnailUrl) {
      if (isSafeThumbnailDisplayUrl(entry.pubshareThumbnailUrl)) {
        rememberThumbnail(entry.id, entry.pubshareThumbnailUrl);
      }
      return;
    }
    const kind = previewKind(entry);
    if (kind === 'image') {
      if (entry.pubshareUrl && isSafeThumbnailDisplayUrl(entry.pubshareUrl)) {
        rememberThumbnail(entry.id, entry.pubshareUrl);
      }
      return;
    }
    if (kind === 'video') {
      wantedVideos.add(entry.id);
      pendingVideos.set(entry.id, entry);
    }
  }

  const MAX_VIDEO_THUMBNAIL_CONCURRENCY = 2;
  const thumbnailJobs = new Set<number>();
  const thumbnailFailures = new Set<number>();
  function drainVideoQueue() {
    for (const [id, entry] of pendingVideos) {
      if (thumbnailJobs.size >= Math.min(MAX_VIDEO_THUMBNAIL_CONCURRENCY, backgroundLimit())) break;
      if (thumbnailJobs.has(id)) continue;
      pendingVideos.delete(id);
      void generateVideoThumbnail(entry);
    }
  }

  async function generateVideoThumbnail(entry: DriveEntry): Promise<void> {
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
      if (!wantedVideos.has(entry.id) || thumbnails.value[entry.id]) return;
      let cancelled = false;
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
        videoStops.set(entry.id, () => {
          cancelled = true;
          finish(null);
        });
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
      if (cancelled || !wantedVideos.has(entry.id)) return;
      if (url) {
        rememberThumbnail(entry.id, url);
      } else {
        thumbnailFailures.add(entry.id);
      }
    } finally {
      videoStops.delete(entry.id);
      thumbnailJobs.delete(entry.id);
      drainVideoQueue();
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
      else thumbnailLru.remove(id);
    }
    thumbnails.value = next;
  }

  function applyFolder(folderId: number | null): void {
    currentFolderId.value = folderId;
    clearSelection();
    if (catalogRequest) void reload();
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

  async function applyItem(item: PubshareItem) {
    // A concurrent full fetch may contain an older value. Restart it in that case.
    if (catalogRequest || loading.value || catalogError.value) {
      await reload();
      return;
    }
    const index = allEntries.value.findIndex((entry) => entry.id === item.id);
    if (index === -1) allEntries.value.push(toEntry(item));
    else allEntries.value[index] = toEntry(item);
    triggerRef(allEntries);
    loadThumbnailsForCurrentEntries();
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
    await applyItem(folder);
    return folder.id;
  }

  async function renameEntry(entry: DriveEntry, newName: string): Promise<void> {
    await applyItem(await pubshareApi.updateItem(entry.id, { name: newName }));
  }

  async function updateFolderProperties(
    entry: DriveEntry,
    newName: string,
    icon?: string | null,
  ): Promise<void> {
    if (entry.kind !== 'folder') return;
    await applyItem(
      await pubshareApi.updateItem(entry.id, {
        ...(newName === entry.decryptedName ? {} : { name: newName }),
        icon: icon?.trim() || null,
      }),
    );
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

  async function downloadFile(entry: DriveEntry, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (entry.kind === 'folder' || entry.sizeBytes <= 0) return;
    const downloadHref = entry.pubshareDownloadUrl ?? pubshareApi.downloadUrl(entry.id);
    if (!isSafeThumbnailDisplayUrl(downloadHref)) {
      throw new Error('URL de download inválida');
    }
    const maxDirectBytes = 8 * 1024 * 1024;
    if (entry.sizeBytes > maxDirectBytes) {
      const chunkBytes = 4 * 1024 * 1024;
      const totalChunks = Math.ceil(entry.sizeBytes / chunkBytes);
      const name = safeDownloadFilename(entry.decryptedName || entry.encryptedName);
      const writable = await openDownloadWritable(name, entry.sizeBytes, signal);
      if (!writable) requireBufferedLimit(entry.sizeBytes);
      const controller = new AbortController();
      const cancel = () => controller.abort(signal?.reason);
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      isDownloading.value = true;
      downloadProgress.value = 0;
      try {
        const chunks: Blob[] = [];
        const pending: Promise<Blob>[] = [];
        let next = 0;
        for (let index = 0; index < totalChunks; index++) {
          while (next < totalChunks && pending.length < backgroundLimit()) {
            const start = next++ * chunkBytes;
            const end = Math.min(start + chunkBytes, entry.sizeBytes) - 1;
            const job = requests.run(
              'download',
              () => pubshareApi.downloadRange(entry.id, start, end, controller.signal),
              controller.signal,
            );
            job.catch(() => undefined);
            pending.push(job);
          }
          const part = await pending.shift()!;
          controller.signal.throwIfAborted();
          if (writable) await writable.write(part);
          else chunks.push(part);
          downloadProgress.value = Math.min(
            99,
            Math.round((100 * (index + 1) * chunkBytes) / entry.sizeBytes),
          );
        }
        controller.signal.throwIfAborted();
        if (writable) {
          await writable.close();
          return;
        }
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
      } catch (error) {
        controller.abort();
        await writable?.abort?.(error).catch(() => undefined);
        throw error;
      } finally {
        signal?.removeEventListener('abort', cancel);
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
    catalogProgress,
    cancelCatalog,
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
    setThumbnailWindow: loadThumbnailsForCurrentEntries,
    setThumbnail: (fileId, thumbnail) => {
      rememberThumbnail(fileId, thumbnail);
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
