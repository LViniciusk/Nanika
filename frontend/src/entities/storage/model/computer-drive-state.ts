import { normalizeSearchText } from '@/shared/utils/search-text';
import { computed, ref } from 'vue';
import type {
  BreadcrumbItem,
  DriveEntry,
  DriveState,
  StorageTarget,
} from '@/entities/drive-entry/model/drive-state';
import type { ComputerState } from './computer-state';
import { sortEntries } from '@/entities/drive-entry/lib/file-list-sort';

export function createComputerDriveState(
  computer: ComputerState,
  preferences: Pick<
    DriveState,
    'displayMode' | 'detailsPaneOpen' | 'sortColumn' | 'sortDirection' | 'foldersMode' | 'setSort'
  >,
): DriveState {
  const selectedKeys = ref<Set<string>>(new Set());
  const { displayMode, detailsPaneOpen, sortColumn, sortDirection, foldersMode, setSort } =
    preferences;
  const searchQuery = ref('');
  const emptyTargets = ref<StorageTarget[]>([]);
  const emptyIds = ref<number[]>([]);
  const emptyEntries = ref<DriveEntry[]>([]);

  const currentEntries = computed(() => {
    const query = normalizeSearchText(searchQuery.value.trim());
    const filtered = computer.files.value.filter((entry) => {
      if (!query) return true;
      return normalizeSearchText(entry.decryptedName ?? entry.encryptedName).includes(query);
    });
    return sortEntries(filtered, sortColumn.value, sortDirection.value, foldersMode.value);
  });

  const currentPath = computed<BreadcrumbItem[]>(() =>
    computer.currentPath.value.map((segment) => ({
      id: typeof segment.id === 'number' ? segment.id : null,
      name: segment.name,
    })),
  );

  const selectedEntries = computed(() =>
    computer.files.value.filter((entry) => selectedKeys.value.has(`${entry.kind}-${entry.id}`)),
  );

  function toggleSelection(kind: 'file' | 'folder', id: number): void {
    const key = `${kind}-${id}`;
    const next = new Set(selectedKeys.value);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    selectedKeys.value = next;
  }

  const entries = computed(() => {
    const seen = new Set(computer.files.value.map((entry) => `${entry.kind}-${entry.id}`));
    const previews = computer.folderPreviewFiles.value.filter(
      (entry) => !seen.has(`${entry.kind}-${entry.id}`),
    );
    return [...computer.files.value, ...previews];
  });

  return {
    entries,
    currentEntries,
    currentFolderId: computer.currentFolderId,
    currentPath,
    canGoBack: computer.canGoBack,
    canGoForward: computer.canGoForward,
    canGoUp: computer.canGoUp,
    isLoading: computer.loading,
    error: computer.error,
    selectedKeys,
    displayMode,
    sortColumn,
    sortDirection,
    foldersMode,
    searchQuery,
    viewMode: ref<'drive' | 'trash'>('drive'),
    detailsPaneOpen,
    quota: ref({
      usedBytes: 0,
      maxBytes: 0,
      usedFiles: 0,
      maxFiles: 0,
      gdriveUsedBytes: 0,
      gdriveMaxBytes: 0,
    }),
    storageTargets: emptyTargets,
    pinnedFolderIds: emptyIds,
    pinnedFoldersLoading: ref(false),
    pinnedFoldersError: ref<string | null>(null),
    trashEntries: emptyEntries,
    trashRetentionDays: ref(30),
    visibleTrashEntries: computed(() => []),
    selectedEntries,
    storageProvider: ref<'local' | 'google_drive'>('local'),
    linkedAccounts: ref([]),
    setStorageProvider: () => undefined,
    loadLinkedAccounts: async () => undefined,
    linkGoogleDrive: async () => undefined,
    unlinkGoogleAccount: async () => undefined,
    loadTree: computer.refresh,
    loadQuota: async () => undefined,
    loadStorageTargets: async () => undefined,
    loadPinnedFolders: async () => undefined,
    togglePinnedFolder: async () => undefined,
    loadTrash: async () => undefined,
    loadTrashRetention: async () => undefined,
    setTrashRetention: async () => undefined,
    setViewMode: async () => undefined,
    createFolder: async () => {
      throw new Error('Não é possível criar pastas em uma unidade externa.');
    },
    renameEntry: async () => undefined,
    renameEntries: async () => undefined,
    moveEntries: async () => undefined,
    trashEntry: async () => undefined,
    trashSelectedEntries: async () => undefined,
    restoreEntry: async () => undefined,
    restoreEntries: async () => undefined,
    permanentDeleteEntry: async () => undefined,
    permanentDeleteEntries: async () => undefined,
    emptyTrash: async () => undefined,
    navigateTo: async (folderId) => {
      if (folderId === null) {
        await computer.showRoot();
        return;
      }
      const folder = computer.files.value.find(
        (entry) => entry.kind === 'folder' && entry.id === folderId,
      );
      if (folder) await computer.openFolder(folder);
    },
    navigateUp: computer.goUp,
    goBack: computer.goBack,
    goForward: computer.goForward,
    setDisplayMode: (mode) => {
      displayMode.value = mode;
    },
    setSort,
    setSearchQuery: (query) => {
      searchQuery.value = query;
    },
    toggleDetailsPane: () => {
      detailsPaneOpen.value = !detailsPaneOpen.value;
    },
    toggleSelection,
    clearSelection: () => {
      selectedKeys.value = new Set();
    },
    resetToRoot: () => undefined,
    clearDecryptedPresentationData: () => undefined,
  };
}
