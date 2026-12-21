import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { computed, ref, type Ref } from 'vue';
import ComputerView from './ComputerView.vue';
import StorageDriveCard from '@/entities/storage/ui/StorageDriveCard.vue';
import DriveFileList from '@/widgets/drive-explorer/ui/DriveFileList.vue';
import { createComputerDriveState } from '@/entities/storage/model/computer-drive-state';
import type { ComputerState } from '@/entities/storage/model/computer-state';
import type { DriveEntry, StorageTarget } from '@/entities/drive-entry/model/drive-state';
import { createDriveStateMock } from '@/test-utils/drive-state';

const local: StorageTarget = {
  key: 'local',
  provider: 'local',
  label: 'Local',
  externalStorageId: null,
  usedBytes: 10,
  maxBytes: 100,
  availableBytes: 90,
  nanikaUsedBytes: 10,
  status: 'ready',
};

const google: StorageTarget = {
  key: 'google:7',
  provider: 'google_drive',
  label: 'user@example.com',
  externalStorageId: 7,
  usedBytes: null,
  maxBytes: null,
  availableBytes: null,
  nanikaUsedBytes: 0,
  status: 'unavailable',
};

const folder: DriveEntry = {
  id: 31,
  kind: 'folder',
  encryptedName: 'enc-folder',
  decryptedName: 'Vídeos',
  parentId: null,
  sizeBytes: 0,
  storageProvider: 'local',
  externalStorageId: null,
};

const file: DriveEntry = {
  id: 41,
  kind: 'file',
  encryptedName: 'enc-file',
  decryptedName: 'arquivo.txt',
  parentId: null,
  sizeBytes: 1024,
  mimeType: 'text/plain',
  storageProvider: 'local',
  externalStorageId: null,
};

interface MockComputer {
  state: ComputerState;
  targets: Ref<StorageTarget[]>;
  selectedTarget: Ref<StorageTarget | null>;
  files: Ref<DriveEntry[]>;
  folderPreviewFiles: Ref<DriveEntry[]>;
  loading: Ref<boolean>;
  error: Ref<string | null>;
  hasMore: Ref<boolean>;
  currentPath: Ref<Array<{ id: number | string | null; name: string }>>;
  loadTargets: ReturnType<typeof vi.fn>;
  openTarget: ReturnType<typeof vi.fn>;
  openFolder: ReturnType<typeof vi.fn>;
  refresh: ReturnType<typeof vi.fn>;
  loadMore: ReturnType<typeof vi.fn>;
}

function createMockComputer(): MockComputer {
  const targets = ref<StorageTarget[]>([local, google]);
  const selectedTarget = ref<StorageTarget | null>(null);
  const files = ref<DriveEntry[]>([]);
  const folderPreviewFiles = ref<DriveEntry[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const hasMore = ref(false);
  const currentPath = ref<Array<{ id: number | string | null; name: string }>>([
    { id: null, name: 'Nanika' },
    { id: 'computer', name: 'Este Computador' },
  ]);
  const loadTargets = vi.fn().mockResolvedValue(undefined);
  const openTarget = vi.fn().mockResolvedValue(undefined);
  const openFolder = vi.fn().mockResolvedValue(undefined);
  const refresh = vi.fn().mockResolvedValue(undefined);
  const loadMore = vi.fn().mockResolvedValue(undefined);

  const state: ComputerState = {
    targets,
    selectedTarget,
    currentFolderId: ref<number | null>(null),
    files,
    folderPreviewFiles,
    loading,
    error,
    hasMore,
    canGoBack: computed(() => false),
    canGoForward: computed(() => false),
    canGoUp: computed(() => selectedTarget.value !== null),
    currentPath: computed(() => currentPath.value),
    loadTargets,
    openTarget,
    openFolder,
    showRoot: vi.fn().mockResolvedValue(undefined),
    openHome: vi.fn().mockResolvedValue(undefined),
    openRoute: vi.fn().mockResolvedValue(undefined),
    goBack: vi.fn().mockResolvedValue(undefined),
    goForward: vi.fn().mockResolvedValue(undefined),
    goUp: vi.fn().mockResolvedValue(undefined),
    loadMore,
    navigateAddress: vi.fn().mockResolvedValue(undefined),
    navigateBreadcrumb: vi.fn().mockResolvedValue(undefined),
    refresh,
  };

  return {
    state,
    targets,
    selectedTarget,
    files,
    folderPreviewFiles,
    loading,
    error,
    hasMore,
    currentPath,
    loadTargets,
    openTarget,
    openFolder,
    refresh,
    loadMore,
  };
}

function mountComputer(computer: MockComputer, mode: 'list' | 'grid' = 'list') {
  const displayMode = ref<'list' | 'grid'>(mode);
  const detailsPaneOpen = ref(false);
  const driveState = createComputerDriveState(
    computer.state,
    createDriveStateMock({ displayMode, detailsPaneOpen }).state,
  );
  const wrapper = mount(ComputerView, {
    props: { computer: computer.state, driveState },
  });
  return { wrapper, driveState, displayMode, detailsPaneOpen };
}

describe('ComputerView.vue', () => {
  let computer: MockComputer;

  beforeEach(() => {
    computer = createMockComputer();
  });

  it('renders the computer header and every device or drive card', () => {
    const { wrapper } = mountComputer(computer);

    expect(wrapper.find('h1').text()).toBe('Este Computador');
    expect(wrapper.text()).toContain('Dispositivos e unidades');
    const cards = wrapper.findAllComponents(StorageDriveCard);
    expect(cards).toHaveLength(2);
    expect(wrapper.text()).toContain('Local');
    expect(wrapper.text()).toContain('user@example.com');
    expect(wrapper.text()).toContain('Indisponível');
    expect(wrapper.find('.computer-view').classes()).not.toContain('has-target');
    expect(wrapper.findComponent(DriveFileList).exists()).toBe(false);
  });

  it('shows the loading state while targets are being fetched', () => {
    computer.loading.value = true;
    const { wrapper } = mountComputer(computer);

    expect(wrapper.find('.state').text()).toBe('Carregando...');
    expect(wrapper.findAllComponents(StorageDriveCard)).toHaveLength(0);
  });

  it('shows the target error and retries with a forced reload', async () => {
    computer.error.value = 'Falha ao carregar unidades';
    const { wrapper } = mountComputer(computer);

    const alert = wrapper.find('[role="alert"]');
    expect(alert.text()).toContain('Falha ao carregar unidades');
    await alert.find('button').trigger('click');

    expect(computer.loadTargets).toHaveBeenCalledWith({ force: true });
  });

  it('opens a ready drive from its card', async () => {
    const { wrapper } = mountComputer(computer);
    const cards = wrapper.findAllComponents(StorageDriveCard);

    await cards[0]!.find('button').trigger('click');

    expect(computer.openTarget).toHaveBeenCalledWith(local);
  });

  it('loads more entries when the computer state has another page', async () => {
    computer.selectedTarget.value = local;
    computer.files.value = [file];
    computer.hasMore.value = true;
    const { wrapper } = mountComputer(computer);

    const button = wrapper.find('.load-more button');
    expect(button.exists()).toBe(true);
    await button.trigger('click');
    expect(computer.loadMore).toHaveBeenCalledOnce();

    computer.hasMore.value = false;
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.load-more').exists()).toBe(false);
  });

  it('renders the computer file list for the selected target with folder and file rows', () => {
    computer.selectedTarget.value = local;
    computer.files.value = [folder, file];
    const { wrapper } = mountComputer(computer);

    expect(wrapper.find('.computer-view').classes()).toContain('has-target');
    expect(wrapper.find('h1').exists()).toBe(false);
    const list = wrapper.findComponent(DriveFileList);
    expect(list.exists()).toBe(true);
    expect(list.props('computerMode')).toBe(true);
    expect(wrapper.find('[data-item-key="folder-31"]').text()).toContain('Vídeos');
    expect(wrapper.find('[data-item-key="file-41"]').text()).toContain('arquivo.txt');
    expect(wrapper.find('[data-item-key="file-41"]').text()).toContain('1 KB');
  });

  it('opens folders and forwards file previews', async () => {
    computer.selectedTarget.value = local;
    const video = { ...file, decryptedName: 'clip.mp4', mimeType: 'video/mp4' };
    computer.files.value = [folder, video];
    const { wrapper } = mountComputer(computer);

    await wrapper.find('[data-item-key="folder-31"]').trigger('dblclick');
    expect(computer.openFolder).toHaveBeenCalledWith(folder);

    const card = wrapper.get('[data-item-key="file-41"]');
    await card.trigger('dblclick');
    expect(wrapper.emitted('preview')).toEqual([[video, card.element]]);
  });

  it('forwards download, share and storage-move from the context menu', async () => {
    computer.selectedTarget.value = local;
    computer.files.value = [file];
    const { wrapper } = mountComputer(computer);
    const row = () => wrapper.find('[data-item-key="file-41"]');
    const menuAction = (label: string) =>
      wrapper.findAll('.action-menu .menu-item').find((item) => item.text().includes(label));
    const openMenu = async () => {
      await row().trigger('contextmenu', { clientX: 10, clientY: 10 });
    };

    await openMenu();
    await menuAction('Baixar')!.trigger('click');
    expect(wrapper.emitted('download')).toEqual([[file]]);

    await openMenu();
    await menuAction('Compartilhar')!.trigger('click');
    expect(wrapper.emitted('share')).toEqual([[file]]);

    await openMenu();
    await menuAction('Mover entre discos')!.trigger('click');
    expect(wrapper.emitted('storage-move')).toEqual([
      [file, wrapper.get(`[data-item-key="file-${file.id}"]`).element],
    ]);
  });

  it('shows the file error with retry when the open target has no files', async () => {
    computer.selectedTarget.value = local;
    computer.error.value = 'Não foi possível abrir esta unidade.';
    const { wrapper } = mountComputer(computer);

    const alert = wrapper.find('[role="alert"]');
    expect(alert.text()).toContain('Não foi possível abrir esta unidade.');
    expect(wrapper.findComponent(DriveFileList).exists()).toBe(false);

    await alert.find('button').trigger('click');
    expect(computer.refresh).toHaveBeenCalledTimes(1);
  });

  it('keeps an already loaded file list visible when a refresh fails', () => {
    computer.selectedTarget.value = local;
    computer.files.value = [file];
    computer.error.value = 'Falha temporária';
    const { wrapper } = mountComputer(computer);

    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.findComponent(DriveFileList).exists()).toBe(true);
    expect(wrapper.find('[data-item-key="file-41"]').exists()).toBe(true);
  });

  it('shows the loading state instead of the file list while opening an empty target', () => {
    computer.selectedTarget.value = local;
    computer.loading.value = true;
    const { wrapper } = mountComputer(computer);

    expect(wrapper.find('.state').text()).toBe('Carregando...');
    expect(wrapper.findComponent(DriveFileList).exists()).toBe(false);
  });

  it('renders the folder empty state from the wrapped drive state', () => {
    computer.selectedTarget.value = local;
    const { wrapper } = mountComputer(computer, 'grid');

    expect(wrapper.find('.grid-empty-state').text()).toContain('Esta pasta está vazia.');
  });

  it('does not render address/breadcrumb chrome but exposes the load-more action', async () => {
    computer.selectedTarget.value = local;
    computer.files.value = [file];
    computer.hasMore.value = true;
    const { wrapper } = mountComputer(computer);

    // Navigation chrome lives in DriveShell; ComputerView owns only the content
    // area and delegates pagination to ComputerState.
    expect(wrapper.find('.address-bar').exists()).toBe(false);
    expect(wrapper.find('.breadcrumbs').exists()).toBe(false);
    expect(wrapper.find('.load-more').text()).toContain('Carregar mais');
    await wrapper.find('.load-more button').trigger('click');
    expect(computer.loadMore).toHaveBeenCalledOnce();
  });
});
