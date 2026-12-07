import { computed, ref, type Ref } from 'vue';
import { vi } from 'vitest';
import type {
  BreadcrumbItem,
  DriveEntry,
  DriveState,
  QuotaState,
  StorageTarget,
} from '@/entities/drive-entry/model/drive-state';

export interface DriveStateMock {
  state: DriveState;
  entries: Ref<DriveEntry[]>;
  currentFolderId: Ref<number | null>;
  viewMode: Ref<'drive' | 'trash'>;
  searchQuery: Ref<string>;
  displayMode: Ref<'list' | 'grid'>;
  detailsPaneOpen: Ref<boolean>;
  selectedKeys: Ref<Set<string>>;
  trashEntries: Ref<DriveEntry[]>;
  storageTargets: Ref<StorageTarget[]>;
  pinnedFolderIds: Ref<number[]>;
  quota: Ref<QuotaState>;
}

export function createDriveStateMock(overrides: Partial<DriveState> = {}): DriveStateMock {
  const entries = ref<DriveEntry[]>([
    {
      id: 10,
      kind: 'folder',
      encryptedName: 'enc-folder-10',
      decryptedName: 'Documentos',
      parentId: null,
      sizeBytes: 0,
    },
    {
      id: 20,
      kind: 'file',
      encryptedName: 'enc-file-20',
      decryptedName: 'planilha.xlsx',
      parentId: null,
      sizeBytes: 15360,
      mimeType: 'application/vnd.ms-excel',
    },
    {
      id: 21,
      kind: 'file',
      encryptedName: 'enc-file-21',
      decryptedName: 'foto.png',
      parentId: 10,
      sizeBytes: 2048,
      mimeType: 'image/png',
    },
  ]);
  const currentFolderId = ref<number | null>(null);
  const viewMode = ref<'drive' | 'trash'>('drive');
  const searchQuery = ref('');
  const displayMode = ref<'list' | 'grid'>('grid');
  const detailsPaneOpen = ref(false);
  const selectedKeys = ref<Set<string>>(new Set());
  const trashEntries = ref<DriveEntry[]>([]);
  const storageTargets = ref<StorageTarget[]>([
    {
      key: 'local:1',
      provider: 'local',
      label: 'Local',
      externalStorageId: null,
      usedBytes: 10,
      maxBytes: 100,
      availableBytes: 90,
      nanikaUsedBytes: 10,
      status: 'ready',
    },
  ]);
  const pinnedFolderIds = ref<number[]>([10]);
  const pinnedFoldersLoading = ref(false);
  const pinnedFoldersError = ref<string | null>(null);
  const quota = ref<QuotaState>({
    usedBytes: 10,
    maxBytes: 100,
    usedFiles: 1,
    maxFiles: 100,
    gdriveUsedBytes: 0,
    gdriveMaxBytes: 0,
  });
  const linkedAccounts = ref([
    { id: 1, accountEmail: 'alice@example.test', status: 'ready' as const },
  ]);

  const currentEntries = computed(() => {
    const query = searchQuery.value.trim().toLowerCase();
    return entries.value.filter((entry) => {
      if (entry.parentId !== currentFolderId.value) return false;
      if (!query) return true;
      return (entry.decryptedName ?? entry.encryptedName).toLowerCase().includes(query);
    });
  });
  const currentPath = computed<BreadcrumbItem[]>(() => {
    if (currentFolderId.value === null) return [{ id: null, name: 'Meu Drive' }];
    return [
      { id: null, name: 'Meu Drive' },
      { id: currentFolderId.value, name: 'Documentos' },
    ];
  });
  const selectedEntries = computed(() => {
    const source = viewMode.value === 'trash' ? trashEntries.value : entries.value;
    return source.filter((entry) => selectedKeys.value.has(`${entry.kind}-${entry.id}`));
  });
  const visibleTrashEntries = computed(() => trashEntries.value);

  const state: DriveState = {
    entries,
    currentEntries,
    currentFolderId,
    currentPath,
    canGoBack: computed(() => currentFolderId.value !== null),
    canGoForward: computed(() => false),
    canGoUp: computed(() => currentFolderId.value !== null),
    isLoading: ref(false),
    error: ref<string | null>(null),
    selectedKeys,
    displayMode,
    sortColumn: ref('name'),
    sortDirection: ref('asc'),
    foldersMode: ref('top'),
    searchQuery,
    detailsPaneOpen,
    quota,
    storageTargets,
    pinnedFolderIds,
    pinnedFoldersLoading,
    pinnedFoldersError,
    viewMode,
    trashEntries,
    visibleTrashEntries,
    selectedEntries,
    trashRetentionDays: ref(30),
    storageProvider: ref<'local' | 'google_drive'>('local'),
    linkedAccounts,
    loadTree: vi.fn(async () => undefined),
    loadQuota: vi.fn(async () => undefined),
    loadStorageTargets: vi.fn(async () => undefined),
    loadPinnedFolders: vi.fn(async () => undefined),
    togglePinnedFolder: vi.fn(async () => undefined),
    loadTrash: vi.fn(async () => undefined),
    loadTrashRetention: vi.fn(async () => undefined),
    setTrashRetention: vi.fn(async () => undefined),
    setViewMode: vi.fn(async (mode: 'drive' | 'trash') => {
      viewMode.value = mode;
    }),
    createFolder: vi.fn(async () => 99),
    renameEntry: vi.fn(async () => undefined),
    renameEntries: vi.fn(async () => undefined),
    moveEntries: vi.fn(async () => undefined),
    trashEntry: vi.fn(async () => undefined),
    trashSelectedEntries: vi.fn(async () => undefined),
    restoreEntry: vi.fn(async () => undefined),
    restoreEntries: vi.fn(async () => undefined),
    permanentDeleteEntry: vi.fn(async () => undefined),
    permanentDeleteEntries: vi.fn(async () => undefined),
    emptyTrash: vi.fn(async () => undefined),
    setStorageProvider: vi.fn(),
    loadLinkedAccounts: vi.fn(async () => undefined),
    linkGoogleDrive: vi.fn(async () => undefined),
    unlinkGoogleAccount: vi.fn(async () => undefined),
    navigateTo: vi.fn((folderId: number | null) => {
      currentFolderId.value = folderId;
    }),
    navigateUp: vi.fn(() => {
      currentFolderId.value = null;
    }),
    goBack: vi.fn(),
    goForward: vi.fn(),
    setDisplayMode: vi.fn((mode: 'list' | 'grid') => {
      displayMode.value = mode;
    }),
    setSort: vi.fn(),
    setSearchQuery: vi.fn((query: string) => {
      searchQuery.value = query;
    }),
    toggleDetailsPane: vi.fn(() => {
      detailsPaneOpen.value = !detailsPaneOpen.value;
    }),
    toggleSelection: vi.fn((kind: 'file' | 'folder', id: number) => {
      const key = `${kind}-${id}`;
      const next = new Set(selectedKeys.value);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      selectedKeys.value = next;
    }),
    clearSelection: vi.fn(() => {
      selectedKeys.value = new Set();
    }),
    resetToRoot: vi.fn(() => {
      currentFolderId.value = null;
    }),
    clearDecryptedPresentationData: vi.fn(),
    ...overrides,
  };

  return {
    state,
    entries,
    currentFolderId,
    viewMode,
    searchQuery,
    displayMode,
    detailsPaneOpen,
    selectedKeys,
    trashEntries,
    storageTargets,
    pinnedFolderIds,
    quota,
  };
}
