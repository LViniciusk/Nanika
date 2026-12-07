import { describe, expect, it, vi } from 'vitest';
import { computed, ref } from 'vue';
import type { DriveEntry, StorageTarget } from '@/entities/drive-entry/model/drive-state';
import type { ComputerState } from './computer-state';
import { createDriveState } from '@/entities/drive-entry/model/drive-state';
import { createComputerDriveState } from './computer-drive-state';

function entry(id: number, kind: 'file' | 'folder', name: string): DriveEntry {
  return {
    id,
    kind,
    encryptedName: `enc-${id}`,
    decryptedName: name,
    parentId: null,
    sizeBytes: id,
    mimeType: kind === 'file' ? 'image/png' : undefined,
  };
}

function createComputer(overrides: Partial<ComputerState> = {}): ComputerState {
  const files = ref<DriveEntry[]>([
    entry(1, 'file', 'zebra.png'),
    entry(2, 'folder', 'Alpha'),
    entry(3, 'file', 'beta.jpg'),
  ]);
  const folderPreviewFiles = ref<DriveEntry[]>([
    entry(4, 'file', 'preview.png'),
    entry(1, 'file', 'zebra.png'),
  ]);
  const currentFolderId = ref<number | null>(10);
  const selectedTarget = ref<StorageTarget | null>(null);
  const state: ComputerState = {
    targets: ref([]),
    selectedTarget,
    currentFolderId,
    files,
    folderPreviewFiles,
    loading: ref(false),
    error: ref(null),
    hasMore: ref(false),
    canGoBack: computed(() => true),
    canGoForward: computed(() => false),
    canGoUp: computed(() => true),
    currentPath: computed(() => [
      { id: null, name: 'Nanika' },
      { id: 'computer', name: 'Este Computador' },
      { id: 'local', name: 'Local' },
      { id: 10, name: 'Fotos' },
    ]),
    loadTargets: vi.fn(),
    openTarget: vi.fn(async () => undefined),
    openFolder: vi.fn(async () => undefined),
    showRoot: vi.fn(async () => undefined),
    openHome: vi.fn(async () => undefined),
    openRoute: vi.fn(async () => undefined),
    goBack: vi.fn(async () => undefined),
    goForward: vi.fn(async () => undefined),
    goUp: vi.fn(async () => undefined),
    loadMore: vi.fn(async () => undefined),
    navigateAddress: vi.fn(async () => undefined),
    navigateBreadcrumb: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    ...overrides,
  };
  return state;
}

function preferences(displayMode = ref<'list' | 'grid'>('grid'), detailsPaneOpen = ref(true)) {
  const drive = createDriveState();
  drive.setSort('name', 'asc');
  return { ...drive, displayMode, detailsPaneOpen };
}

describe('computer-drive-state', () => {
  it('filters and sorts files while showing folder previews only once', () => {
    const displayMode = ref<'list' | 'grid'>('grid');
    const detailsPaneOpen = ref(true);
    const drive = preferences(displayMode, detailsPaneOpen);
    const state = createComputerDriveState(createComputer(), drive);

    expect(state.entries.value.map((item) => item.id)).toEqual([1, 2, 3, 4]);
    expect(state.currentEntries.value.map((item) => item.decryptedName)).toEqual([
      'Alpha',
      'beta.jpg',
      'zebra.png',
    ]);

    state.setSearchQuery('beta');
    expect(state.currentEntries.value.map((item) => item.id)).toEqual([3]);

    state.setSearchQuery('');
    state.foldersMode.value = 'mixed';
    drive.setSort('name', 'desc');
    expect(state.sortDirection.value).toBe('desc');
    expect(state.currentEntries.value.map((item) => item.decryptedName)).toEqual([
      'zebra.png',
      'beta.jpg',
      'Alpha',
    ]);
    state.setSort('size', 'asc');
    expect(drive.sortColumn.value).toBe('size');
    expect(state.sortDirection.value).toBe('asc');
    state.setSort('size');
    expect(state.sortDirection.value).toBe('desc');
  });

  it('maps computer breadcrumbs to numeric ids only', () => {
    const state = createComputerDriveState(createComputer(), preferences());
    expect(state.currentPath.value).toEqual([
      { id: null, name: 'Nanika' },
      { id: null, name: 'Este Computador' },
      { id: null, name: 'Local' },
      { id: 10, name: 'Fotos' },
    ]);
  });

  it('toggles and clears selection', () => {
    const state = createComputerDriveState(createComputer(), preferences());

    state.toggleSelection('file', 1);
    state.toggleSelection('folder', 2);
    expect([...state.selectedKeys.value]).toEqual(['file-1', 'folder-2']);
    expect(state.selectedEntries.value.map((item) => item.id)).toEqual([1, 2]);

    state.toggleSelection('file', 1);
    expect([...state.selectedKeys.value]).toEqual(['folder-2']);

    state.clearSelection();
    expect(state.selectedKeys.value.size).toBe(0);
  });

  it('navigates to root and to known folders, ignoring unknown ids', async () => {
    const computer = createComputer();
    const state = createComputerDriveState(computer, preferences());

    await state.navigateTo(null);
    expect(computer.showRoot).toHaveBeenCalledOnce();

    const folder = computer.files.value.find((item) => item.kind === 'folder')!;
    await state.navigateTo(folder.id);
    expect(computer.openFolder).toHaveBeenCalledWith(folder);

    await state.navigateTo(999);
    expect(computer.openFolder).toHaveBeenCalledTimes(1);
  });

  it('forwards navigation and mutation helpers without exposing external writes', async () => {
    const computer = createComputer();
    const computerRef = computer;
    const state = createComputerDriveState(computer, preferences());

    await state.navigateUp();
    await state.goBack();
    await state.goForward();
    await state.loadTree();
    expect(computer.goUp).toHaveBeenCalledOnce();
    expect(computer.goBack).toHaveBeenCalledOnce();
    expect(computer.goForward).toHaveBeenCalledOnce();
    expect(computer.refresh).toHaveBeenCalledOnce();

    await expect(state.createFolder('Nova')).rejects.toThrow(
      'Não é possível criar pastas em uma unidade externa.',
    );

    await state.renameEntry(entry(1, 'file', 'a'), 'novo');
    await state.renameEntries([]);
    await state.moveEntries([], null);
    await state.trashEntry(entry(1, 'file', 'a'));
    await state.trashSelectedEntries([]);
    await state.restoreEntry(entry(1, 'file', 'a'));
    await state.restoreEntries([]);
    await state.permanentDeleteEntry(entry(1, 'file', 'a'));
    await state.permanentDeleteEntries([]);
    await state.emptyTrash();
    await state.loadQuota();
    await state.loadStorageTargets();
    await state.loadPinnedFolders();
    await state.togglePinnedFolder(1);
    await state.loadTrash();
    await state.loadTrashRetention();
    await state.setTrashRetention(1);
    await state.setViewMode('trash');
    await state.loadLinkedAccounts();
    await state.linkGoogleDrive();
    await state.unlinkGoogleAccount(1);
    state.setStorageProvider('google_drive');
    state.resetToRoot();
    state.clearDecryptedPresentationData();

    expect(computerRef.selectedTarget.value).toBeNull();
    expect(state.storageTargets.value).toEqual([]);
    expect(state.pinnedFolderIds.value).toEqual([]);
    expect(state.storageProvider.value).toBe('local');
  });

  it('forwards display, details, loading and status refs', () => {
    const displayMode = ref<'list' | 'grid'>('list');
    const detailsPaneOpen = ref(false);
    const loading = ref(true);
    const error = ref<string | null>('erro');
    const state = createComputerDriveState(
      createComputer({ loading, error }),
      preferences(displayMode, detailsPaneOpen),
    );

    expect(state.displayMode.value).toBe('list');
    expect(state.isLoading.value).toBe(true);
    expect(state.error.value).toBe('erro');
    expect(state.canGoBack.value).toBe(true);
    expect(state.canGoForward.value).toBe(false);
    expect(state.canGoUp.value).toBe(true);

    state.setDisplayMode('grid');
    expect(displayMode.value).toBe('grid');
    state.toggleDetailsPane();
    expect(detailsPaneOpen.value).toBe(true);
    state.toggleDetailsPane();
    expect(detailsPaneOpen.value).toBe(false);
  });
});
