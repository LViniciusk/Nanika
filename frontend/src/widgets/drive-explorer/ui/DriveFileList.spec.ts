import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { computed, nextTick, ref, type Ref } from 'vue';
import DriveFileList from './DriveFileList.vue';
import {
  clearDraggedDriveEntries,
  draggedDriveEntries,
  setDraggedDriveEntries,
} from '@/features/file-operations/model/drive-drag';
import { vaultSession } from '@/entities/vault/model/vault-session';
import * as thumbnailLoader from '@/entities/drive-entry/lib/thumbnail-loader';
import type {
  BreadcrumbItem,
  DriveEntry,
  DriveState,
  QuotaState,
} from '@/entities/drive-entry/model/drive-state';
import type {
  FileSortColumn,
  FoldersMode,
  SortDirection,
} from '@/entities/drive-entry/lib/file-list-sort';

enableAutoUnmount(afterEach);

vi.mock('@/entities/vault/model/vault-session', async () => {
  const { ref } = await import('vue');
  const isUnlocked = ref(false);
  return {
    vaultSession: {
      isUnlocked,
      decryptMetadataName: vi.fn(async (ciphertext: string) => ciphertext),
      encryptMetadataName: vi.fn(async (plaintext: string) => plaintext),
      lockVault: vi.fn(() => {
        isUnlocked.value = false;
      }),
    },
  };
});

vi.mock('@/entities/drive-entry/lib/thumbnail-loader', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/entities/drive-entry/lib/thumbnail-loader')>();
  return {
    ...actual,
    loadThumbnail: vi.fn(actual.loadThumbnail),
  };
});

const COLUMN_WIDTHS_KEY = 'nanika.file-list.column-widths';
const DETAILS_WIDTH_KEY = 'nanika.file-list.details-width';

function folderEntry(
  id: number,
  name: string,
  parentId: number | null = null,
  overrides: Partial<DriveEntry> = {},
): DriveEntry {
  return {
    id,
    kind: 'folder',
    encryptedName: `enc-folder-${id}`,
    decryptedName: name,
    parentId,
    sizeBytes: 0,
    ...overrides,
  };
}

function fileEntry(
  id: number,
  name: string,
  sizeBytes = 1024,
  parentId: number | null = null,
  overrides: Partial<DriveEntry> = {},
): DriveEntry {
  return {
    id,
    kind: 'file',
    encryptedName: `enc-file-${id}`,
    decryptedName: name,
    parentId,
    sizeBytes,
    storageProvider: 'local',
    ...overrides,
  };
}

function defaultEntries(): DriveEntry[] {
  return [
    folderEntry(10, 'Documentos'),
    fileEntry(20, 'planilha.xlsx', 15360, null, { mimeType: 'application/vnd.ms-excel' }),
    folderEntry(11, 'Fotos'),
    fileEntry(30, 'foto.png', 2048, 10, { mimeType: 'image/png' }),
  ];
}

interface StateOptions {
  entries?: DriveEntry[];
  trashEntries?: DriveEntry[];
  currentFolderId?: number | null;
  viewMode?: 'drive' | 'trash';
  displayMode?: 'list' | 'grid';
  detailsPaneOpen?: boolean;
  selectedKeys?: string[];
  searchQuery?: string;
  isLoading?: boolean;
  quota?: Partial<QuotaState>;
  sortColumn?: FileSortColumn;
  sortDirection?: SortDirection;
}

interface Harness {
  state: DriveState;
  entries: Ref<DriveEntry[]>;
  trashEntries: Ref<DriveEntry[]>;
  currentFolderId: Ref<number | null>;
  selectedKeys: Ref<Set<string>>;
  displayMode: Ref<'list' | 'grid'>;
  sortColumn: Ref<FileSortColumn>;
  sortDirection: Ref<SortDirection>;
  foldersMode: Ref<FoldersMode>;
  detailsPaneOpen: Ref<boolean>;
  viewMode: Ref<'drive' | 'trash'>;
  searchQuery: Ref<string>;
  quota: Ref<QuotaState>;
  isLoading: Ref<boolean>;
  error: Ref<string | null>;
  pinnedFolderIds: Ref<number[]>;
}

function createState(options: StateOptions = {}): Harness {
  const entries = ref<DriveEntry[]>(options.entries ?? defaultEntries());
  const trashEntries = ref<DriveEntry[]>(options.trashEntries ?? []);
  const currentFolderId = ref<number | null>(options.currentFolderId ?? null);
  const selectedKeys = ref<Set<string>>(new Set(options.selectedKeys ?? []));
  const displayMode = ref<'list' | 'grid'>(options.displayMode ?? 'list');
  const sortColumn = ref<FileSortColumn>(options.sortColumn ?? 'name');
  const sortDirection = ref<SortDirection>(options.sortDirection ?? 'asc');
  const foldersMode = ref<FoldersMode>('mixed');
  const detailsPaneOpen = ref(options.detailsPaneOpen ?? false);
  const viewMode = ref<'drive' | 'trash'>(options.viewMode ?? 'drive');
  const searchQuery = ref(options.searchQuery ?? '');
  const isLoading = ref(options.isLoading ?? false);
  const error = ref<string | null>(null);
  const pinnedFolderIds = ref<number[]>([]);
  const quota = ref<QuotaState>({
    usedBytes: 0,
    maxBytes: 1000,
    usedFiles: 0,
    maxFiles: 100000,
    gdriveUsedBytes: 0,
    gdriveMaxBytes: 0,
    ...options.quota,
  });

  function matchesSearch(entry: DriveEntry): boolean {
    const query = searchQuery.value.trim().toLowerCase();
    if (!query) return true;
    return (entry.decryptedName ?? '').toLowerCase().includes(query);
  }

  const currentEntries = computed<DriveEntry[]>(() => {
    const visible = entries.value.filter(
      (entry) =>
        !entry.isHidden &&
        entry.parentId === currentFolderId.value &&
        !(viewMode.value === 'trash') &&
        matchesSearch(entry),
    );
    if (currentFolderId.value === null || viewMode.value === 'trash') return visible;
    const currentFolder = entries.value.find(
      (entry) => entry.kind === 'folder' && entry.id === currentFolderId.value,
    );
    const parentEntry: DriveEntry = {
      id: -9999,
      kind: 'folder',
      encryptedName: '..',
      decryptedName: '..',
      parentId: currentFolder?.parentId ?? null,
      sizeBytes: 0,
    };
    return [parentEntry, ...visible];
  });

  const visibleTrashEntries = computed<DriveEntry[]>(() =>
    trashEntries.value.filter((entry) => !entry.isHidden && matchesSearch(entry)),
  );

  const selectedEntries = computed<DriveEntry[]>(() => {
    const source = viewMode.value === 'trash' ? trashEntries.value : entries.value;
    return source.filter((entry) => selectedKeys.value.has(`${entry.kind}-${entry.id}`));
  });

  const currentPath = computed<BreadcrumbItem[]>(() => {
    const root: BreadcrumbItem = { id: null, name: 'Meu Drive' };
    if (currentFolderId.value === null) return [root];
    const folder = entries.value.find(
      (entry) => entry.kind === 'folder' && entry.id === currentFolderId.value,
    );
    return folder ? [root, { id: folder.id, name: folder.decryptedName ?? 'Pasta' }] : [root];
  });

  const state: DriveState = {
    entries,
    currentEntries,
    currentFolderId,
    currentPath,
    canGoBack: computed(() => false),
    canGoForward: computed(() => false),
    canGoUp: computed(() => currentFolderId.value !== null),
    isLoading,
    error,
    selectedKeys,
    displayMode,
    sortColumn,
    sortDirection,
    foldersMode,
    searchQuery,
    viewMode,
    detailsPaneOpen,
    quota,
    storageTargets: ref([]),
    pinnedFolderIds,
    pinnedFoldersLoading: ref(false),
    pinnedFoldersError: ref<string | null>(null),
    trashEntries,
    trashRetentionDays: ref(30),
    visibleTrashEntries,
    selectedEntries,
    storageProvider: ref<'local' | 'google_drive'>('local'),
    linkedAccounts: ref([]),

    setStorageProvider: vi.fn(),
    loadLinkedAccounts: vi.fn().mockResolvedValue(undefined),
    linkGoogleDrive: vi.fn().mockResolvedValue(undefined),
    unlinkGoogleAccount: vi.fn().mockResolvedValue(undefined),
    loadTree: vi.fn().mockResolvedValue(undefined),
    loadQuota: vi.fn().mockResolvedValue(undefined),
    loadStorageTargets: vi.fn().mockResolvedValue(undefined),
    loadPinnedFolders: vi.fn().mockResolvedValue(undefined),
    togglePinnedFolder: vi.fn().mockResolvedValue(undefined),
    loadTrash: vi.fn().mockResolvedValue(undefined),
    loadTrashRetention: vi.fn().mockResolvedValue(undefined),
    setTrashRetention: vi.fn().mockResolvedValue(undefined),
    setViewMode: vi.fn(async (mode: 'drive' | 'trash') => {
      viewMode.value = mode;
    }),
    createFolder: vi.fn().mockResolvedValue(99),
    renameEntry: vi.fn().mockResolvedValue(undefined),
    renameEntries: vi.fn().mockResolvedValue(undefined),
    moveEntries: vi.fn().mockResolvedValue(undefined),
    trashEntry: vi.fn().mockResolvedValue(undefined),
    trashSelectedEntries: vi.fn().mockResolvedValue(undefined),
    restoreEntry: vi.fn().mockResolvedValue(undefined),
    restoreEntries: vi.fn().mockResolvedValue(undefined),
    permanentDeleteEntry: vi.fn().mockResolvedValue(undefined),
    permanentDeleteEntries: vi.fn().mockResolvedValue(undefined),
    emptyTrash: vi.fn().mockResolvedValue(undefined),
    navigateTo: vi.fn(),
    navigateUp: vi.fn(),
    goBack: vi.fn(),
    goForward: vi.fn(),
    setDisplayMode: vi.fn((mode: 'list' | 'grid') => {
      displayMode.value = mode;
    }),
    setSort: vi.fn(),
    setSearchQuery: vi.fn((query: string) => {
      searchQuery.value = query;
    }),
    toggleDetailsPane: vi.fn(),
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
    resetToRoot: vi.fn(),
    clearDecryptedPresentationData: vi.fn(),
  };

  return {
    state,
    entries,
    trashEntries,
    currentFolderId,
    selectedKeys,
    displayMode,
    sortColumn,
    sortDirection,
    foldersMode,
    detailsPaneOpen,
    viewMode,
    searchQuery,
    quota,
    isLoading,
    error,
    pinnedFolderIds,
  };
}

function mountList(
  harness: Harness,
  props: Record<string, unknown> = {},
): VueWrapper<InstanceType<typeof DriveFileList>> {
  return mount(DriveFileList, {
    props: { state: harness.state, ...props },
  }) as VueWrapper<InstanceType<typeof DriveFileList>>;
}

function rowKey(kind: 'file' | 'folder', id: number): string {
  return `${kind}-${id}`;
}

function row(wrapper: VueWrapper, key: string) {
  return wrapper.find(`[data-item-key="${key}"]`);
}

async function openRowMenu(
  wrapper: VueWrapper,
  key: string,
  position = { clientX: 30, clientY: 30 },
) {
  await row(wrapper, key).trigger('contextmenu', position);
  await nextTick();
}

function menuItem(wrapper: VueWrapper, label: string) {
  const item = wrapper
    .findAll('.action-menu .menu-item')
    .find((candidate) => candidate.text().includes(label));
  if (!item) throw new Error(`Menu item not found: ${label}`);
  return item;
}

async function clickMenu(wrapper: VueWrapper, label: string) {
  await menuItem(wrapper, label).trigger('click');
  await nextTick();
}

function pressKey(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  window.dispatchEvent(event);
  return event;
}

describe('DriveFileList.vue', () => {
  beforeEach(() => {
    localStorage.clear();
    clearDraggedDriveEntries();
    thumbnailLoader.clearThumbnails();
  });

  afterEach(() => {
    clearDraggedDriveEntries();
    (vaultSession.isUnlocked as Ref<boolean>).value = false;
    thumbnailLoader.clearThumbnails();
    vi.restoreAllMocks();
    document
      .querySelectorAll('.rename-backdrop, .dialog-backdrop, .modal-backdrop, .picker-backdrop')
      .forEach((element) => element.remove());
  });

  describe('rendering', () => {
    it('names each focusable row and exposes sort state and keyboard resizing', async () => {
      const harness = createState();
      const wrapper = mountList(harness);
      expect(row(wrapper, rowKey('folder', 10)).attributes('aria-label')).toBe('Documentos');
      const name = wrapper.get('.file-list-header .col-name[role="columnheader"]');
      expect(name.attributes('aria-sort')).toBe('ascending');
      expect(name.get('button').text()).toContain('Nome');
      const separator = name.get('[role="separator"]');
      expect(separator.attributes('tabindex')).toBe('0');
      const width = Number(separator.attributes('aria-valuenow'));
      await separator.trigger('keydown', { key: 'ArrowRight' });
      expect(Number(separator.attributes('aria-valuenow'))).toBeGreaterThan(width);
    });

    it('renders the list header, folder/file rows and readable metadata', () => {
      const harness = createState();
      const wrapper = mountList(harness);

      expect(wrapper.find('.file-list-header').exists()).toBe(true);
      expect(wrapper.findAll('.file-list-header .col-label').map((label) => label.text())).toEqual([
        'Nome',
        'Tipo',
        'Última modificação',
        'Tamanho armazenado',
      ]);
      expect(wrapper.findAll('.file-row')).toHaveLength(3);

      const folderRow = row(wrapper, rowKey('folder', 10));
      expect(folderRow.text()).toContain('Documentos');
      expect(folderRow.get('.col-type').text()).toBe('Pasta');
      expect(folderRow.text()).toContain('—');

      const fileRow = row(wrapper, rowKey('file', 20));
      expect(fileRow.text()).toContain('planilha.xlsx');
      expect(fileRow.text()).toContain('Planilha');
      expect(fileRow.text()).toContain('15 KB');
      expect(fileRow.get('.file-icon').attributes('data-icon-name')).toBe('application-msexcel');

      expect(wrapper.html()).not.toContain('enc-folder-10');
      expect(wrapper.html()).not.toContain('enc-file-20');
      expect(wrapper.find('.grid-layout').exists()).toBe(false);
      expect(wrapper.findAll('.file-list-view-toggle button')[0]!.classes()).toContain('active');
    });

    it('renders grid cards and keeps folders and files in a mixed grid by default', () => {
      const harness = createState({ displayMode: 'grid' });
      const wrapper = mountList(harness);

      expect(wrapper.find('.grid-layout').exists()).toBe(true);
      expect(wrapper.find('.mixed-grid').exists()).toBe(true);
      expect(wrapper.findAll('.grid-card')).toHaveLength(3);
      expect(wrapper.find('.mixed-folder-card').text()).toContain('Documentos');
      const fileCard = wrapper.find('.file-card:not(.mixed-folder-card)');
      expect(fileCard.text()).toContain('planilha.xlsx');
      expect(wrapper.find('.grid-sort-header').text()).toContain('Nome');
      expect(wrapper.find('.file-list-header').exists()).toBe(false);
      expect(wrapper.findAll('.file-list-view-toggle button')[1]!.classes()).toContain('active');
    });

    it('waits for visible files while background files wait', async () => {
      (vaultSession.isUnlocked as Ref<boolean>).value = true;
      const thumbnail = vi.mocked(thumbnailLoader.loadThumbnail);
      await flushPromises();
      thumbnail.mockClear();
      const first = fileEntry(31, 'ativo.jpg', 2048);
      const outside = fileEntry(32, 'fora.jpg', 2048);
      const child = fileEntry(33, 'capa.jpg', 2048, 10);
      let finishFirst!: () => void;
      thumbnail.mockImplementation(async (entry) => {
        if (entry.id !== first.id) return;
        await new Promise<void>((resolve) => {
          finishFirst = resolve;
        });
        thumbnailLoader.setThumbnail(first.id, 'data:image/png;base64,iVBORw0KGgo=');
      });
      const harness = createState({
        displayMode: 'grid',
        entries: [folderEntry(10, 'Fotos'), folderEntry(11, 'Outras'), first, outside, child],
      });
      const wrapper = mountList(harness, { preparingUnlock: true });
      vi.spyOn(wrapper.element, 'getBoundingClientRect').mockReturnValue({
        top: 50,
        bottom: 450,
      } as DOMRect);
      for (const key of ['folder-10', 'file-31']) {
        vi.spyOn(row(wrapper, key).element, 'getBoundingClientRect').mockReturnValue({
          top: 100,
          bottom: 200,
        } as DOMRect);
      }
      for (const key of ['folder-11', 'file-32']) {
        vi.spyOn(row(wrapper, key).element, 'getBoundingClientRect').mockReturnValue({
          top: 500,
          bottom: 600,
        } as DOMRect);
      }

      const complete = vi.fn();
      const ready = wrapper.vm.prepareInitialThumbnails().then(complete);
      await flushPromises();
      // Items stay visually locked behind the modal until preparingUnlock finishes.
      expect(
        row(wrapper, 'file-31').get('.thumbnail-icon .file-icon').attributes('data-icon-name'),
      ).toBe('application-octet-stream');
      expect(row(wrapper, 'file-31').text()).toContain('enc-file-31');
      expect(row(wrapper, 'file-31').find('.file-thumbnail-image').exists()).toBe(false);
      expect(thumbnail).toHaveBeenCalledTimes(1);
      expect(thumbnail).toHaveBeenCalledWith(first, true);
      expect(complete).not.toHaveBeenCalled();
      finishFirst();
      await ready;
      expect(complete).toHaveBeenCalledOnce();

      await wrapper.setProps({ preparingUnlock: false });
      await flushPromises();
      expect(row(wrapper, 'file-31').classes()).toContain('image-card');
      expect(row(wrapper, 'file-31').text()).toContain('ativo.jpg');
      expect(thumbnail).toHaveBeenCalledWith(outside, 'normal', expect.any(AbortSignal));
      expect(thumbnail).toHaveBeenCalledWith(child, 'background');
    });

    it('prefetches thumbnails hierarchically by folder depth (depth 1 before depth 2) in background', async () => {
      (vaultSession.isUnlocked as Ref<boolean>).value = true;
      const thumbnail = vi.mocked(thumbnailLoader.loadThumbnail);
      thumbnail.mockClear();
      const callOrder: Array<{ id: number; priority: unknown }> = [];
      thumbnail.mockImplementation(async (entry, priority) => {
        callOrder.push({ id: entry.id, priority });
        thumbnailLoader.setThumbnail(entry.id, `data:image/png;base64,${entry.id}`);
      });

      const rootFolderA = folderEntry(10, 'Pasta A', null);
      const rootFolderB = folderEntry(11, 'Pasta B', null);
      const nestedFolder = folderEntry(20, 'Subpasta A1', 10);

      const aCover = fileEntry(101, 'a1.jpg', 1024, 10);
      const aExtra = fileEntry(102, 'a2.jpg', 1024, 10);
      const bCover = fileEntry(103, 'b1.jpg', 1024, 11);
      const bExtra = fileEntry(104, 'b2.jpg', 1024, 11);
      const deepChild = fileEntry(201, 'deep.jpg', 1024, 20);

      const harness = createState({
        displayMode: 'grid',
        entries: [
          rootFolderA,
          rootFolderB,
          nestedFolder,
          aCover,
          aExtra,
          bCover,
          bExtra,
          deepChild,
        ],
      });
      mountList(harness);
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await flushPromises();

      const depth1Extras = [aExtra.id, bExtra.id];
      const maxDepth1Index = Math.max(
        ...depth1Extras.map((id) => callOrder.findIndex((item) => item.id === id)),
      );
      const deepIndex = callOrder.findIndex((item) => item.id === deepChild.id);

      expect(maxDepth1Index).toBeGreaterThan(-1);
      expect(deepIndex).toBeGreaterThan(maxDepth1Index);
      expect(callOrder[deepIndex]?.priority).toBe('background');
      expect(callOrder.find((item) => item.id === aExtra.id)?.priority).toBe('background');
      expect(callOrder.find((item) => item.id === bExtra.id)?.priority).toBe('background');
    });

    it('cancels stale background prefetch when navigating into a folder and starts prefetching its subfolders', async () => {
      (vaultSession.isUnlocked as Ref<boolean>).value = true;
      const cancelSpy = vi.spyOn(thumbnailLoader, 'cancelBackgroundThumbnails');
      const thumbnail = vi.mocked(thumbnailLoader.loadThumbnail);
      thumbnail.mockClear();
      let releaseChild!: () => void;
      thumbnail.mockImplementation(async (entry, priority) => {
        if (entry.id === 102 && priority === 'background') {
          await new Promise<void>((resolve) => {
            releaseChild = resolve;
          });
          return;
        }
        thumbnailLoader.setThumbnail(entry.id, `data:image/png;base64,${entry.id}`);
      });

      const rootFolderA = folderEntry(10, 'Pasta A', null);
      const childSubfolder = folderEntry(20, 'Subpasta A1', 10);
      const aCover = fileEntry(101, 'a1.jpg', 1024, 10);
      const aExtra = fileEntry(102, 'a2.jpg', 1024, 10);
      const subChild = fileEntry(202, 'sub2.jpg', 1024, 20);
      const subChildExtra = fileEntry(203, 'sub3.jpg', 1024, 20);

      const harness = createState({
        displayMode: 'grid',
        entries: [rootFolderA, childSubfolder, aCover, aExtra, subChild, subChildExtra],
      });
      mountList(harness);
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await flushPromises();

      cancelSpy.mockClear();
      thumbnail.mockClear();
      harness.currentFolderId.value = 10;
      await flushPromises();
      releaseChild?.();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await flushPromises();

      expect(cancelSpy).toHaveBeenCalled();
      expect(thumbnail).toHaveBeenCalledWith(subChildExtra, 'background');
    });

    it('stops deeper hierarchy prefetch (depth 2+) when thumbnail cache is full', async () => {
      (vaultSession.isUnlocked as Ref<boolean>).value = true;
      const fullSpy = vi.spyOn(thumbnailLoader, 'isThumbnailCacheFull').mockReturnValue(true);
      const thumbnail = vi.mocked(thumbnailLoader.loadThumbnail);
      thumbnail.mockClear();
      thumbnail.mockImplementation(async (entry) => {
        thumbnailLoader.setThumbnail(entry.id, `data:image/png;base64,${entry.id}`);
      });

      const rootFolderA = folderEntry(10, 'Pasta A', null);
      const nestedFolder = folderEntry(20, 'Subpasta A1', 10);
      const aCover = fileEntry(101, 'a1.jpg', 1024, 10);
      const aExtra = fileEntry(102, 'a2.jpg', 1024, 10);
      const deepChild = fileEntry(201, 'deep.jpg', 1024, 20);

      const harness = createState({
        displayMode: 'grid',
        entries: [rootFolderA, nestedFolder, aCover, aExtra, deepChild],
      });
      mountList(harness);
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await flushPromises();

      // Depth 1 children of rootFolderA still load, while depth 2 is stopped by cache limit.
      expect(thumbnail).toHaveBeenCalledWith(aExtra, 'background');
      expect(thumbnail).not.toHaveBeenCalledWith(deepChild, 'background');
      fullSpy.mockRestore();
    });

    it('discards a pending cover name after lock', async () => {
      (vaultSession.isUnlocked as Ref<boolean>).value = true;
      let release!: (name: string) => void;
      const decrypt = vi.mocked(vaultSession.decryptMetadataName);
      decrypt.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      const harness = createState({
        displayMode: 'grid',
        entries: [
          folderEntry(10, 'Fotos'),
          fileEntry(30, '', 2048, 10, { decryptedName: null, encryptedName: 'private' }),
        ],
      });
      const wrapper = mountList(harness);
      await vi.waitFor(() => expect(decrypt).toHaveBeenCalledWith('private'));
      (vaultSession.isUnlocked as Ref<boolean>).value = false;
      await wrapper.setProps({ locked: true });
      release('private.jpg');
      await flushPromises();
      expect(harness.entries.value[1]?.decryptedName).toBeNull();
      expect(thumbnailLoader.loadThumbnail).not.toHaveBeenCalled();
    });

    it('loads subfolder preview thumbnails in grid mode without opening the folder even if entries reload mid-flight', async () => {
      (vaultSession.isUnlocked as Ref<boolean>).value = true;
      let resolveDecrypt!: (name: string) => void;
      vi.mocked(vaultSession.decryptMetadataName).mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveDecrypt = resolve;
          }),
      );
      vi.mocked(thumbnailLoader.loadThumbnail).mockImplementation(async (entry) => {
        thumbnailLoader.setThumbnail(entry.id, 'data:image/png;base64,iVBORw0KGgo=');
      });

      const harness = createState({
        displayMode: 'grid',
        entries: [
          folderEntry(10, 'Fotos'),
          fileEntry(30, '', 2048, 10, { decryptedName: null, encryptedName: 'enc-photo-30' }),
        ],
      });
      const wrapper = mountList(harness);
      await nextTick();

      // Simulate concurrent drive.loadTree() replacing entries array before decrypt finishes
      harness.entries.value = [
        folderEntry(10, 'Fotos'),
        fileEntry(30, '', 2048, 10, { decryptedName: null, encryptedName: 'enc-photo-30' }),
      ];

      resolveDecrypt('capa.jpg');
      await flushPromises();
      await nextTick();

      const folderIcon = wrapper.find('.mixed-folder-card .folder-papirus-icon');
      expect(folderIcon.exists()).toBe(true);
      expect(folderIcon.attributes('data-icon-name')).toBe('folder');
      expect(wrapper.find('.mixed-folder-card .folder-thumbnail-image').exists()).toBe(false);
    });

    it('splits folders and files into separate grid sections when foldersMode is top', async () => {
      const harness = createState({ displayMode: 'grid' });
      const wrapper = mountList(harness);

      harness.foldersMode.value = 'top';
      await nextTick();

      expect(wrapper.find('.mixed-grid').exists()).toBe(false);
      expect(wrapper.findAll('.folders-grid .grid-card')).toHaveLength(2);
      expect(wrapper.findAll('.files-grid .grid-card')).toHaveLength(1);
      expect(wrapper.find('.folders-grid').text()).toContain('Documentos');
      expect(wrapper.find('.files-grid').text()).toContain('planilha.xlsx');
    });

    it('shows the empty state in grid and list views including subfolders containing only ..', async () => {
      const empty = createState({ entries: [], displayMode: 'grid' });
      const wrapper = mountList(empty);
      expect(wrapper.find('.grid-empty-state').text()).toContain('Esta pasta está vazia.');

      const loading = createState({ entries: [], displayMode: 'grid', isLoading: true });
      const loadingWrapper = mountList(loading);
      expect(loadingWrapper.find('.grid-empty-state').exists()).toBe(false);

      const list = createState({ entries: [] });
      const listWrapper = mountList(list);
      expect(listWrapper.findAll('.file-row')).toHaveLength(0);
      expect(listWrapper.find('.grid-empty-state').text()).toContain('Esta pasta está vazia.');

      const emptySubfolder = createState({
        entries: [folderEntry(-9999, '..', null)],
        displayMode: 'list',
      });
      const subWrapper = mountList(emptySubfolder);
      expect(subWrapper.find('.grid-empty-state').text()).toContain('Esta pasta está vazia.');
    });

    it('shows empty search message when searchQuery has no matches and renders modifiedAt/Texto', async () => {
      const harness = createState({
        entries: [fileEntry(55, 'notas.txt', 120, null, { modifiedAt: '27/11/2026, 20:00' })],
        displayMode: 'list',
      });
      const wrapper = mountList(harness);
      expect(wrapper.find('.file-row .col-type').text()).toBe('Texto');
      expect(wrapper.find('.file-row .col-modified').text()).toBe('27/11/2026, 20:00');

      harness.entries.value = [];
      harness.searchQuery.value = 'nao-existe';
      await nextTick();

      expect(wrapper.findAll('.grid-card')).toHaveLength(0);
      expect(wrapper.find('.grid-empty-state').text()).toContain('Nenhum resultado encontrado.');
    });

    it('renders locked names, icons and obfuscated sizes', () => {
      const harness = createState({
        entries: [
          folderEntry(10, 'Documentos', null, { encryptedName: 'encrypted-folder-name-10' }),
          fileEntry(20, 'planilha.xlsx', 15360, null, {
            encryptedName: 'encrypted-file-name-20',
          }),
        ],
      });
      const wrapper = mountList(harness, { locked: true });

      const folderRow = row(wrapper, rowKey('folder', 10));
      const fileRow = row(wrapper, rowKey('file', 20));
      expect(folderRow.get('.file-name').text()).toBe('encrypted-folder-name-10');
      expect(fileRow.get('.file-name').text()).toBe('encrypted-file-name-20');
      expect(wrapper.text()).not.toContain('Documentos');
      expect(wrapper.text()).not.toContain('planilha.xlsx');
      expect(wrapper.text()).not.toContain('15 KB');
      expect(fileRow.text()).toContain('MTUgS0I=');
      expect(folderRow.get('.file-icon').attributes('data-icon-name')).toBe(
        'application-octet-stream',
      );
      expect(fileRow.get('.file-icon').attributes('data-icon-name')).toBe(
        'application-octet-stream',
      );
    });

    it.each(['mixed', 'top'] as const)(
      'uses the file icon and outline for locked folders in the %s grid',
      async (foldersMode) => {
        const harness = createState({ displayMode: 'grid' });
        harness.foldersMode.value = foldersMode;
        const wrapper = mountList(harness, {
          locked: true,
          thumbnailSource: { 20: 'data:image/png;base64,AAA' },
        });

        const folder = row(wrapper, 'folder-10');
        const thumbnail = folder.get('.folder-preview-viewport');
        expect(thumbnail.classes()).toContain('file-card-thumbnail');
        expect(thumbnail.classes()).toContain('is-icon-only');
        expect(thumbnail.get('.thumbnail-icon .file-icon').attributes('data-icon-name')).toBe(
          'application-octet-stream',
        );
        expect(thumbnail.find('.folder-art-layer').exists()).toBe(false);

        const file = row(wrapper, 'file-20').get('.file-card-thumbnail');
        expect(file.classes()).toContain('is-icon-only');
        expect(file.get('.thumbnail-icon .file-icon').attributes('data-icon-name')).toBe(
          'application-octet-stream',
        );
        expect(file.attributes('style') ?? '').not.toContain('data:image');

        await wrapper.setProps({ locked: false });
        expect(folder.get('.folder-preview-viewport').classes()).not.toContain(
          'file-card-thumbnail',
        );
        expect(folder.get('.folder-preview-viewport').classes()).not.toContain('is-icon-only');
        expect(folder.find('[data-icon-name="folder"]').exists()).toBe(true);
      },
    );

    it('shows the file icon for a folder in Este Computador while the vault is locked', async () => {
      const harness = createState({ displayMode: 'grid' });
      const wrapper = mountList(harness, { computerMode: true });
      const folder = row(wrapper, 'folder-10');
      expect(
        folder.get('.file-card-thumbnail .thumbnail-icon .file-icon').attributes('data-icon-name'),
      ).toBe('application-octet-stream');

      (vaultSession.isUnlocked as Ref<boolean>).value = true;
      await nextTick();
      expect(folder.find('[data-icon-name="folder"]').exists()).toBe(true);
    });

    it('uses thumbnailSource for file cards while keeping empty and non-empty folders uniform with Papirus icons', () => {
      const harness = createState({
        displayMode: 'grid',
        entries: [
          folderEntry(10, 'Documentos'),
          fileEntry(20, 'planilha.xlsx', 15360, null, { mimeType: 'application/vnd.ms-excel' }),
          folderEntry(11, 'Fotos'),
          folderEntry(12, 'Compactados'),
          fileEntry(30, 'foto.png', 2048, 10, { mimeType: 'image/png' }),
          fileEntry(40, 'arquivo.rar', 4096, 12),
        ],
      });
      const wrapper = mountList(harness, {
        thumbnailSource: {
          20: 'data:image/png;base64,FILE',
          30: 'data:image/png;base64,CHILD',
        },
      });

      const fileCard = wrapper.find('.file-card:not(.mixed-folder-card)');
      expect(fileCard.get('.file-thumbnail-image').attributes('src')).toBe(
        'data:image/png;base64,FILE',
      );
      for (const id of [10, 11, 12]) {
        const folderCard = row(wrapper, rowKey('folder', id));
        expect(folderCard.find('.folder-thumbnail').exists()).toBe(false);
        expect(folderCard.find('.folder-thumbnail-generic').exists()).toBe(false);
        expect(folderCard.find('.folder-papirus-icon').attributes('data-icon-name')).toBe('folder');
      }
    });

    it('renders the parent ".." row in a subfolder and navigates to its parent', async () => {
      const harness = createState({ currentFolderId: 10 });
      const wrapper = mountList(harness);

      const parentRow = row(wrapper, rowKey('folder', -9999));
      expect(parentRow.exists()).toBe(true);
      expect(parentRow.text()).toContain('..');
      expect(parentRow.attributes('draggable')).toBe('false');

      await parentRow.trigger('dblclick');
      expect(harness.state.navigateTo).toHaveBeenCalledWith(null);
    });
  });

  describe('selection', () => {
    it('selects a single row on click and clears it on container click', async () => {
      const harness = createState();
      const wrapper = mountList(harness);

      await row(wrapper, rowKey('file', 20)).trigger('click');
      expect(harness.selectedKeys.value).toEqual(new Set(['file-20']));
      expect(row(wrapper, rowKey('file', 20)).classes()).toContain('selected');

      await wrapper.find('.file-list-container').trigger('click');
      expect(harness.selectedKeys.value.size).toBe(0);
      expect(row(wrapper, rowKey('file', 20)).classes()).not.toContain('selected');
    });

    it('uses Ctrl or Meta to extend selection and a plain click to select one item', async () => {
      const harness = createState();
      const wrapper = mountList(harness);

      await row(wrapper, rowKey('folder', 10)).trigger('click');
      await row(wrapper, rowKey('file', 20)).trigger('click', { ctrlKey: true });
      expect(harness.selectedKeys.value).toEqual(new Set(['folder-10', 'file-20']));
      expect(wrapper.find('.file-list-container').classes()).toContain('multi-selection');

      await row(wrapper, rowKey('folder', 11)).trigger('click', { metaKey: true });
      expect(harness.selectedKeys.value).toEqual(new Set(['folder-10', 'file-20', 'folder-11']));

      await row(wrapper, rowKey('file', 20)).trigger('click');
      expect(harness.selectedKeys.value).toEqual(new Set(['file-20']));

      await row(wrapper, rowKey('folder', 10)).trigger('click', { ctrlKey: true });
      await row(wrapper, rowKey('file', 20)).trigger('click', { ctrlKey: true });
      expect(harness.selectedKeys.value).toEqual(new Set(['folder-10']));
    });

    it('selects every visible entry with Ctrl+A and excludes the virtual parent', async () => {
      const rootHarness = createState();
      const rootWrapper = mountList(rootHarness);

      const event = pressKey('a', { ctrlKey: true });
      await nextTick();
      expect(event.defaultPrevented).toBe(true);
      expect(rootHarness.selectedKeys.value).toEqual(
        new Set(['folder-10', 'file-20', 'folder-11']),
      );

      const subfolderHarness = createState({ currentFolderId: 10 });
      rootWrapper.unmount();
      const subfolderWrapper = mountList(subfolderHarness);
      expect(subfolderWrapper.findAll('.file-row')).toHaveLength(2);
      pressKey('a', { metaKey: true });
      await nextTick();
      expect(subfolderHarness.selectedKeys.value).toEqual(new Set(['file-30']));
      expect(subfolderHarness.selectedKeys.value.has('folder--9999')).toBe(false);
    });
  });

  describe('opening', () => {
    it('navigates into a folder on double click and previews files', async () => {
      const entries = defaultEntries();
      entries[1] = fileEntry(20, 'foto.png');
      const harness = createState({ entries });
      const wrapper = mountList(harness);

      await row(wrapper, rowKey('folder', 10)).trigger('dblclick');
      expect(harness.state.navigateTo).toHaveBeenCalledWith(10);

      const file = row(wrapper, rowKey('file', 20));
      await file.trigger('dblclick');
      expect(wrapper.emitted('preview')).toEqual([[harness.entries.value[1]!, file.element]]);
    });

    it('hides preview menu action for unsupported binary files while opening NoPreviewCard on double click', async () => {
      const binFile = fileEntry(20, 'instalador.exe', 1024, null, {
        mimeType: 'application/octet-stream',
      });
      const harness = createState({
        entries: [binFile],
        selectedKeys: ['file-20'],
        detailsPaneOpen: true,
      });
      const wrapper = mountList(harness);

      await openRowMenu(wrapper, 'file-20');
      expect(wrapper.get('.action-menu').text()).not.toContain('Visualizar');
      expect(wrapper.get('.details-actions').text()).toContain('Baixar');
      expect(wrapper.get('.details-actions').text()).not.toContain('Visualizar');
      const binRowEl = row(wrapper, 'file-20');
      await binRowEl.trigger('dblclick');
      expect(wrapper.emitted('preview')).toEqual([[binFile, binRowEl.element]]);

      const textFile = fileEntry(21, 'anotações.txt');
      harness.entries.value = [textFile];
      await nextTick();
      const rowEl = row(wrapper, 'file-21');
      await rowEl.trigger('dblclick');
      expect(wrapper.emitted('preview')).toEqual([
        [binFile, binRowEl.element],
        [textFile, rowEl.element],
      ]);
    });

    it('does not preview files in the trash view', async () => {
      const trashFile = fileEntry(90, 'antigo.txt');
      const harness = createState({ viewMode: 'trash', trashEntries: [trashFile] });
      const wrapper = mountList(harness);

      await row(wrapper, rowKey('file', 90)).trigger('dblclick');

      expect(wrapper.emitted('preview')).toBeUndefined();
    });
  });

  describe('keyboard', () => {
    it.each(['mixed', 'top'] as const)(
      'selects with Space and activates with Enter in %s grid mode',
      async (mode) => {
        const entries = [folderEntry(10, 'Pasta'), fileEntry(20, 'clip.mp4')];
        const harness = createState({ entries, displayMode: 'grid' });
        const wrapper = mountList(harness);
        harness.state.foldersMode.value = mode;
        await nextTick();
        const folder = row(wrapper, 'folder-10');
        const video = row(wrapper, 'file-20');
        expect(folder.attributes('role')).toBe('button');
        expect(folder.attributes('tabindex')).toBe('0');
        expect(video.attributes('aria-label')).toBe('clip.mp4');
        await folder.trigger('keydown', { key: 'Enter' });
        await video.trigger('keydown', { key: ' ' });
        expect(harness.state.navigateTo).toHaveBeenCalledWith(10);
        expect(harness.selectedKeys.value).toEqual(new Set(['file-20']));
        expect(video.attributes('aria-pressed')).toBe('true');
        expect(wrapper.emitted('preview')).toBeUndefined();
        await video.trigger('keydown', { key: 'F2' });
        expect(wrapper.emitted('rename')).toEqual([[entries[1]]]);
        await video.trigger('keydown', { key: 'Delete' });
        expect(wrapper.emitted('trash')).toEqual([[entries[1]]]);
        await video.trigger('keydown', { key: ' ' });
        expect(harness.selectedKeys.value.size).toBe(0);
        await video.trigger('keydown', { key: 'Enter' });
        expect(wrapper.emitted('preview')).toEqual([[entries[1], video.element]]);
      },
    );

    it.each([{ key: 'F10', shiftKey: true }, { key: 'ContextMenu' }])(
      'opens and focuses the card menu with $key and restores focus on Escape',
      async (shortcut) => {
        const file = fileEntry(20, 'clip.mp4');
        const harness = createState({ entries: [file], displayMode: 'grid' });
        const wrapper = mount(DriveFileList, {
          attachTo: document.body,
          props: { state: harness.state },
        });
        try {
          const card = wrapper.get<HTMLElement>('[data-item-key="file-20"]');
          card.element.focus();
          await card.trigger('keydown', shortcut);
          const menu = wrapper.get('.action-menu');
          expect(menu.attributes('aria-label')).toBe('Ações de clip.mp4');
          const actions = menu.findAll('button');
          expect(document.activeElement).toBe(actions[0]!.element);
          await actions[0]!.trigger('keydown', { key: 'Tab', shiftKey: true });
          expect(document.activeElement).toBe(actions.at(-1)!.element);
          await actions.at(-1)!.trigger('keydown', { key: 'Escape' });
          expect(wrapper.find('.action-menu').exists()).toBe(false);
          expect(document.activeElement).toBe(card.element);
        } finally {
          wrapper.unmount();
        }
      },
    );

    it.each(['Enter', ' '])(
      'allows a toolbar button to handle %j while a video is selected',
      (key) => {
        const harness = createState({
          entries: [fileEntry(20, 'clip.mp4')],
          selectedKeys: ['file-20'],
        });
        const wrapper = mountList(harness);
        const button = document.createElement('button');
        button.textContent = 'Detalhes';
        document.body.append(button);
        try {
          const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
          button.dispatchEvent(event);
          expect(event.defaultPrevented).toBe(false);
          expect(wrapper.emitted('preview')).toBeUndefined();
        } finally {
          button.remove();
        }
      },
    );

    it('trashes the selection with Delete or Backspace and prevents the default action', async () => {
      const harness = createState({ selectedKeys: ['file-20'] });
      const wrapper = mountList(harness);
      const file = harness.entries.value[1]!;

      const deleteEvent = pressKey('Delete');
      await nextTick();
      expect(deleteEvent.defaultPrevented).toBe(true);
      expect(wrapper.emitted('bulk-trash')).toEqual([[[file]]]);

      harness.selectedKeys.value = new Set(['file-20']);
      await nextTick();
      const backspaceEvent = pressKey('Backspace');
      await nextTick();
      expect(backspaceEvent.defaultPrevented).toBe(true);
      expect(wrapper.emitted('bulk-trash')).toHaveLength(2);
    });

    it('uses permanent deletion in public mode and in the trash view', async () => {
      const publicHarness = createState({ selectedKeys: ['file-20'] });
      const publicWrapper = mountList(publicHarness, { publicMode: true });
      pressKey('Backspace');
      await nextTick();
      expect(publicWrapper.emitted('bulk-permanent-delete')).toEqual([
        [[publicHarness.entries.value[1]!]],
      ]);
      expect(publicWrapper.emitted('bulk-trash')).toBeUndefined();
      publicWrapper.unmount();

      const trashFile = fileEntry(90, 'antigo.txt');
      const trashHarness = createState({
        viewMode: 'trash',
        trashEntries: [trashFile],
        selectedKeys: ['file-90'],
      });
      const trashWrapper = mountList(trashHarness);
      pressKey('Delete');
      await nextTick();
      expect(trashWrapper.emitted('bulk-permanent-delete')).toEqual([[[trashFile]]]);
      expect(trashWrapper.emitted('bulk-trash')).toBeUndefined();
    });

    it('does not emit a bulk delete in computer mode or with no selection', async () => {
      const computerHarness = createState({ selectedKeys: ['file-20'] });
      const computerWrapper = mountList(computerHarness, { computerMode: true });
      pressKey('Delete');
      await nextTick();
      expect(computerWrapper.emitted('bulk-trash')).toBeUndefined();
      expect(computerWrapper.emitted('bulk-permanent-delete')).toBeUndefined();
      computerWrapper.unmount();

      const emptyHarness = createState();
      const emptyWrapper = mountList(emptyHarness);
      const event = pressKey('Delete');
      await nextTick();
      expect(event.defaultPrevented).toBe(false);
      expect(emptyWrapper.emitted('bulk-trash')).toBeUndefined();
    });

    it('F2 renames and Enter previews a single selected entry', async () => {
      const entries = defaultEntries();
      entries[1] = fileEntry(20, 'foto.png');
      const harness = createState({ selectedKeys: ['file-20'], entries });
      const wrapper = mountList(harness);

      pressKey('F2');
      await nextTick();
      expect(wrapper.emitted('rename')).toEqual([[harness.entries.value[1]!]]);

      pressKey('Enter');
      await nextTick();
      expect(wrapper.emitted('preview')).toEqual([[harness.entries.value[1]!]]);
    });

    it('ignores F2 and Enter with multi-selection', async () => {
      const harness = createState({ selectedKeys: ['folder-10', 'file-20'] });
      const wrapper = mountList(harness);

      pressKey('F2');
      pressKey('Enter');
      await nextTick();

      expect(wrapper.emitted('rename')).toBeUndefined();
      expect(wrapper.emitted('preview')).toBeUndefined();
    });

    it('Escape clears selection, closes the menu and closes details', async () => {
      const harness = createState({
        selectedKeys: ['file-20'],
        detailsPaneOpen: true,
      });
      const wrapper = mountList(harness);
      await openRowMenu(wrapper, 'file-20');
      expect(wrapper.find('.action-menu').exists()).toBe(true);

      pressKey('Escape');
      await nextTick();

      expect(harness.selectedKeys.value.size).toBe(0);
      expect(wrapper.find('.action-menu').exists()).toBe(false);
      expect(harness.detailsPaneOpen.value).toBe(false);
      expect(wrapper.find('.details-pane').exists()).toBe(false);
    });

    it('ignores shortcuts typed into inputs and while a dialog backdrop is open', async () => {
      const harness = createState({ selectedKeys: ['file-20'] });
      const wrapper = mountList(harness);

      const input = document.createElement('input');
      document.body.appendChild(input);
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }),
      );
      expect(wrapper.emitted('bulk-trash')).toBeUndefined();
      input.remove();

      const backdrop = document.createElement('div');
      backdrop.className = 'rename-backdrop';
      document.body.appendChild(backdrop);
      const event = pressKey('Delete');
      await nextTick();
      expect(event.defaultPrevented).toBe(false);
      expect(wrapper.emitted('bulk-trash')).toBeUndefined();
    });

    it('handles F2 and Delete on a focused row with single-entry emits', async () => {
      const harness = createState();
      const wrapper = mountList(harness);
      const fileRow = row(wrapper, rowKey('file', 20));

      await fileRow.trigger('keydown', { key: 'F2' });
      expect(wrapper.emitted('rename')).toEqual([[harness.entries.value[1]!]]);

      await fileRow.trigger('keydown', { key: 'Delete' });
      expect(wrapper.emitted('trash')).toEqual([[harness.entries.value[1]!]]);
      expect(wrapper.emitted('bulk-trash')).toBeUndefined();
    });

    it('does not trash a focused row in the trash view', async () => {
      const trashFile = fileEntry(90, 'antigo.txt');
      const harness = createState({ viewMode: 'trash', trashEntries: [trashFile] });
      const wrapper = mountList(harness);

      await row(wrapper, rowKey('file', 90)).trigger('keydown', { key: 'Delete' });

      expect(wrapper.emitted('trash')).toBeUndefined();
    });
  });

  describe('context menus', () => {
    it('exposes actions for the full selection in Details and the context menu', async () => {
      const harness = createState({
        selectedKeys: ['file-20', 'folder-10'],
        detailsPaneOpen: true,
      });
      const wrapper = mountList(harness);
      const bar = wrapper.get('.details-bulk-actions');

      expect(wrapper.find('.bulk-action-bar').exists()).toBe(false);
      expect(wrapper.get('.details-name').text()).toBe('2 itens selecionados');
      await openRowMenu(wrapper, 'file-20');
      expect(wrapper.get('.action-menu').text()).toContain('Mover selecionados para a lixeira');
      expect(wrapper.get('.action-menu').text()).not.toContain('Compartilhar');
      const action = (label: string) =>
        bar
          .findAll('button')
          .find(
            (button) =>
              button.text().endsWith(label) &&
              (label !== 'Mover' || !button.text().includes('entre')),
          )!;
      await action('Mover').trigger('click');
      await action('Mover entre discos').trigger('click');
      await action('Baixar').trigger('click');
      await action('Excluir').trigger('click');

      const expected = [harness.entries.value[0], harness.entries.value[1]];
      expect(wrapper.emitted('bulk-move')).toEqual([[expected, action('Mover').element]]);
      expect(wrapper.emitted('bulk-storage-move')).toEqual([
        [expected, action('Mover entre discos').element],
      ]);
      expect(wrapper.emitted('bulk-download')).toEqual([[expected]]);
      expect(wrapper.emitted('bulk-trash')).toEqual([[expected]]);
      expect(wrapper.emitted('move')).toBeUndefined();
      expect(wrapper.emitted('trash')).toBeUndefined();
    });

    it('restores all selected entries from the trash context menu', async () => {
      const trashed = [fileEntry(20, 'um.txt'), fileEntry(21, 'dois.txt')];
      const harness = createState({
        viewMode: 'trash',
        trashEntries: trashed,
        selectedKeys: ['file-20', 'file-21'],
      });
      const wrapper = mountList(harness);
      await openRowMenu(wrapper, 'file-20');
      await clickMenu(wrapper, 'Restaurar selecionados');
      expect(wrapper.emitted('bulk-restore')).toEqual([[trashed]]);
      expect(wrapper.emitted('restore')).toBeUndefined();
    });

    it('exposes only navigation actions for the synthetic parent entry', async () => {
      const parent = folderEntry(-9999, '..');
      const wrapper = mountList(createState({ entries: [parent] }));
      await openRowMenu(wrapper, 'folder--9999');
      expect(wrapper.findAll('.action-menu button').map((button) => button.text())).toEqual([
        'Subir uma pasta',
      ]);
    });

    it('hides disk actions for mixed selections and folders spanning disks', async () => {
      const entries = [
        folderEntry(10, 'Documentos'),
        folderEntry(20, 'Subpasta', 10),
        fileEntry(30, 'local.mp4', 10),
        fileEntry(31, 'pasta-local.mp4', 10, 10),
        fileEntry(40, 'remoto.mp4', 10, 20, {
          storageProvider: 'google_drive',
          externalStorageId: 3,
        }),
      ];
      const harness = createState({
        entries,
        selectedKeys: ['folder-10', 'file-30'],
        detailsPaneOpen: true,
      });
      const wrapper = mountList(harness);
      expect(wrapper.find('.bulk-action-bar').exists()).toBe(false);
      const bulkActions = wrapper.get('.details-bulk-actions');
      expect(bulkActions.text()).not.toContain('Mover entre discos');
      expect(bulkActions.text()).toContain('Mover');
      expect(bulkActions.text()).toContain('Renomear');
      expect(bulkActions.text()).toContain('Baixar');
      expect(bulkActions.text()).toContain('Excluir');

      harness.selectedKeys.value = new Set();
      await openRowMenu(wrapper, 'folder-10');
      expect(wrapper.get('.action-menu').text()).not.toContain('Mover entre discos');
    });

    it('offers moving private folders between disks without a folder share status', async () => {
      const harness = createState({ selectedKeys: ['folder-10'], detailsPaneOpen: true });
      const wrapper = mountList(harness);

      expect(wrapper.get('.details-list dd').text()).toBe('Pasta');
      expect(wrapper.get('.details-list').text()).not.toContain('Compartilhamento');
      await openRowMenu(wrapper, 'folder-10');
      expect(wrapper.get('.action-menu').text()).not.toContain('Compartilhar');
      await clickMenu(wrapper, 'Mover entre discos');
      expect(wrapper.emitted('storage-move')).toEqual([
        [harness.entries.value[0], row(wrapper, 'folder-10').element],
      ]);
    });

    it('shows Portuguese image and video labels', () => {
      const harness = createState({
        entries: [fileEntry(31, 'foto.png'), fileEntry(32, 'video.mp4')],
      });
      const wrapper = mountList(harness);

      expect(row(wrapper, 'file-31').get('.col-type').text()).toBe('Imagem');
      expect(row(wrapper, 'file-32').get('.col-type').text()).toBe('Vídeo');
    });

    it('runs every file action from the context menu and emits its payload', async () => {
      const entries = defaultEntries();
      entries[1] = fileEntry(20, 'foto.png');
      const harness = createState({ entries });
      const wrapper = mountList(harness);
      const file = harness.entries.value[1]!;

      await openRowMenu(wrapper, 'file-20');
      const labels = wrapper.findAll('.action-menu .menu-item').map((item) => item.text());
      expect(labels).toEqual([
        expect.stringContaining('Visualizar'),
        expect.stringContaining('Baixar'),
        expect.stringContaining('Mover entre discos...'),
        expect.stringContaining('Mover para pasta...'),
        expect.stringContaining('Compartilhar'),
        expect.stringContaining('Renomear'),
        expect.stringContaining('Mover para a lixeira'),
      ]);

      await clickMenu(wrapper, 'Visualizar');
      expect(wrapper.emitted('preview')).toEqual([[file, row(wrapper, 'file-20').element]]);
      await openRowMenu(wrapper, 'file-20');
      await clickMenu(wrapper, 'Baixar');
      expect(wrapper.emitted('download')).toEqual([[file]]);
      await openRowMenu(wrapper, 'file-20');
      await clickMenu(wrapper, 'Compartilhar');
      expect(wrapper.emitted('share')).toEqual([[file]]);
      await openRowMenu(wrapper, 'file-20');
      await clickMenu(wrapper, 'Renomear');
      expect(wrapper.emitted('rename')).toEqual([[file]]);
      await openRowMenu(wrapper, 'file-20');
      await clickMenu(wrapper, 'Mover entre discos');
      expect(wrapper.emitted('storage-move')).toEqual([[file, row(wrapper, 'file-20').element]]);
      await openRowMenu(wrapper, 'file-20');
      await clickMenu(wrapper, 'Mover para pasta');
      expect(wrapper.emitted('move')).toEqual([[file, row(wrapper, 'file-20').element]]);
      await openRowMenu(wrapper, 'file-20');
      await clickMenu(wrapper, 'Mover para a lixeira');
      expect(wrapper.emitted('trash')).toEqual([[file]]);
    });

    it('clamps the context menu inside the viewport', async () => {
      const harness = createState();
      const wrapper = mountList(harness);

      const rect = vi
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockReturnValue(new DOMRect(0, 0, 220, 260));
      try {
        await openRowMenu(wrapper, 'file-20', { clientX: 5000, clientY: 5000 });
        await nextTick();
      } finally {
        rect.mockRestore();
      }
      const menu = wrapper.find('.action-menu');
      const left = Number.parseFloat((menu.element as HTMLElement).style.left);
      const top = Number.parseFloat((menu.element as HTMLElement).style.top);

      expect(left).toBeLessThanOrEqual(window.innerWidth - 200);
      expect(top).toBeLessThanOrEqual(window.innerHeight - 220);
    });

    it('emits properties only for folders in writable Drive mode', async () => {
      const harness = createState();
      const wrapper = mountList(harness);
      const folder = harness.entries.value[0]!;

      await openRowMenu(wrapper, 'folder-10');
      expect(wrapper.find('.action-menu').text()).toContain('Propriedades');
      await clickMenu(wrapper, 'Propriedades');

      expect(wrapper.emitted('properties')).toEqual([[folder, row(wrapper, 'folder-10').element]]);
      expect(harness.detailsPaneOpen.value).toBe(false);
    });

    it('offers folder-specific actions and toggles pinning', async () => {
      const harness = createState();
      harness.pinnedFolderIds.value = [10];
      const wrapper = mountList(harness);

      await openRowMenu(wrapper, 'folder-10');
      const labels = wrapper.findAll('.action-menu .menu-item').map((item) => item.text());
      expect(labels.some((label) => label.includes('Visualizar'))).toBe(false);
      expect(labels.some((label) => label.includes('Baixar pasta'))).toBe(true);
      expect(labels.some((label) => label.includes('Compartilhar'))).toBe(false);
      expect(labels.some((label) => label.includes('Desafixar do acesso rápido'))).toBe(true);

      await clickMenu(wrapper, 'Desafixar do acesso rápido');
      expect(harness.state.togglePinnedFolder).toHaveBeenCalledWith(10);
    });

    it('shows folder sharing only in public mode', async () => {
      const harness = createState();
      const wrapper = mountList(harness, { publicMode: true });
      const folder = harness.entries.value[0]!;

      await openRowMenu(wrapper, 'folder-10');
      expect(wrapper.find('.action-menu').text()).toContain('Compartilhar pasta');
      await clickMenu(wrapper, 'Compartilhar pasta');
      expect(wrapper.emitted('share')).toEqual([[folder]]);

      await openRowMenu(wrapper, 'folder-10');
      expect(wrapper.find('.action-menu').text()).toContain('Excluir');
    });

    it('enables sharing for Google Drive files', async () => {
      const googleFile = fileEntry(50, 'remoto.mp4', 4096, null, {
        storageProvider: 'google_drive',
      });
      const harness = createState({ entries: [googleFile] });
      const wrapper = mountList(harness);

      await openRowMenu(wrapper, 'file-50');
      const shareBtn = menuItem(wrapper, 'Compartilhar');
      expect(shareBtn.attributes('disabled')).toBeUndefined();
      await clickMenu(wrapper, 'Compartilhar');
      expect(wrapper.emitted('share')).toEqual([[googleFile]]);
    });

    it('offers restore and permanent deletion in the trash menu', async () => {
      const trashFile = fileEntry(90, 'antigo.txt');
      const harness = createState({ viewMode: 'trash', trashEntries: [trashFile] });
      const wrapper = mountList(harness);

      await openRowMenu(wrapper, 'file-90');
      expect(wrapper.find('.action-menu').text()).toContain('Restaurar');
      expect(wrapper.find('.action-menu').text()).toContain('Excluir permanentemente');
      expect(wrapper.find('.action-menu').text()).not.toContain('Renomear');

      await clickMenu(wrapper, 'Restaurar');
      expect(wrapper.emitted('restore')).toEqual([[trashFile]]);

      await openRowMenu(wrapper, 'file-90');
      await clickMenu(wrapper, 'Excluir permanentemente');
      expect(wrapper.emitted('permanent-delete')).toEqual([[trashFile]]);
    });

    it('opens the container menu and emits folder/upload intents', async () => {
      const harness = createState();
      const wrapper = mountList(harness);

      await wrapper.find('.file-list-container').trigger('contextmenu', {
        clientX: 20,
        clientY: 20,
      });
      expect(wrapper.find('.action-menu').text()).toContain('Nova pasta');
      await clickMenu(wrapper, 'Nova pasta');
      expect(wrapper.emitted('create-folder')).toHaveLength(1);

      await wrapper.find('.file-list-container').trigger('contextmenu', {
        clientX: 20,
        clientY: 20,
      });
      await clickMenu(wrapper, 'Upload arquivo');
      expect(wrapper.emitted('upload-files')).toHaveLength(1);

      await wrapper.find('.file-list-container').trigger('contextmenu', {
        clientX: 20,
        clientY: 20,
      });
      await clickMenu(wrapper, 'Importar pasta');
      expect(wrapper.emitted('upload-folder')).toHaveLength(1);
    });

    it('does not open the container menu in trash mode and offers only Atualizar in computer mode', async () => {
      const trash = createState({ viewMode: 'trash', trashEntries: [fileEntry(90, 'x')] });
      const trashWrapper = mountList(trash);
      await trashWrapper.find('.file-list-container').trigger('contextmenu');
      expect(trashWrapper.find('.action-menu').exists()).toBe(false);

      const computer = mountList(createState(), { computerMode: true });
      await computer.find('.file-list-container').trigger('contextmenu');
      expect(computer.find('.action-menu').text()).toContain('Atualizar');
      expect(computer.find('.action-menu').text()).not.toContain('Nova pasta');
      await clickMenu(computer, 'Atualizar');
      expect(computer.emitted('refresh')).toHaveLength(1);
    });

    it('offers only the unlock action when locked', async () => {
      const harness = createState();
      const wrapper = mountList(harness, { locked: true });

      await wrapper.find('.file-list-container').trigger('contextmenu', {
        clientX: 20,
        clientY: 20,
      });
      expect(wrapper.find('.action-menu').text()).toContain('Desbloquear Cofre');
      expect(wrapper.find('.action-menu').text()).not.toContain('Nova pasta');
      await clickMenu(wrapper, 'Desbloquear Cofre');
      expect(wrapper.emitted('unlock')).toHaveLength(1);

      await openRowMenu(wrapper, 'file-20');
      expect(wrapper.find('.action-menu').text()).toContain('Desbloquear Cofre');
      expect(wrapper.find('.action-menu').text()).not.toContain('Renomear');
    });

    it('keeps a locked virtual window non-selectable with click and select all', async () => {
      const harness = createState();
      const wrapper = mountList(harness, { locked: true });
      await row(wrapper, 'file-20').trigger('click');
      pressKey('a', { ctrlKey: true });
      await nextTick();
      expect(harness.selectedKeys.value.size).toBe(0);
    });

    it('resets the selection anchor when a lock interrupts the gesture', async () => {
      const harness = createState();
      const wrapper = mountList(harness);
      await row(wrapper, 'folder-10').trigger('click');
      await wrapper.setProps({ locked: true });
      harness.selectedKeys.value = new Set();
      await wrapper.setProps({ locked: false });
      await row(wrapper, 'file-20').trigger('click', { shiftKey: true });
      expect(harness.selectedKeys.value).toEqual(new Set(['file-20']));
    });

    it('does not select entries when dragging while locked', async () => {
      const harness = createState({ selectedKeys: ['file-20'] });
      const wrapper = mountList(harness, { locked: true });
      const container = wrapper.find('.file-list-container');

      await container.trigger('mousedown', { button: 0, clientX: 10, clientY: 10 });
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 40, clientY: 40 }));
      window.dispatchEvent(new MouseEvent('mouseup'));
      await nextTick();

      expect(harness.selectedKeys.value).toEqual(new Set(['file-20']));
    });

    it('ignores container context menus over the header', async () => {
      const wrapper = mountList(createState());

      await wrapper.find('.file-list-header').trigger('contextmenu', {
        clientX: 10,
        clientY: 10,
      });

      expect(wrapper.find('.action-menu').exists()).toBe(false);
    });
  });

  describe('details pane', () => {
    it('counts actual children and excludes the parent navigation row', () => {
      const parent = folderEntry(-9999, '..');
      const child = fileEntry(20, 'arquivo.txt');
      const state = createState({ entries: [parent, child], detailsPaneOpen: true });
      const wrapper = mountList(state);
      expect(wrapper.get('.details-name').text()).toMatch(/\(1\s+item\)/);
    });
    it('reports an active private-drive link without a Pubshare identifier', async () => {
      const shared = { ...fileEntry(20, 'arquivo.txt'), hasActivePublicShare: true };
      const harness = createState({
        entries: [shared],
        selectedKeys: ['file-20'],
        detailsPaneOpen: true,
      });
      const wrapper = mountList(harness);
      const sharing = () =>
        wrapper
          .findAll('.details-list > div')
          .find((row) => row.get('dt').text() === 'Compartilhamento')!
          .get('dd')
          .text();
      expect(sharing()).toBe('Ativo');

      harness.entries.value = [{ ...shared, hasActivePublicShare: false }];
      await nextTick();
      expect(sharing()).toBe('Não compartilhado');
    });
    it('shows details, actions and closes for a selected file', async () => {
      const harness = createState({
        selectedKeys: ['file-20'],
        detailsPaneOpen: true,
      });
      const wrapper = mountList(harness);
      const file = harness.entries.value[1]!;
      const pane = wrapper.find('.details-pane');

      expect(pane.exists()).toBe(true);
      expect(pane.text()).toContain('Detalhes');
      expect(pane.text()).toContain('planilha.xlsx');
      expect(pane.text()).toContain('application/vnd.ms-excel');
      expect(pane.text()).toContain('15 KB');
      expect(pane.text()).toContain('eu');
      expect(pane.text()).toContain('Nanika (local)');
      expect(pane.text()).toContain('Meu Drive');
      expect(pane.text()).toContain('Não compartilhado');

      const action = (label: string) =>
        wrapper.findAll('.details-action').find((button) => button.text().includes(label))!;
      expect(action('Visualizar')).toBeUndefined();
      await action('Baixar').trigger('click');
      expect(wrapper.emitted('download')).toEqual([[file]]);
      await action('Compartilhar').trigger('click');
      expect(wrapper.emitted('share')).toEqual([[file]]);
      await action('Renomear').trigger('click');
      expect(wrapper.emitted('rename')).toEqual([[file]]);

      await wrapper.find('.details-close').trigger('click');
      await nextTick();
      expect(harness.detailsPaneOpen.value).toBe(false);
      expect(wrapper.find('.details-pane').exists()).toBe(false);
    });

    it('opens a folder from the details pane and offers a ZIP download', async () => {
      const harness = createState({
        selectedKeys: ['folder-10'],
        detailsPaneOpen: true,
      });
      const wrapper = mountList(harness);

      expect(wrapper.find('.details-actions').text()).toContain('Abrir');
      expect(wrapper.find('.details-actions').text()).toContain('Baixar pasta');
      expect(wrapper.find('.details-actions').text()).not.toContain('Compartilhar');

      await wrapper
        .findAll('.details-action')
        .find((button) => button.text().includes('Baixar pasta'))!
        .trigger('click');
      expect(wrapper.emitted('download')).toEqual([[harness.entries.value[0]!]]);
      await wrapper.find('.details-action.primary').trigger('click');
      expect(harness.state.navigateTo).toHaveBeenCalledWith(10);
    });

    it('shows bulk move and rename actions for multiple selected items', async () => {
      const harness = createState({
        selectedKeys: ['folder-10', 'file-20'],
        detailsPaneOpen: true,
      });
      const wrapper = mountList(harness);

      expect(wrapper.find('.details-name').text()).toBe('2 itens selecionados');
      expect(wrapper.find('.details-warning').text()).toContain('Selecione um único arquivo');

      const buttons = wrapper.findAll('.details-bulk-actions .details-action');
      const byLabel = (label: string) =>
        buttons.find((button) => button.text().replace(/^[a-z_]+\s+/, '') === label)!;
      const expected = [harness.entries.value[0]!, harness.entries.value[1]!];
      await byLabel('Mover').trigger('click');
      expect(wrapper.emitted('bulk-move')).toEqual([[expected, byLabel('Mover').element]]);
      await byLabel('Renomear').trigger('click');
      expect(wrapper.emitted('bulk-rename')).toEqual([[expected, byLabel('Renomear').element]]);
    });

    it('shows the folder summary when nothing is selected', () => {
      const harness = createState({ detailsPaneOpen: true });
      const wrapper = mountList(harness);

      expect(wrapper.find('.details-name').text()).toBe('Meu Drive (3 itens)');
      expect(wrapper.find('.details-warning').exists()).toBe(true);
      expect(wrapper.find('.details-actions').exists()).toBe(false);
    });

    it('obfuscates details and hides actions while locked', async () => {
      const harness = createState({
        entries: [
          fileEntry(20, 'segredo.txt', 2048, null, {
            encryptedName: 'encrypted-secret-name',
            mimeType: 'text/plain',
          }),
        ],
        selectedKeys: ['file-20'],
        detailsPaneOpen: true,
      });
      const wrapper = mountList(harness, { locked: true });
      const pane = wrapper.find('.details-pane');

      expect(pane.text()).not.toContain('segredo.txt');
      expect(pane.text()).toContain('encrypted-secret-name');
      expect(pane.text()).not.toContain('2 KB');
      expect(pane.find('.details-actions').exists()).toBe(false);
    });
  });

  describe('drag and drop', () => {
    it('moves a dragged file into a folder and clears the drag state', async () => {
      const harness = createState();
      const wrapper = mountList(harness);
      const file = harness.entries.value[1]!;
      const dataTransfer = {
        effectAllowed: '',
        dropEffect: '',
        setData: vi.fn(),
      };

      await row(wrapper, 'file-20').trigger('dragstart', { dataTransfer });
      expect(draggedDriveEntries.value).toEqual([file]);
      expect(dataTransfer.effectAllowed).toBe('move');
      expect(dataTransfer.setData).toHaveBeenCalledWith('text/plain', 'file:20');
      expect(row(wrapper, 'file-20').classes()).toContain('dragging');

      await row(wrapper, 'folder-10').trigger('dragover', { dataTransfer });
      expect(row(wrapper, 'folder-10').classes()).toContain('drag-over');
      expect(dataTransfer.dropEffect).toBe('move');

      await row(wrapper, 'folder-10').trigger('drop', { dataTransfer });
      await flushPromises();

      expect(harness.state.moveEntries).toHaveBeenCalledWith([file], 10);
      expect(draggedDriveEntries.value).toEqual([]);
      expect(row(wrapper, 'folder-10').classes()).not.toContain('drag-over');
    });

    it('moves dragged entries to the current folder when dropped on the root container', async () => {
      const harness = createState();
      const wrapper = mountList(harness);
      const file = harness.entries.value[1]!;

      await row(wrapper, 'file-20').trigger('dragstart');
      await wrapper.find('.file-list-container').trigger('dragover');
      expect(wrapper.find('.file-list-container').classes()).toContain('drag-over-root');

      await wrapper.find('.file-list-container').trigger('drop');
      await flushPromises();

      expect(harness.state.moveEntries).toHaveBeenCalledWith([file], null);
      expect(wrapper.find('.file-list-container').classes()).not.toContain('drag-over-root');
      expect(harness.selectedKeys.value.size).toBe(0);
    });

    it('keeps a drag conflict in the app and lets the user dismiss it', async () => {
      const harness = createState();
      vi.mocked(harness.state.moveEntries).mockRejectedValueOnce(new Error('Já existe no destino'));
      const wrapper = mountList(harness);
      await row(wrapper, 'file-20').trigger('dragstart');
      await row(wrapper, 'folder-10').trigger('drop');
      await flushPromises();

      const message = wrapper.get('.drive-operation-message');
      expect(message.text()).toContain('Já existe no destino');
      expect(message.attributes('role')).toBe('alert');
      await message.get('button').trigger('click');
      expect(wrapper.find('.drive-operation-message').exists()).toBe(false);
    });

    it('clears the shared drag state on dragend', async () => {
      const harness = createState();
      const wrapper = mountList(harness);

      await row(wrapper, 'file-20').trigger('dragstart');
      await wrapper.find('.file-list-container').trigger('dragover');
      expect(draggedDriveEntries.value).toHaveLength(1);

      await row(wrapper, 'file-20').trigger('dragend');

      expect(draggedDriveEntries.value).toEqual([]);
    });

    it('rejects dropping a folder into itself or one of its descendants', async () => {
      const rootHarness = createState();
      const rootWrapper = mountList(rootHarness);
      const draggedFolder = folderEntry(10, 'Documentos');

      setDraggedDriveEntries([draggedFolder]);
      await nextTick();
      await row(rootWrapper, 'folder-10').trigger('dragover');
      expect(row(rootWrapper, 'folder-10').classes()).not.toContain('drag-over');
      await row(rootWrapper, 'folder-10').trigger('drop');
      await flushPromises();
      expect(rootHarness.state.moveEntries).not.toHaveBeenCalled();

      const descendant = folderEntry(11, 'Filhos', 10);
      const descendantHarness = createState({
        entries: [folderEntry(10, 'Documentos'), descendant, fileEntry(30, 'dentro.txt', 10)],
        currentFolderId: 10,
      });
      const descendantWrapper = mountList(descendantHarness);
      setDraggedDriveEntries([draggedFolder]);
      await nextTick();
      await row(descendantWrapper, 'folder-11').trigger('dragover');
      expect(row(descendantWrapper, 'folder-11').classes()).not.toContain('drag-over');
      await row(descendantWrapper, 'folder-11').trigger('drop');
      await flushPromises();
      expect(descendantHarness.state.moveEntries).not.toHaveBeenCalled();
    });

    it('does not start dragging in computer, trash or locked modes', async () => {
      const computerWrapper = mountList(createState(), { computerMode: true });
      expect(row(computerWrapper, 'file-20').attributes('draggable')).toBe('false');
      await row(computerWrapper, 'file-20').trigger('dragstart');
      expect(draggedDriveEntries.value).toEqual([]);

      const trashFile = fileEntry(90, 'antigo.txt');
      const trashWrapper = mountList(createState({ viewMode: 'trash', trashEntries: [trashFile] }));
      expect(row(trashWrapper, 'file-90').attributes('draggable')).toBe('false');

      const lockedWrapper = mountList(createState(), { locked: true });
      expect(row(lockedWrapper, 'file-20').attributes('draggable')).toBe('false');
    });

    it('reports move failures and keeps the selection', async () => {
      const harness = createState({ selectedKeys: ['file-20'] });
      vi.mocked(harness.state.moveEntries).mockRejectedValueOnce(new Error('Falha ao mover'));
      const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
      const wrapper = mountList(harness);

      await row(wrapper, 'file-20').trigger('dragstart');
      await row(wrapper, 'folder-10').trigger('drop');
      await flushPromises();

      expect(wrapper.get('.drive-operation-message').text()).toContain('Falha ao mover');
      expect(alertSpy).not.toHaveBeenCalled();
      expect(harness.selectedKeys.value).toEqual(new Set(['file-20']));
      alertSpy.mockRestore();
    });
  });

  describe('view and sorting controls', () => {
    it('toggles between list and grid modes', async () => {
      const harness = createState();
      const wrapper = mountList(harness);
      const [listButton, gridButton] = wrapper.findAll('.file-list-view-toggle button');

      await gridButton!.trigger('click');
      expect(harness.state.setDisplayMode).toHaveBeenCalledWith('grid');
      await nextTick();
      expect(wrapper.find('.grid-layout').exists()).toBe(true);
      expect(gridButton!.classes()).toContain('active');

      await listButton!.trigger('click');
      expect(harness.state.setDisplayMode).toHaveBeenCalledWith('list');
      await nextTick();
      expect(wrapper.find('.file-list-header').exists()).toBe(true);
      expect(listButton!.classes()).toContain('active');
    });

    it('requests sorting from the list headers and grid sort menu', async () => {
      const harness = createState();
      const wrapper = mountList(harness);

      await wrapper.find('.col-name .sortable-header').trigger('click');
      expect(harness.state.setSort).toHaveBeenCalledWith('name');
      await wrapper.find('.col-size .sortable-header').trigger('click');
      expect(harness.state.setSort).toHaveBeenCalledWith('size');

      const gridHarness = createState({ displayMode: 'grid' });
      const gridWrapper = mountList(gridHarness);
      await gridWrapper.find('.sort-dropdown-btn').trigger('click');
      expect(gridWrapper.find('.sort-menu').exists()).toBe(true);
      const sizeOption = gridWrapper
        .findAll('.sort-menu-item')
        .find((item) => item.text().includes('Tamanho'));
      expect(sizeOption).toBeDefined();
      await sizeOption!.trigger('click');
      expect(gridHarness.state.setSort).toHaveBeenCalledWith('size');
      expect(gridWrapper.find('.sort-menu').exists()).toBe(false);

      await gridWrapper.find('.sort-direction-btn').trigger('click');
      expect(gridHarness.state.setSort).toHaveBeenLastCalledWith('name');
    });

    it('closes the grid sort menu on Escape or outside pointerdown and limits trash sort options', async () => {
      const harness = createState({ displayMode: 'grid' });
      const wrapper = mountList(harness);

      await wrapper.find('.sort-dropdown-btn').trigger('click');
      expect(wrapper.find('.sort-menu').exists()).toBe(true);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await nextTick();
      expect(wrapper.find('.sort-menu').exists()).toBe(false);

      await wrapper.find('.sort-dropdown-btn').trigger('click');
      expect(wrapper.find('.sort-menu').exists()).toBe(true);
      document.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      await nextTick();
      expect(wrapper.find('.sort-menu').exists()).toBe(false);

      const trashHarness = createState({ displayMode: 'grid', viewMode: 'trash' });
      const trashWrapper = mountList(trashHarness);
      await trashWrapper.find('.sort-dropdown-btn').trigger('click');
      expect(trashWrapper.findAll('.sort-menu-item').map((item) => item.text())).toEqual([
        expect.stringContaining('Nome'),
        expect.stringContaining('Tamanho'),
      ]);
    });

    it('omits the direction when the same header is clicked twice so the store can toggle it', async () => {
      const harness = createState();
      const wrapper = mountList(harness);

      await wrapper.find('.col-name .sortable-header').trigger('click');
      await wrapper.find('.col-name .sortable-header').trigger('click');

      expect(vi.mocked(harness.state.setSort).mock.calls).toEqual([['name'], ['name']]);
    });

    it('labels the sort column and direction in the grid header', () => {
      const harness = createState({
        displayMode: 'grid',
        sortColumn: 'size',
        sortDirection: 'desc',
      });
      const wrapper = mountList(harness);

      expect(wrapper.find('.sort-dropdown-btn').text()).toContain('Tamanho');
      expect(wrapper.find('.sort-direction-btn').text()).toContain('arrow_downward');
    });
  });

  describe('column and details resizing', () => {
    it('resizes columns with pointer events and persists the result', async () => {
      const harness = createState();
      const wrapper = mountList(harness);
      const resizer = wrapper.find('.col-name .col-resizer');

      await resizer.trigger('pointerdown', { clientX: 100, pointerId: 1 });
      expect(document.body.classList.contains('col-resizing')).toBe(true);
      await resizer.trigger('pointermove', { clientX: 160, pointerId: 1 });

      expect(wrapper.attributes('style')).toContain('--explorer-columns');
      expect(wrapper.attributes('style')).toContain('120px');

      await resizer.trigger('pointerup', { clientX: 160, pointerId: 1 });
      expect(document.body.classList.contains('col-resizing')).toBe(false);
      expect(JSON.parse(localStorage.getItem(COLUMN_WIDTHS_KEY) ?? '{}')).toMatchObject({
        name: 120,
      });
    });

    it('restores a resized column on double click', async () => {
      const harness = createState();
      const wrapper = mountList(harness);
      const resizer = wrapper.find('.col-name .col-resizer');

      await resizer.trigger('pointerdown', { clientX: 100, pointerId: 1 });
      await resizer.trigger('pointermove', { clientX: 160, pointerId: 1 });
      await resizer.trigger('pointerup', { pointerId: 1 });
      await resizer.trigger('dblclick');

      expect(wrapper.attributes('style')).toContain('minmax(160px, 1fr)');
      expect(JSON.parse(localStorage.getItem(COLUMN_WIDTHS_KEY) ?? '{}').name).toBeUndefined();
    });

    it('resizes and restores the details pane width', async () => {
      const harness = createState({
        selectedKeys: ['file-20'],
        detailsPaneOpen: true,
      });
      const wrapper = mountList(harness);
      const handle = wrapper.find('.details-resizer');

      await handle.trigger('pointerdown', { clientX: 500, pointerId: 2 });
      expect(document.body.classList.contains('col-resizing')).toBe(true);
      await handle.trigger('pointermove', { clientX: 600, pointerId: 2 });

      expect(wrapper.attributes('style')).toContain('--details-pane-width: 240px');

      await handle.trigger('pointerup', { pointerId: 2 });
      expect(document.body.classList.contains('col-resizing')).toBe(false);
      expect(localStorage.getItem(DETAILS_WIDTH_KEY)).toBe('240');

      await handle.trigger('dblclick');
      expect(wrapper.attributes('style')).toContain('--details-pane-width: 300px');
      expect(localStorage.getItem(DETAILS_WIDTH_KEY)).toBe('300');
    });
  });

  describe('trash view', () => {
    it('renders the compact trash list and exposes restore/permanent delete', async () => {
      const trashFile = fileEntry(90, 'antigo.txt', 10);
      const trashFolder = folderEntry(91, 'Pasta antiga');
      const harness = createState({
        viewMode: 'trash',
        trashEntries: [trashFile, trashFolder],
      });
      const wrapper = mountList(harness);

      expect(wrapper.find('.file-list-header').classes()).toContain('compact-columns');
      expect(wrapper.findAll('.file-list-header .col-label').map((label) => label.text())).toEqual([
        'Nome',
        'Tamanho armazenado',
      ]);
      expect(wrapper.find('.col-type').exists()).toBe(false);
      expect(wrapper.find('.file-row').classes()).toContain('compact-columns');
      expect(wrapper.text()).toContain('antigo.txt');

      await openRowMenu(wrapper, 'file-90');
      await clickMenu(wrapper, 'Restaurar');
      expect(wrapper.emitted('restore')).toEqual([[trashFile]]);
    });
  });

  describe('mobile touch interactions', () => {
    const originalMatchMedia = window.matchMedia;

    beforeEach(() => {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('max-width: 768px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    });

    afterEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    it('opens folders and previews files on single tap in mobile layout, and opens the context menu on long press', async () => {
      vi.useFakeTimers();
      try {
        const entries = defaultEntries();
        entries[1] = fileEntry(20, 'foto.png');
        const harness = createState({ entries });
        const wrapper = mountList(harness);
        const file = harness.entries.value[1]!;

        expect(row(wrapper, 'file-20').attributes('draggable')).toBe('false');

        await row(wrapper, 'folder-10').trigger('click');
        expect(harness.state.navigateTo).toHaveBeenCalledWith(10);

        await row(wrapper, 'file-20').trigger('click');
        expect(wrapper.emitted('preview')).toEqual([[file, row(wrapper, 'file-20').element]]);

        const folderRowEl = row(wrapper, 'folder-10');
        await folderRowEl.trigger('pointerdown', { button: 0, clientX: 80, clientY: 120 });
        vi.advanceTimersByTime(500);
        await nextTick();

        const labels = wrapper.findAll('.action-menu .menu-item').map((item) => item.text());
        expect(labels.some((label) => label.includes('Abrir'))).toBe(true);
        expect(labels.some((label) => label.includes('Propriedades'))).toBe(true);

        // Releasing the finger (click) right after long press does not auto-open the folder
        vi.mocked(harness.state.navigateTo).mockClear();
        await folderRowEl.trigger('click');
        expect(harness.state.navigateTo).not.toHaveBeenCalled();

        await clickMenu(wrapper, 'Propriedades');
        expect(wrapper.emitted('properties')?.[0]?.[0]).toEqual(harness.entries.value[0]);
        expect(harness.detailsPaneOpen.value).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });
  describe('large folders', () => {
    it('keeps the window bounded and selects across unmounted rows', async () => {
      const entries = Array.from({ length: 10000 }, (_, index) =>
        fileEntry(index + 1, 'item-' + index + '.txt', 10),
      );
      const harness = createState({ entries, displayMode: 'list' });
      const wrapper = mountList(harness);
      const body = wrapper.get('.file-list-body');
      expect(wrapper.findAll('.file-row').length).toBeLessThan(100);
      expect(wrapper.get('[role=table]').attributes('aria-rowcount')).toBe('10001');
      await row(wrapper, 'file-1').trigger('click');
      body.element.scrollTop = 10000 * 36 - 720;
      await body.trigger('scroll');
      expect(wrapper.find('[data-item-key="file-1"]').exists()).toBe(false);
      expect(wrapper.findAll('.file-row').length).toBeLessThan(100);
      expect(row(wrapper, 'file-10000').attributes('aria-rowindex')).toBe('10001');
      await row(wrapper, 'file-10000').trigger('click', { shiftKey: true });
      expect(harness.selectedKeys.value.size).toBe(10000);
      body.element.scrollTop = 0;
      await body.trigger('scroll');
      expect(row(wrapper, 'file-1').classes()).toContain('selected');
    });

    it('drops old thumbnail work on large jumps and resets on navigation', async () => {
      const files = Array.from({ length: 10000 }, (_, index) =>
        fileEntry(index + 1, 'picture.jpg', 10),
      );
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const thumbnail = vi.mocked(thumbnailLoader.loadThumbnail);
      thumbnail.mockClear();
      thumbnail.mockImplementation(() => pending);
      const harness = createState({
        entries: [...files, folderEntry(10001, 'empty')],
        displayMode: 'grid',
      });
      const wrapper = mountList(harness);
      const grid = wrapper.get('.grid-layout');
      expect(thumbnail).toHaveBeenCalledTimes(4);
      const initial = thumbnail.mock.calls.map(([, , signal]) => signal);
      grid.element.scrollTop = Math.ceil(files.length / 6) * 138 - 720;
      await grid.trigger('scroll');
      expect(initial.every((signal) => signal?.aborted)).toBe(true);
      release();
      await flushPromises();
      expect(thumbnail.mock.calls.length).toBeLessThan(100);
      expect(thumbnail.mock.calls.some(([entry]) => entry.id === 10000)).toBe(true);
      expect(thumbnail.mock.calls.some(([entry]) => entry.id === 6)).toBe(false);
      harness.currentFolderId.value = 10001;
      await nextTick();
      expect(grid.element.scrollTop).toBe(0);
    });
  });
});
