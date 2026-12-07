import { computed, ref, shallowRef, watch } from 'vue';
import {
  getEntryKey,
  type BreadcrumbItem,
  type DriveEntry,
  type DriveState,
  type QuotaState,
  type StorageTarget,
} from '@/entities/drive-entry/model/drive-state';
import {
  sortEntries,
  type FileSortColumn,
  type FoldersMode,
  type SortDirection,
} from '@/entities/drive-entry/lib/file-list-sort';
import type { LinkedGoogleAccount } from '@/entities/storage/model/google-drive';
import type { KasumiTreeEntry, KasumiVaultSession } from './kasumi-vault-state';

const DISPLAY_MODE_KEY = 'nanika.kasumi.view-mode';

function readDisplayMode(): 'list' | 'grid' {
  try {
    return localStorage.getItem(DISPLAY_MODE_KEY) === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

export function inferKasumiMimeType(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (ext === 'pdf') return 'application/pdf';
  if (ext === 'png') return 'image/png';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'bmp') return 'image/bmp';
  if (ext === 'avif') return 'image/avif';
  if (ext === 'mp4' || ext === 'm4v') return 'video/mp4';
  if (ext === 'webm') return 'video/webm';
  if (ext === 'mov') return 'video/quicktime';
  if (ext === 'mkv') return 'video/x-matroska';
  if (ext === 'mp3') return 'audio/mpeg';
  if (ext === 'ogg' || ext === 'oga') return 'audio/ogg';
  if (ext === 'wav') return 'audio/wav';
  if (ext === 'flac') return 'audio/flac';
  if (ext === 'm4a' || ext === 'aac') return 'audio/mp4';
  if (ext === 'opus') return 'audio/opus';
  return 'application/octet-stream';
}

function formatDate(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  return new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ms));
}

export interface KasumiDriveState extends DriveState {
  getKasumiEntryByDriveId: (id: number) => KasumiTreeEntry | null;
  ensureDriveIdForPath: (path: string) => number;
  syncFromSession: () => void;
}

export function createKasumiDriveState(session: KasumiVaultSession): KasumiDriveState {
  const displayMode = ref<'list' | 'grid'>(readDisplayMode());
  const sortColumn = ref<FileSortColumn>('name');
  const sortDirection = ref<SortDirection>('asc');
  const foldersMode = ref<FoldersMode>('mixed');
  const viewMode = ref<'drive' | 'trash'>('drive');
  const detailsPaneOpen = ref(false);
  const selectedKeys = shallowRef<Set<string>>(new Set());
  const storageProvider = ref<'local' | 'google_drive'>('google_drive');
  const linkedAccounts = shallowRef<LinkedGoogleAccount[]>([]);
  const storageTargets = shallowRef<StorageTarget[]>([]);
  const pinnedFolderIds = ref<number[]>([]);
  const pinnedFoldersLoading = ref(false);
  const pinnedFoldersError = ref<string | null>(null);
  const trashEntries = shallowRef<DriveEntry[]>([]);
  const trashRetentionDays = ref(0);
  const quota = ref<QuotaState>({
    usedBytes: 0,
    maxBytes: 0,
    usedFiles: 0,
    maxFiles: 0,
    gdriveUsedBytes: 0,
    gdriveMaxBytes: 0,
  });

  const idByPath = new Map<string, number>();
  const pathById = new Map<number, string>();
  const treeEntryById = new Map<number, KasumiTreeEntry>();
  let nextId = 1;

  const historyStack = ref<string[]>(['']);
  const historyIndex = ref(0);

  const indexVersion = ref(0);

  function ensureIdForPath(path: string): number {
    const existing = idByPath.get(path);
    if (existing !== undefined) return existing;
    const assigned = nextId;
    nextId += 1;
    idByPath.set(path, assigned);
    pathById.set(assigned, path);
    return assigned;
  }

  function parentIdForPath(path: string): number | null {
    const slash = path.lastIndexOf('/');
    return slash > 0 ? ensureIdForPath(path.slice(0, slash)) : null;
  }

  function mapTreeEntry(entry: KasumiTreeEntry): DriveEntry {
    const id = ensureIdForPath(entry.path);
    treeEntryById.set(id, entry);

    return {
      id,
      kind: entry.isDirectory ? 'folder' : 'file',
      encryptedName: entry.name,
      decryptedName: entry.name,
      parentId: parentIdForPath(entry.path),
      sizeBytes: entry.isDirectory ? 0 : entry.sizeBytes,
      mimeType: entry.isDirectory ? 'inode/directory' : inferKasumiMimeType(entry.name),
      modifiedAt: formatDate(entry.mtimeMs),
      modifiedAtMs: entry.mtimeMs || undefined,
      storageProvider: 'google_drive',
    };
  }

  function syncFromSession(): void {
    idByPath.clear();
    pathById.clear();
    treeEntryById.clear();
    nextId = 1;
    selectedKeys.value = new Set();
    historyStack.value = [session.currentPath.value];
    historyIndex.value = 0;
    indexVersion.value += 1;
  }

  watch(
    () => session.activeCommit.value,
    () => {
      syncFromSession();
    },
  );

  watch(
    () => session.unlocked.value,
    () => {
      syncFromSession();
    },
  );

  const entries = computed<DriveEntry[]>(() => {
    void indexVersion.value;
    if (!session.unlocked.value) return [];
    const source = session.allEntries ? session.allEntries.value : session.currentEntries.value;
    return source.map(mapTreeEntry);
  });

  const currentEntries = computed<DriveEntry[]>(() => {
    void indexVersion.value;
    if (!session.unlocked.value) return [];
    const list = session.currentEntries.value.map(mapTreeEntry);
    const sorted = sortEntries(list, sortColumn.value, sortDirection.value, foldersMode.value);
    const path = session.currentPath.value;
    if (!path || session.searchQuery.value.trim()) return sorted;
    const parentEntry: DriveEntry = {
      id: -9999,
      kind: 'folder',
      encryptedName: '..',
      decryptedName: '..',
      parentId: parentIdForPath(path),
      sizeBytes: 0,
    };
    return [parentEntry, ...sorted];
  });

  const currentFolderId = computed<number | null>(() => {
    void indexVersion.value;
    const path = session.currentPath.value;
    if (!path) return null;
    return ensureIdForPath(path);
  });

  const currentPath = computed<BreadcrumbItem[]>(() => {
    void indexVersion.value;
    if (!session.unlocked.value) {
      return [{ id: null, name: session.activeVault.value?.name || 'Kasumi' }];
    }
    return session.breadcrumbs.value.map((crumb) => ({
      id: crumb.path === '' ? null : ensureIdForPath(crumb.path),
      name: crumb.name,
    }));
  });

  const searchQuery = computed(() => session.searchQuery.value);
  const isLoading = computed(() => session.loading.value || session.unlocking.value);
  const error = computed(() => session.error.value);

  const selectedEntries = computed<DriveEntry[]>(() => {
    const keys = selectedKeys.value;
    return currentEntries.value.filter((entry) => keys.has(getEntryKey(entry.kind, entry.id)));
  });

  const canGoBack = computed(() => session.unlocked.value && historyIndex.value > 0);
  const canGoForward = computed(
    () => session.unlocked.value && historyIndex.value < historyStack.value.length - 1,
  );
  const canGoUp = computed(() => session.unlocked.value && session.currentPath.value !== '');

  function navigateToPath(targetPath: string, pushHistory = true): void {
    if (!session.unlocked.value) return;
    if (targetPath === session.currentPath.value) return;
    selectedKeys.value = new Set();
    session.setSearchQuery('');
    session.navigateTo(targetPath);
    if (pushHistory) {
      historyStack.value = [...historyStack.value.slice(0, historyIndex.value + 1), targetPath];
      historyIndex.value += 1;
    }
  }

  function navigateTo(folderId: number | null): void {
    if (folderId === null) {
      navigateToPath('');
      return;
    }
    const targetPath = pathById.get(folderId) ?? treeEntryById.get(folderId)?.path;
    if (targetPath !== undefined) {
      navigateToPath(targetPath);
    }
  }

  function navigateUp(): void {
    if (!session.unlocked.value || session.currentPath.value === '') return;
    navigateTo(parentIdForPath(session.currentPath.value));
  }

  function goBack(): void {
    if (!canGoBack.value) return;
    historyIndex.value -= 1;
    const target = historyStack.value[historyIndex.value] ?? '';
    selectedKeys.value = new Set();
    session.setSearchQuery('');
    session.navigateTo(target);
  }

  function goForward(): void {
    if (!canGoForward.value) return;
    historyIndex.value += 1;
    const target = historyStack.value[historyIndex.value] ?? '';
    selectedKeys.value = new Set();
    session.setSearchQuery('');
    session.navigateTo(target);
  }

  function setDisplayMode(mode: 'list' | 'grid'): void {
    displayMode.value = mode;
    try {
      localStorage.setItem(DISPLAY_MODE_KEY, mode);
    } catch {
      // Ignore storage errors
    }
  }

  function setSort(column: FileSortColumn, direction?: SortDirection): void {
    if (direction) {
      sortColumn.value = column;
      sortDirection.value = direction;
      return;
    }
    if (sortColumn.value === column) {
      sortDirection.value = sortDirection.value === 'asc' ? 'desc' : 'asc';
    } else {
      sortColumn.value = column;
      sortDirection.value = 'asc';
    }
  }

  function setSearchQuery(query: string): void {
    session.setSearchQuery(query);
  }

  function toggleDetailsPane(): void {
    detailsPaneOpen.value = !detailsPaneOpen.value;
  }

  function toggleSelection(kind: 'file' | 'folder', id: number): void {
    const key = getEntryKey(kind, id);
    const next = new Set(selectedKeys.value);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    selectedKeys.value = next;
  }

  function clearSelection(): void {
    selectedKeys.value = new Set();
  }

  function resetToRoot(): void {
    navigateToPath('');
  }

  function getKasumiEntryByDriveId(id: number): KasumiTreeEntry | null {
    return treeEntryById.get(id) ?? null;
  }

  const noopAsync = async () => undefined;

  return {
    entries,
    currentEntries,
    currentFolderId: currentFolderId as unknown as DriveState['currentFolderId'],
    currentPath,
    canGoBack,
    canGoForward,
    canGoUp,
    isLoading: isLoading as unknown as DriveState['isLoading'],
    error: error as unknown as DriveState['error'],
    selectedKeys,
    displayMode,
    sortColumn,
    sortDirection,
    foldersMode,
    searchQuery: searchQuery as unknown as DriveState['searchQuery'],
    viewMode,
    detailsPaneOpen,
    quota,
    storageTargets,
    pinnedFolderIds,
    pinnedFoldersLoading,
    pinnedFoldersError,
    trashEntries,
    trashRetentionDays,
    visibleTrashEntries: computed(() => []),
    selectedEntries,
    storageProvider,
    linkedAccounts,
    setStorageProvider: () => undefined,
    loadLinkedAccounts: noopAsync,
    linkGoogleDrive: noopAsync,
    unlinkGoogleAccount: noopAsync,
    loadTree: async () => {
      await session.loadVaults();
    },
    loadQuota: noopAsync,
    loadStorageTargets: noopAsync,
    loadPinnedFolders: noopAsync,
    togglePinnedFolder: noopAsync,
    loadTrash: noopAsync,
    loadTrashRetention: noopAsync,
    setTrashRetention: noopAsync,
    setViewMode: noopAsync,
    createFolder: async () => 0,
    renameEntry: noopAsync,
    renameEntries: noopAsync,
    moveEntries: noopAsync,
    trashEntry: noopAsync,
    trashSelectedEntries: noopAsync,
    restoreEntry: noopAsync,
    restoreEntries: noopAsync,
    permanentDeleteEntry: noopAsync,
    permanentDeleteEntries: noopAsync,
    emptyTrash: noopAsync,
    navigateTo,
    navigateUp,
    goBack,
    goForward,
    setDisplayMode,
    setSort,
    setSearchQuery,
    toggleDetailsPane,
    toggleSelection,
    clearSelection,
    resetToRoot,
    clearDecryptedPresentationData: () => {
      syncFromSession();
    },
    getKasumiEntryByDriveId,
    ensureDriveIdForPath: ensureIdForPath,
    syncFromSession,
  };
}
