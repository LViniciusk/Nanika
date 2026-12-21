import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { computed, nextTick, ref, type ComputedRef, type Ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import PubsharePage from './PubsharePage.vue';
import { ApiError } from '@/shared/api/api-client';
import { authState } from '@/entities/session/model/auth-state';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';
import type { PubshareConfig } from '@/entities/pubshare/api/pubshare-api';

const mocks = vi.hoisted(() => ({
  state: null as any,
  generateThumbnail: vi.fn(),
  videoTranscoder: {
    isVideo: vi.fn(
      (file: File) =>
        file.type.startsWith('video/') || /\.(mp4|mkv|avi|mov|webm|mpg)$/i.test(file.name),
    ),
    isStreamingFormatSupported: vi.fn((file: File) => file.name.toLowerCase().endsWith('.mp4')),
    transcodeToProxy: vi.fn(),
  },
  api: {
    getConfig: vi.fn(),
    getTree: vi.fn(),
    getItem: vi.fn(),
    createFolder: vi.fn(),
    updateItem: vi.fn(),
    deleteItem: vi.fn(),
    initUpload: vi.fn(),
    uploadChunk: vi.fn(),
    uploadThumbnail: vi.fn(),
    completeUpload: vi.fn(),
    cancelUpload: vi.fn(),
    downloadRange: vi.fn(),
    contentUrl: vi.fn(),
    thumbnailUrl: vi.fn(),
    downloadUrl: vi.fn(),
    updateRetention: vi.fn(),
  },
}));

vi.mock('@/entities/pubshare/model/pubshare-state', () => ({
  createPubshareState: () => mocks.state,
}));

vi.mock('@/entities/pubshare/api/pubshare-api', () => mocks.api);

vi.mock('@/features/file-transfer/model/file-transfer', () => ({
  generateThumbnail: mocks.generateThumbnail,
}));

vi.mock('@/entities/drive-entry/lib/video-transcoder', () => ({
  videoTranscoder: mocks.videoTranscoder,
}));

const baseConfig: PubshareConfig = {
  enabled: true,
  capacity_bytes: 10 * 1024 * 1024,
  used_bytes: 2 * 1024 * 1024,
  available_bytes: 8 * 1024 * 1024,
  max_file_bytes: 4 * 1024 * 1024,
  chunk_size: 4 * 1024 * 1024,
  retention_days: 7,
  is_admin: false,
};

function uploadInit() {
  return {
    id: 100,
    public_id: 'upload-100',
    parent_id: null,
    is_folder: false,
    name: 'upload.bin',
    mime_type: 'application/octet-stream',
    size_bytes: 10,
    status: 'uploading' as const,
    total_chunks: 1,
    uploaded_chunks: 0,
    has_thumbnail: false,
    created_at: '2026-11-15 16:00:00',
    updated_at: '2026-11-15 16:00:00',
    upload_token: 'upload-token',
    chunk_size: 4,
  };
}

const folderEntry: DriveEntry = {
  id: 1,
  kind: 'folder',
  encryptedName: 'Docs',
  decryptedName: 'Docs',
  parentId: null,
  sizeBytes: 0,
  shareUuid: 'folder-docs',
  storageProvider: 'local',
};

const fileEntry: DriveEntry = {
  id: 2,
  kind: 'file',
  encryptedName: 'a.txt',
  decryptedName: 'a.txt',
  parentId: null,
  sizeBytes: 1024,
  mimeType: 'text/plain',
  shareUuid: 'file-a',
  storageProvider: 'local',
};

interface MockState {
  entries: Ref<DriveEntry[]>;
  currentEntries: ComputedRef<DriveEntry[]>;
  currentFolderId: Ref<number | null>;
  config: Ref<PubshareConfig | null>;
  previewFile: Ref<DriveEntry | null>;
  thumbnails: Ref<Record<number, string>>;
  isDownloading: Ref<boolean>;
  downloadProgress: Ref<number>;
  error: Ref<string | null>;
  catalogError: Ref<string | null>;
  selectedEntries: ComputedRef<DriveEntry[]>;
  reload: ReturnType<typeof vi.fn>;
  getEntryByPublicId: ReturnType<typeof vi.fn>;
  applyExternalFolder: ReturnType<typeof vi.fn>;
  navigateTo: ReturnType<typeof vi.fn>;
  openFile: ReturnType<typeof vi.fn>;
  closeFile: ReturnType<typeof vi.fn>;
  downloadFile: ReturnType<typeof vi.fn>;
  createFolder: ReturnType<typeof vi.fn>;
  updateFolderProperties: ReturnType<typeof vi.fn>;
  renameEntry: ReturnType<typeof vi.fn>;
  moveEntries: ReturnType<typeof vi.fn>;
  permanentDeleteEntry: ReturnType<typeof vi.fn>;
  permanentDeleteEntries: ReturnType<typeof vi.fn>;
  setThumbnail: ReturnType<typeof vi.fn>;
}

function createMockState(): MockState {
  const entries = ref<DriveEntry[]>([folderEntry, fileEntry]);
  const currentFolderId = ref<number | null>(null);
  const selectedEntries = computed(() => entries.value.filter((entry) => entry.kind === 'file'));

  return {
    entries,
    currentEntries: computed(() =>
      entries.value.filter((entry) => entry.parentId === currentFolderId.value),
    ),
    currentFolderId,
    config: ref<PubshareConfig | null>({ ...baseConfig }),
    previewFile: ref<DriveEntry | null>(null),
    thumbnails: ref<Record<number, string>>({ 2: '/thumb/2' }),
    isDownloading: ref(false),
    downloadProgress: ref(0),
    error: ref<string | null>(null),
    catalogError: ref<string | null>(null),
    selectedEntries,
    reload: vi.fn().mockResolvedValue(true),
    getEntryByPublicId: vi.fn().mockResolvedValue(null),
    applyExternalFolder: vi.fn(),
    navigateTo: vi.fn(),
    openFile: vi.fn((entry: DriveEntry) => {
      mocks.state.previewFile.value = entry;
    }),
    closeFile: vi.fn(() => {
      mocks.state.previewFile.value = null;
    }),
    downloadFile: vi.fn().mockResolvedValue(undefined),
    createFolder: vi.fn().mockResolvedValue(10),
    updateFolderProperties: vi.fn().mockResolvedValue(undefined),
    renameEntry: vi.fn().mockResolvedValue(undefined),
    moveEntries: vi.fn().mockResolvedValue(undefined),
    permanentDeleteEntry: vi.fn().mockResolvedValue(undefined),
    permanentDeleteEntries: vi.fn().mockResolvedValue(undefined),
    setThumbnail: vi.fn(),
  };
}

const DriveShellStub = {
  name: 'DriveShell',
  props: ['state', 'locked', 'publicMode', 'settingsAvailable'],
  emits: ['create-folder', 'settings', 'upload-files', 'upload-folder'],
  template: `
    <div
      data-testid="drive-shell"
      :data-public="String(publicMode)"
      :data-settings="String(settingsAvailable)"
    >
      <slot />
      <button data-testid="shell-create-folder" @click="$emit('create-folder', $event.currentTarget)">create</button>
      <button data-testid="shell-settings" @click="$emit('settings', $event.currentTarget)">settings</button>
      <button data-testid="shell-upload-files" @click="$emit('upload-files')">files</button>
      <button data-testid="shell-upload-folder" @click="$emit('upload-folder')">folder</button>
    </div>
  `,
};

const DriveFileListStub = {
  name: 'DriveFileList',
  props: ['state', 'locked', 'publicMode', 'thumbnailSource'],
  emits: [
    'preview',
    'download',
    'bulk-download',
    'share',
    'rename',
    'properties',
    'trash',
    'bulk-permanent-delete',
    'move',
    'create-folder',
    'upload-files',
    'upload-folder',
  ],
  template: `
    <div data-testid="drive-file-list" :data-thumbnails="JSON.stringify(thumbnailSource)">
      <span data-testid="file-list-names">{{
        state.currentEntries.value.map((entry) => entry.decryptedName).join(',')
      }}</span>
      <button data-testid="file-preview" @click="$emit('preview', state.entries.value[1])">
        preview
      </button>
      <button data-testid="file-download" @click="$emit('download', state.entries.value[1])">
        download
      </button>
      <button
        data-testid="file-bulk-download"
        @click="$emit('bulk-download', [...state.entries.value])"
      >
        bulk-download
      </button>
      <button data-testid="file-share" @click="$emit('share', state.entries.value[1])">share</button>
      <button data-testid="file-share-folder" @click="$emit('share', state.entries.value[0])">
        share-folder
      </button>
      <button data-testid="file-rename" @click="$emit('rename', state.entries.value[1])">
        rename
      </button>
      <button data-testid="folder-properties" @click="$emit('properties', state.entries.value[0])">
        properties
      </button>
      <button data-testid="file-trash" @click="$emit('trash', state.entries.value[1])">trash</button>
      <button
        data-testid="file-bulk-delete"
        @click="$emit('bulk-permanent-delete', [...state.entries.value])"
      >
        bulk-delete
      </button>
      <button data-testid="file-move" @click="$emit('move', state.entries.value[1])">move</button>
      <button data-testid="file-create-folder" @click="$emit('create-folder')">create</button>
      <button data-testid="file-upload-files" @click="$emit('upload-files')">upload</button>
      <button data-testid="file-upload-folder" @click="$emit('upload-folder')">upload-folder</button>
    </div>
  `,
};

const FolderTreePickerStub = {
  name: 'FolderTreePicker',
  props: ['folders', 'rootLabel', 'excludedIds'],
  emits: ['confirmed', 'cancelled'],
  template: `
    <div data-testid="folder-picker" :data-excluded="[...excludedIds].join(',')">
      <span data-testid="picker-root">{{ rootLabel }}</span>
      <button data-testid="picker-confirm" @click="$emit('confirmed', 42)">confirm</button>
      <button data-testid="picker-cancel" @click="$emit('cancelled')">cancel</button>
    </div>
  `,
};

const MediaViewerStub = {
  name: 'MediaViewer',
  props: ['entry', 'playlist', 'thumbnailUrl', 'downloading', 'downloadProgress'],
  emits: ['close', 'change', 'download'],
  template: `
    <div
      data-testid="media-viewer"
      :data-thumbnail="thumbnailUrl"
      :data-downloading="String(Boolean(downloading))"
      :data-download-progress="downloadProgress ?? ''"
    >
      <span data-testid="viewer-name">{{ entry.decryptedName }}</span>
      <span data-testid="viewer-playlist">{{ playlist.map((item) => item.id).join(',') }}</span>
      <button data-testid="viewer-close" @click="$emit('close')">close</button>
      <button data-testid="viewer-change" @click="$emit('change', playlist[0])">change</button>
      <button data-testid="viewer-download" @click="$emit('download', entry)">download</button>
    </div>
  `,
};

describe('PubsharePage.vue', () => {
  let router: ReturnType<typeof createRouter>;
  let state: MockState;
  let wrapper: VueWrapper<any> | null = null;

  beforeEach(() => {
    localStorage.clear();
    authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);
    state = createMockState();
    mocks.state = state;
    for (const fn of Object.values(mocks.api)) fn.mockReset();
    mocks.api.createFolder.mockResolvedValue({
      id: 71,
      public_id: 'folder-new',
      parent_id: null,
      is_folder: true,
      name: 'Pasta',
      mime_type: 'inode/directory',
      size_bytes: 0,
      status: 'ready',
      total_chunks: 0,
      uploaded_chunks: 0,
      has_thumbnail: false,
      created_at: '2026-11-15 16:00:00',
      updated_at: '2026-11-15 16:00:00',
    });
    mocks.api.initUpload.mockResolvedValue(uploadInit());
    mocks.api.uploadChunk.mockResolvedValue(undefined);
    mocks.api.uploadThumbnail.mockResolvedValue(undefined);
    mocks.api.completeUpload.mockResolvedValue({});
    mocks.api.cancelUpload.mockResolvedValue({ cancelled: true });
    mocks.api.updateRetention.mockResolvedValue({ retention_days: 30 });
    mocks.generateThumbnail.mockResolvedValue(null);
    mocks.videoTranscoder.isVideo.mockClear();
    mocks.videoTranscoder.isStreamingFormatSupported.mockClear();
    mocks.videoTranscoder.transcodeToProxy.mockReset();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    vi.spyOn(HTMLElement.prototype, 'click').mockImplementation(() => {});

    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/pubshare', component: PubsharePage },
        { path: '/pubshare/folder/:folderPublicId', component: PubsharePage },
        { path: '/pubshare/:publicId', component: PubsharePage },
      ],
    });
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    vi.restoreAllMocks();
  });

  async function mountPage(path = '/pubshare', attachTo?: HTMLElement) {
    await router.push(path);
    await router.isReady();
    wrapper = mount(PubsharePage, {
      attachTo,
      global: {
        plugins: [router],
        stubs: {
          DriveShell: DriveShellStub,
          DriveFileList: DriveFileListStub,
          FolderTreePicker: FolderTreePickerStub,
          MediaViewer: MediaViewerStub,
        },
      },
    });
    await flushPromises();
    return wrapper;
  }

  function setInputFiles(input: HTMLInputElement, files: File[]) {
    Object.defineProperty(input, 'files', { configurable: true, value: files });
  }

  function uploadInput(wrapper: VueWrapper<any>) {
    return wrapper.find('[data-testid="pubshare-file-input"]');
  }

  function folderInput(wrapper: VueWrapper<any>) {
    return wrapper.find('[data-testid="pubshare-folder-input"]');
  }

  function dialogButton(wrapper: VueWrapper<any>, text: string) {
    return wrapper
      .findAll('.settings-actions .action-btn')
      .find((button) => button.text().includes(text))!;
  }

  function settingsModal(wrapper: VueWrapper<any>) {
    return wrapper
      .findAll('.settings-modal')
      .find((modal) => modal.text().includes('Configurações do Pubshare'))!;
  }

  function operationDialog(wrapper: VueWrapper<any>) {
    return wrapper
      .findAll('.settings-modal')
      .find((modal) => !modal.text().includes('Configurações do Pubshare'))!;
  }

  function hasOperationDialog(wrapper: VueWrapper<any>) {
    return wrapper
      .findAll('.settings-modal')
      .some((modal) => !modal.text().includes('Configurações do Pubshare'));
  }

  function hasSettingsModal(wrapper: VueWrapper<any>) {
    return wrapper
      .findAll('.settings-modal')
      .some((modal) => modal.text().includes('Configurações do Pubshare'));
  }

  describe('shell rendering', () => {
    it('renders the default shell, file list and hidden inputs', async () => {
      const page = await mountPage();

      const shell = page.find('[data-testid="drive-shell"]');
      expect(shell.exists()).toBe(true);
      expect(shell.attributes('data-public')).toBe('');
      expect(shell.attributes('data-settings')).toBe('false');
      expect(page.find('[data-testid="drive-file-list"]').exists()).toBe(true);
      expect(page.find('[data-testid="file-list-names"]').text()).toBe('Docs,a.txt');
      expect(page.find('[data-testid="pubshare-file-input"]').attributes('multiple')).toBeDefined();
      expect(page.find('[data-testid="pubshare-folder-input"]').attributes()).toHaveProperty(
        'webkitdirectory',
      );
      expect(state.reload).toHaveBeenCalledOnce();
      expect(state.applyExternalFolder).toHaveBeenCalledWith(null);
    });

    it('passes thumbnails to the file list and updates admin availability', async () => {
      const page = await mountPage();

      expect(page.find('[data-testid="drive-file-list"]').attributes('data-thumbnails')).toBe(
        JSON.stringify({ 2: '/thumb/2' }),
      );

      state.config.value = { ...baseConfig, is_admin: true };
      await nextTick();

      expect(page.find('[data-testid="drive-shell"]').attributes('data-settings')).toBe('true');
    });

    it('renders only the embedded workspace without DriveShell or router pushes when embedded', async () => {
      await router.push('/drive/home');
      await router.isReady();
      const replaceSpy = vi.spyOn(router, 'replace');
      const pushSpy = vi.spyOn(router, 'push');

      const embeddedWrapper = mount(PubsharePage, {
        props: {
          embedded: true,
          externalState: state as any,
        },
        global: {
          plugins: [router],
          stubs: {
            DriveShell: DriveShellStub,
            DriveFileList: DriveFileListStub,
            FolderTreePicker: FolderTreePickerStub,
            MediaViewer: MediaViewerStub,
          },
        },
      });
      await flushPromises();

      expect(embeddedWrapper.find('[data-testid="drive-shell"]').exists()).toBe(false);
      expect(embeddedWrapper.find('[data-testid="drive-file-list"]').exists()).toBe(true);
      expect(state.reload).toHaveBeenCalledOnce();
      expect(state.applyExternalFolder).toHaveBeenCalledWith(null);
      expect(pushSpy).not.toHaveBeenCalled();
      expect(replaceSpy).not.toHaveBeenCalled();
      embeddedWrapper.unmount();
    });
  });

  describe('initialization and route sync', () => {
    it('opens a shared folder route', async () => {
      state.getEntryByPublicId.mockResolvedValue(folderEntry);

      await mountPage('/pubshare/folder/folder-docs');

      expect(state.getEntryByPublicId).toHaveBeenCalledWith('folder-docs');
      expect(state.applyExternalFolder).toHaveBeenCalledWith(1);
    });

    it('opens a shared file route in its parent folder', async () => {
      state.getEntryByPublicId.mockResolvedValue(fileEntry);

      const page = await mountPage('/pubshare/file-a');

      expect(state.getEntryByPublicId).toHaveBeenCalledWith('file-a');
      expect(state.applyExternalFolder).toHaveBeenCalledWith(null);
      expect(state.openFile).toHaveBeenCalledWith(fileEntry);
      expect(page.find('[data-testid="media-viewer"]').exists()).toBe(true);
    });

    it('reports missing folder and file public ids', async () => {
      state.getEntryByPublicId.mockResolvedValue(null);
      const page = await mountPage('/pubshare/folder/missing');
      expect(page.get('[role="alert"]').text()).toBe('Pasta compartilhada não encontrada.');
      expect(page.find('[data-testid="drive-file-list"]').exists()).toBe(false);

      await router.push('/pubshare/missing-file?x=1');
      await flushPromises();
      expect(page.get('[role="alert"]').text()).toBe('Item compartilhado não encontrado.');
      expect(router.currentRoute.value.fullPath).toBe('/pubshare/missing-file?x=1');
      await page.get('.pubshare-route-status button').trigger('click');
      await flushPromises();
      expect(router.currentRoute.value.path).toBe('/pubshare');
      expect(page.find('[data-testid="drive-file-list"]').exists()).toBe(true);
    });

    it('applies route changes after initialization', async () => {
      const page = await mountPage();
      state.getEntryByPublicId.mockResolvedValueOnce(fileEntry);

      await router.push('/pubshare/file-a');
      await flushPromises();

      expect(state.applyExternalFolder).toHaveBeenCalledWith(null);
      expect(state.openFile).toHaveBeenCalledWith(fileEntry);

      state.getEntryByPublicId.mockResolvedValueOnce(folderEntry);
      await router.push('/pubshare/folder/folder-docs');
      await flushPromises();

      expect(state.applyExternalFolder).toHaveBeenCalledWith(1);
      expect(state.closeFile).toHaveBeenCalled();

      await router.push('/pubshare');
      await flushPromises();

      expect(state.previewFile.value).toBeNull();
      expect(state.applyExternalFolder).toHaveBeenLastCalledWith(null);
      expect(page.find('[data-testid="media-viewer"]').exists()).toBe(false);
    });
  });

  describe('new folder dialog', () => {
    it('creates a folder and closes the dialog', async () => {
      const page = await mountPage();

      await page.find('[data-testid="shell-create-folder"]').trigger('click');
      const dialog = operationDialog(page);
      expect(dialog.text()).toContain('Nova pasta');
      expect(dialog.find('.dialog-input').attributes('placeholder')).toBe('Nome da pasta');

      await dialog.find('.dialog-input').setValue('  Nova Pasta  ');
      await operationDialog(page).trigger('submit');
      await flushPromises();

      expect(state.createFolder).toHaveBeenCalledWith('Nova Pasta');
      expect(hasOperationDialog(page)).toBe(false);
    });

    it('does nothing for an empty name', async () => {
      const page = await mountPage();
      await page.find('[data-testid="shell-create-folder"]').trigger('click');

      await operationDialog(page).trigger('submit');
      await flushPromises();

      expect(state.createFolder).not.toHaveBeenCalled();
      expect(hasOperationDialog(page)).toBe(true);
    });

    it('shows a retry action while the catalog is unavailable', async () => {
      const page = await mountPage();
      state.catalogError.value = 'Não foi possível carregar o Pubshare.';
      await nextTick();
      const status = page.get('.pubshare-route-status');
      expect(status.get('[role="alert"]').text()).toContain('Não foi possível carregar');
      state.reload.mockClear();
      await status.get('button').trigger('click');
      expect(state.reload).toHaveBeenCalledOnce();
    });

    it('shows a duplicate name error and keeps the creation dialog open', async () => {
      state.createFolder.mockRejectedValueOnce(new ApiError(409, { code: 'NAME_CONFLICT' }));
      const page = await mountPage();
      await page.find('[data-testid="shell-create-folder"]').trigger('click');
      await operationDialog(page).find('.dialog-input').setValue('Docs');
      await operationDialog(page).trigger('submit');
      await flushPromises();

      expect(operationDialog(page).get('[role="alert"]').text()).toBe(
        'Já existe um item com esse nome.',
      );
      expect(operationDialog(page).get<HTMLInputElement>('.dialog-input').element.value).toBe(
        'Docs',
      );
    });

    it('closes via cancel, backdrop and Escape and handles form submission', async () => {
      const page = await mountPage('/pubshare', document.body);

      await page.find('[data-testid="shell-create-folder"]').trigger('click');
      await dialogButton(page, 'Cancelar').trigger('click');
      expect(hasOperationDialog(page)).toBe(false);

      await page.find('[data-testid="file-create-folder"]').trigger('click');
      await page.find('.pubshare-backdrop').trigger('click');
      expect(hasOperationDialog(page)).toBe(false);

      await page.find('[data-testid="file-create-folder"]').trigger('click');
      await operationDialog(page).get('.dialog-input').trigger('keydown', { key: 'Escape' });
      await flushPromises();
      expect(hasOperationDialog(page)).toBe(false);

      await page.find('[data-testid="file-create-folder"]').trigger('click');
      await operationDialog(page).find('.dialog-input').setValue('Pelo Enter');
      await operationDialog(page).trigger('submit');
      await flushPromises();
      expect(state.createFolder).toHaveBeenCalledWith('Pelo Enter');
      expect(hasOperationDialog(page)).toBe(false);
    });

    it.each([
      ['shell-create-folder', 'Nova pasta'],
      ['file-rename', 'Renomear'],
      ['file-trash', 'Excluir arquivo?'],
    ])('cycles focus and restores the opener of %s', async (trigger, title) => {
      const page = await mountPage('/pubshare', document.body);
      const opener = page.get<HTMLElement>(`[data-testid="${trigger}"]`);
      opener.element.focus();
      await opener.trigger('click');
      const dialog = operationDialog(page);
      expect(dialog.get('h2').text()).toBe(title);
      const first = dialog.get<HTMLElement>('[aria-label="Fechar"]');
      const submit = dialog.get<HTMLButtonElement>('button[type="submit"]');
      const cancel = dialog.get<HTMLButtonElement>('.settings-actions button[type="button"]');
      const last = submit.element.disabled ? cancel : submit;
      first.element.focus();
      await first.trigger('keydown', { key: 'Tab', shiftKey: true });
      expect(document.activeElement).toBe(last.element);
      await last.trigger('keydown', { key: 'Tab' });
      expect(document.activeElement).toBe(first.element);
      await first.trigger('keydown', { key: 'Escape' });
      expect(hasOperationDialog(page)).toBe(false);
      expect(document.activeElement).toBe(opener.element);
    });

    it('closes via the header button without creating', async () => {
      const page = await mountPage();
      await page.find('[data-testid="file-create-folder"]').trigger('click');

      await operationDialog(page).find('[aria-label="Fechar"]').trigger('click');

      expect(state.createFolder).not.toHaveBeenCalled();
      expect(hasOperationDialog(page)).toBe(false);
    });

    it('opens folder properties modal to edit name and folder icon', async () => {
      const page = await mountPage();
      state.entries.value[0] = { ...folderEntry, folderIcon: 'folder-music:blue' };
      await flushPromises();

      await page.find('[data-testid="folder-properties"]').trigger('click');
      const dialog = operationDialog(page);
      expect(dialog.get('h2').text()).toBe('Propriedades da pasta');
      expect(dialog.find<HTMLInputElement>('.dialog-input').element.value).toBe('Docs');
      expect(dialog.find('.picker-preview-name').text()).toBe('Música · Blue');

      await dialog.find('.dialog-input').setValue('Docs Pro');
      const codeStyleBtn = dialog
        .findAll('.picker-icon-tile')
        .find((btn) => btn.text().includes('Código'))!;
      await codeStyleBtn.trigger('click');
      await dialog.get('.picker-color-swatch[aria-label="teal"]').trigger('click');
      await dialog.trigger('submit');
      await flushPromises();

      expect(state.updateFolderProperties).toHaveBeenCalledWith(
        state.entries.value[0],
        'Docs Pro',
        'folder-code:teal',
      );
      expect(hasOperationDialog(page)).toBe(false);
    });
  });

  describe('rename dialog', () => {
    it('renames an entry', async () => {
      const page = await mountPage();
      await page.find('[data-testid="file-rename"]').trigger('click');

      const dialog = operationDialog(page);
      expect(dialog.text()).toContain('Renomear');
      expect((dialog.find('.dialog-input').element as HTMLInputElement).value).toBe('a.txt');

      await dialog.find('.dialog-input').setValue('b.txt');
      await operationDialog(page).trigger('submit');
      await flushPromises();

      expect(state.renameEntry).toHaveBeenCalledWith(fileEntry, 'b.txt');
      expect(hasOperationDialog(page)).toBe(false);
    });

    it('closes without renaming when the name is unchanged or empty', async () => {
      const page = await mountPage();

      await page.find('[data-testid="file-rename"]').trigger('click');
      await operationDialog(page).trigger('submit');
      await flushPromises();
      expect(state.renameEntry).not.toHaveBeenCalled();
      expect(hasOperationDialog(page)).toBe(false);

      await page.find('[data-testid="file-rename"]').trigger('click');
      await operationDialog(page).find('.dialog-input').setValue('   ');
      await operationDialog(page).trigger('submit');
      await flushPromises();
      expect(state.renameEntry).not.toHaveBeenCalled();
      expect(hasOperationDialog(page)).toBe(true);
    });

    it('reports rename failures', async () => {
      state.renameEntry.mockRejectedValueOnce(new Error('nome inválido'));
      const page = await mountPage();
      await page.find('[data-testid="file-rename"]').trigger('click');
      await operationDialog(page).find('.dialog-input').setValue('novo.txt');
      await operationDialog(page).trigger('submit');
      await flushPromises();

      expect(operationDialog(page).get('[role="alert"]').text()).toBe('nome inválido');
      expect(hasOperationDialog(page)).toBe(true);
    });
  });

  describe('delete dialogs', () => {
    it('identifies a folder in the confirmation before deleting it', async () => {
      const page = await mountPage();
      page.getComponent({ name: 'DriveFileList' }).vm.$emit('trash', folderEntry);
      await nextTick();
      expect(operationDialog(page).text()).toContain('Excluir pasta?');
      expect(operationDialog(page).text()).toContain('"Docs"');
      expect(operationDialog(page).text()).toContain('todo o seu conteúdo');
      expect(state.permanentDeleteEntry).not.toHaveBeenCalled();
      await operationDialog(page).trigger('submit');
      expect(state.permanentDeleteEntry).toHaveBeenCalledWith(folderEntry);
    });
    it('deletes a single file after confirmation', async () => {
      const page = await mountPage();
      await page.find('[data-testid="file-trash"]').trigger('click');

      const dialog = operationDialog(page);
      expect(dialog.text()).toContain('Excluir arquivo?');
      expect(dialog.text()).toContain('"a.txt"');
      expect(dialog.classes()).toContain('danger-card');

      await operationDialog(page).trigger('submit');
      await flushPromises();

      expect(state.permanentDeleteEntry).toHaveBeenCalledWith(fileEntry);
      expect(hasOperationDialog(page)).toBe(false);
    });

    it('deletes a bulk selection after confirmation', async () => {
      const page = await mountPage();
      await page.find('[data-testid="file-bulk-delete"]').trigger('click');

      const dialog = operationDialog(page);
      expect(dialog.text()).toContain('Excluir itens?');
      expect(dialog.text()).toContain('2 itens');

      await operationDialog(page).trigger('submit');
      await flushPromises();

      expect(state.permanentDeleteEntries).toHaveBeenCalledWith([folderEntry, fileEntry]);
    });

    it('keeps the delete dialog open and explains the failure', async () => {
      state.permanentDeleteEntry.mockRejectedValueOnce(new Error('falhou ao excluir'));
      const page = await mountPage();
      await page.find('[data-testid="file-trash"]').trigger('click');
      await operationDialog(page).trigger('submit');
      await flushPromises();

      expect(operationDialog(page).get('[role="alert"]').text()).toBe('falhou ao excluir');
      expect(hasOperationDialog(page)).toBe(true);
    });
  });

  describe('move picker', () => {
    it('moves an entry to the picked folder', async () => {
      const page = await mountPage();
      await page.find('[data-testid="file-move"]').trigger('click');

      const picker = page.find('[data-testid="folder-picker"]');
      expect(picker.exists()).toBe(true);
      expect(picker.find('[data-testid="picker-root"]').text()).toBe('Pubshare');
      expect(picker.attributes('data-excluded')).toBe('2');

      await picker.find('[data-testid="picker-confirm"]').trigger('click');
      await flushPromises();

      expect(state.moveEntries).toHaveBeenCalledWith([fileEntry], 42);
      expect(page.find('[data-testid="folder-picker"]').exists()).toBe(false);
    });

    it('cancels the move picker', async () => {
      const page = await mountPage();
      await page.find('[data-testid="file-move"]').trigger('click');

      await page.find('[data-testid="picker-cancel"]').trigger('click');

      expect(state.moveEntries).not.toHaveBeenCalled();
      expect(page.find('[data-testid="folder-picker"]').exists()).toBe(false);
    });

    it('reports move failures', async () => {
      state.moveEntries.mockRejectedValueOnce(new Error('destino inválido'));
      const page = await mountPage();
      await page.find('[data-testid="file-move"]').trigger('click');
      await page.find('[data-testid="picker-confirm"]').trigger('click');
      await flushPromises();

      expect(state.error.value).toBe('destino inválido');
    });
  });

  describe('settings dialog', () => {
    it('keeps focus inside settings and returns to the toolbar on Escape', async () => {
      const page = await mountPage('/pubshare', document.body);
      const opener = page.get('[data-testid="shell-settings"]');
      await opener.trigger('click');
      const modal = settingsModal(page);
      const closeButton = modal.get('[aria-label="Fechar"]');
      const saveButton = dialogButton(page, 'Salvar');

      expect(document.activeElement).toBe(closeButton.element);
      await closeButton.trigger('keydown', { key: 'Tab', shiftKey: true });
      expect(document.activeElement).toBe(saveButton.element);
      await saveButton.trigger('keydown', { key: 'Tab' });
      expect(document.activeElement).toBe(closeButton.element);
      await closeButton.trigger('keydown', { key: 'Escape' });
      expect(hasSettingsModal(page)).toBe(false);
      expect(document.activeElement).toBe(opener.element);
      expect(mocks.api.updateRetention).not.toHaveBeenCalled();
    });
    it('opens with the current retention and closes via cancel, backdrop and X', async () => {
      const page = await mountPage();

      await page.find('[data-testid="shell-settings"]').trigger('click');
      const modal = settingsModal(page);
      expect(modal.exists()).toBe(true);
      expect(
        (modal.find('input[aria-label="Dias de retenção"]').element as HTMLInputElement).value,
      ).toBe('7');

      await dialogButton(page, 'Cancelar').trigger('click');
      expect(hasSettingsModal(page)).toBe(false);

      await page.find('[data-testid="shell-settings"]').trigger('click');
      await settingsModal(page).find('[aria-label="Fechar"]').trigger('click');
      expect(hasSettingsModal(page)).toBe(false);

      await page.find('[data-testid="shell-settings"]').trigger('click');
      await page.find('.pubshare-backdrop').trigger('click');
      expect(hasSettingsModal(page)).toBe(false);
    });

    it('does not close when the modal body is clicked', async () => {
      const page = await mountPage();
      await page.find('[data-testid="shell-settings"]').trigger('click');

      await settingsModal(page).trigger('click');

      expect(hasSettingsModal(page)).toBe(true);
    });

    it('saves a valid retention and updates the config', async () => {
      const page = await mountPage();
      await page.find('[data-testid="shell-settings"]').trigger('click');

      await settingsModal(page).find('input[aria-label="Dias de retenção"]').setValue('30');
      await dialogButton(page, 'Salvar').trigger('click');
      await flushPromises();

      expect(mocks.api.updateRetention).toHaveBeenCalledWith(30);
      expect(state.config.value?.retention_days).toBe(30);
      expect(hasSettingsModal(page)).toBe(false);
    });

    it('rejects invalid retention values', async () => {
      const page = await mountPage();
      await page.find('[data-testid="shell-settings"]').trigger('click');
      await settingsModal(page).find('input[aria-label="Dias de retenção"]').setValue('4000');
      await dialogButton(page, 'Salvar').trigger('click');
      await flushPromises();

      expect(mocks.api.updateRetention).not.toHaveBeenCalled();
      expect(settingsModal(page).text()).toContain('Use um número entre 0 e 3650.');
      expect(hasSettingsModal(page)).toBe(true);
    });

    it('reports save failures and keeps the dialog open', async () => {
      mocks.api.updateRetention.mockRejectedValueOnce(new Error('db'));
      const page = await mountPage();
      await page.find('[data-testid="shell-settings"]').trigger('click');
      await dialogButton(page, 'Salvar').trigger('click');
      await flushPromises();

      expect(settingsModal(page).text()).toContain('Não foi possível salvar a retenção.');
      expect(hasSettingsModal(page)).toBe(true);
    });
  });

  describe('preview', () => {
    it('opens, changes and closes the preview and syncs the url', async () => {
      const page = await mountPage();
      await page.find('[data-testid="file-preview"]').trigger('click');
      await flushPromises();

      expect(state.openFile).toHaveBeenCalledWith(fileEntry);
      expect(router.currentRoute.value.path).toBe('/pubshare/file-a');
      expect(page.find('[data-testid="media-viewer"]').exists()).toBe(true);
      expect(page.find('[data-testid="viewer-name"]').text()).toBe('a.txt');
      expect(page.find('[data-testid="viewer-playlist"]').text()).toBe('2');
      expect(page.find('[data-testid="media-viewer"]').attributes('data-thumbnail')).toBe(
        '/thumb/2',
      );

      await page.find('[data-testid="viewer-change"]').trigger('click');
      await flushPromises();
      expect(state.openFile).toHaveBeenCalledTimes(2);
      expect(router.currentRoute.value.path).toBe('/pubshare/file-a');

      await page.find('[data-testid="viewer-close"]').trigger('click');
      await flushPromises();

      expect(state.closeFile).toHaveBeenCalled();
      expect(page.find('[data-testid="media-viewer"]').exists()).toBe(false);
      expect(router.currentRoute.value.path).toBe('/pubshare');
    });

    it('downloads from the preview', async () => {
      const page = await mountPage();
      await page.find('[data-testid="file-preview"]').trigger('click');
      await flushPromises();

      await page.find('[data-testid="viewer-download"]').trigger('click');
      await flushPromises();

      expect(state.downloadFile).toHaveBeenCalledWith(fileEntry, expect.any(AbortSignal));
    });

    it('downloads every file selected in bulk and skips folders', async () => {
      const secondFile = { ...fileEntry, id: 3, decryptedName: 'b.txt', shareUuid: 'file-b' };
      state.entries.value = [...state.entries.value, secondFile];
      const page = await mountPage();
      await page.find('[data-testid="file-bulk-download"]').trigger('click');
      await flushPromises();

      expect(state.downloadFile).toHaveBeenCalledTimes(2);
      expect(state.downloadFile).toHaveBeenNthCalledWith(1, fileEntry, expect.any(AbortSignal));
      expect(state.downloadFile).toHaveBeenNthCalledWith(2, secondFile, expect.any(AbortSignal));
    });

    it('reports download failures from the file list and preview', async () => {
      state.downloadFile.mockRejectedValueOnce(new Error('network'));
      const page = await mountPage();

      await page.find('[data-testid="file-download"]').trigger('click');
      await flushPromises();
      expect(state.error.value).toBe('Não foi possível baixar.');

      state.error.value = null;
      state.downloadFile.mockRejectedValueOnce(new Error('network'));
      await page.find('[data-testid="file-preview"]').trigger('click');
      await flushPromises();
      await page.find('[data-testid="viewer-download"]').trigger('click');
      await flushPromises();
      expect(state.error.value).toBe('Não foi possível baixar.');
      expect(page.find('.upload-panel').text()).toContain('Falha ao baixar');
    });

    it('shows download progress in the transfer panel and forwards downloading props to MediaViewer', async () => {
      const nowSpy = vi.spyOn(Date, 'now');
      nowSpy.mockReturnValue(1_000);
      let resolveDownload!: () => void;
      state.downloadFile.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveDownload = resolve;
          }),
      );
      const largeFile = { ...fileEntry, sizeBytes: 10 * 1024 * 1024 };
      state.entries.value = [folderEntry, largeFile];
      const page = await mountPage();

      await page.find('[data-testid="file-preview"]').trigger('click');
      await flushPromises();

      const clickPromise = page.find('[data-testid="viewer-download"]').trigger('click');
      await flushPromises();

      expect(page.find('.upload-panel').exists()).toBe(true);
      expect(page.find('.upload-panel').text()).toContain('Baixando 1 arquivo');
      expect(page.find('.upload-panel').text()).toContain('a.txt');
      expect(page.find('.download-inline-spinner').exists()).toBe(true);

      nowSpy.mockReturnValue(3_000);
      state.isDownloading.value = true;
      state.downloadProgress.value = 50;
      await flushPromises();

      expect(page.find('.upload-panel').text()).toContain('Baixando 50%');
      expect(page.find('.upload-panel').text()).toContain('2.5 MB/s');
      expect(page.find('.upload-panel').text()).toContain('00:02 restantes');
      expect(page.find('[data-testid="media-viewer"]').attributes('data-downloading')).toBe('true');
      expect(page.find('[data-testid="media-viewer"]').attributes('data-download-progress')).toBe(
        '50',
      );

      state.isDownloading.value = false;
      state.downloadProgress.value = 0;
      resolveDownload();
      await clickPromise;
      await flushPromises();
      nowSpy.mockRestore();

      expect(page.find('.upload-panel').text()).toContain('Concluído');
      expect(page.find('.transfer-meta').exists()).toBe(false);
      expect(page.find('[data-testid="media-viewer"]').attributes('data-downloading')).toBe(
        'false',
      );
    });

    it('shows speed and ETA during chunked upload and clears them when done', async () => {
      const nowSpy = vi.spyOn(Date, 'now');
      let now = 10_000;
      nowSpy.mockImplementation(() => now);
      let finishSecondChunk!: () => void;
      mocks.api.initUpload.mockResolvedValueOnce({
        id: 101,
        chunk_size: 4,
        upload_token: 'tok-speed',
      });
      mocks.api.uploadChunk
        .mockImplementationOnce(async () => {
          now += 2_000;
        })
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finishSecondChunk = () => {
                now += 2_000;
                resolve();
              };
            }),
        );
      mocks.api.completeUpload.mockResolvedValueOnce(undefined);

      const page = await mountPage();
      const bigFile = new File([new Uint8Array(4 * 1024 * 1024)], 'speed.bin', {
        type: 'application/octet-stream',
      });
      mocks.api.initUpload.mockReset();
      mocks.api.initUpload.mockResolvedValueOnce({
        id: 101,
        chunk_size: 2 * 1024 * 1024,
        upload_token: 'tok-speed',
      });
      setInputFiles(uploadInput(page).element as HTMLInputElement, [bigFile]);
      const changePromise = uploadInput(page).trigger('change');
      await flushPromises();

      await vi.waitFor(() => expect(mocks.api.uploadChunk).toHaveBeenCalledTimes(2));
      expect(page.find('.upload-panel').text()).toContain('1.0 MB/s');
      expect(page.find('.upload-panel').text()).toContain('00:02 restantes');

      finishSecondChunk();
      await changePromise;
      await flushPromises();
      nowSpy.mockRestore();

      expect(page.find('.upload-panel').text()).toContain('Concluído');
      expect(page.find('.transfer-meta').exists()).toBe(false);
    });
  });

  describe('share toast', () => {
    it('copies a file link and clears the toast after the timeout', async () => {
      const realSetTimeout = globalThis.setTimeout.bind(globalThis);
      let clearToast: (() => void) | null = null;
      const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        handler: () => void,
        timeout?: number,
        ...args: unknown[]
      ) => {
        if (timeout === 2500) {
          clearToast = handler;
          return 0 as unknown as ReturnType<typeof setTimeout>;
        }
        return realSetTimeout(handler, timeout, ...args);
      }) as typeof setTimeout);
      const page = await mountPage();

      await page.find('[data-testid="file-share"]').trigger('click');
      await flushPromises();

      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        `${window.location.origin}/pubshare/file-a`,
      );
      expect(page.find('.share-toast').text()).toBe('Link do arquivo copiado.');
      expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 2500);

      clearToast!();
      await nextTick();
      expect(page.find('.share-toast').exists()).toBe(false);
    });

    it('copies a folder link with the folder message', async () => {
      const page = await mountPage();
      await page.find('[data-testid="file-share-folder"]').trigger('click');
      await flushPromises();

      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        `${window.location.origin}/pubshare/folder/folder-docs`,
      );
      expect(page.find('.share-toast').text()).toBe('Link da pasta copiado.');
    });

    it('reports clipboard failures', async () => {
      vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error('denied'));
      const page = await mountPage();

      await page.find('[data-testid="file-share"]').trigger('click');
      await flushPromises();

      expect(state.error.value).toBe('Não foi possível copiar o link.');
      expect(page.find('.share-toast').exists()).toBe(false);
    });
  });

  describe('file uploads', () => {
    it('cancels a late reservation exactly once and never starts a chunk', async () => {
      let reserve!: (value: ReturnType<typeof uploadInit>) => void;
      mocks.api.initUpload.mockReturnValueOnce(
        new Promise((resolve) => {
          reserve = resolve;
        }),
      );
      const page = await mountPage();
      setInputFiles(uploadInput(page).element as HTMLInputElement, [new File(['abc'], 'slow.bin')]);
      await uploadInput(page).trigger('change');
      await flushPromises();
      expect(mocks.api.initUpload).toHaveBeenCalledOnce();
      await page.get('[aria-label="Cancelar upload"]').trigger('click');
      reserve(uploadInit());
      await flushPromises();
      expect(mocks.api.cancelUpload).toHaveBeenCalledOnce();
      expect(mocks.api.cancelUpload).toHaveBeenCalledWith(100, 'upload-token');
      expect(mocks.api.uploadChunk).not.toHaveBeenCalled();
      expect(mocks.api.completeUpload).not.toHaveBeenCalled();
      expect(page.text()).toContain('Cancelado');
    });

    it('pauses between video conversion and reservation without losing the local identity', async () => {
      let finish!: (value: Blob) => void;
      mocks.videoTranscoder.transcodeToProxy.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const page = await mountPage();
      setInputFiles(uploadInput(page).element as HTMLInputElement, [
        new File(['abc'], 'slow.avi', { type: 'video/x-msvideo' }),
      ]);
      await uploadInput(page).trigger('change');
      await flushPromises();
      expect(mocks.videoTranscoder.transcodeToProxy).toHaveBeenCalledOnce();
      const row = page.get('.upload-row').element;
      await page.get('[aria-label="Pausar upload"]').trigger('click');
      finish(new Blob(['mp4'], { type: 'video/mp4' }));
      await flushPromises();
      expect(mocks.api.initUpload).not.toHaveBeenCalled();
      await page.get('[aria-label="Retomar upload"]').trigger('click');
      await flushPromises();
      expect(page.get('.upload-row').element).toBe(row);
      expect(mocks.api.initUpload).toHaveBeenCalledOnce();
      expect(mocks.api.completeUpload).toHaveBeenCalledOnce();
    });

    it('releases a paused reservation on exit and refuses to publish late bytes', async () => {
      let finish!: () => void;
      mocks.api.uploadChunk.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
      const page = await mountPage();
      setInputFiles(uploadInput(page).element as HTMLInputElement, [new File(['abc'], 'late.bin')]);
      await uploadInput(page).trigger('change');
      await flushPromises();
      await page.get('[aria-label="Pausar upload"]').trigger('click');
      const signal = mocks.api.uploadChunk.mock.calls[0]![4] as AbortSignal;
      page.unmount();
      wrapper = null;
      expect(signal.aborted).toBe(true);
      finish();
      await flushPromises();
      expect(mocks.api.cancelUpload).toHaveBeenCalledOnce();
      expect(mocks.api.completeUpload).not.toHaveBeenCalled();
    });

    it('does not race a pending commit with deletion when leaving', async () => {
      let complete!: () => void;
      mocks.api.completeUpload.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
      );
      const page = await mountPage();
      setInputFiles(uploadInput(page).element as HTMLInputElement, [
        new File(['abc'], 'commit.bin'),
      ]);
      await uploadInput(page).trigger('change');
      await flushPromises();
      expect(mocks.api.completeUpload).toHaveBeenCalledOnce();
      expect(page.find('[aria-label="Cancelar upload"]').exists()).toBe(false);
      page.unmount();
      wrapper = null;
      complete();
      await flushPromises();
      expect(mocks.api.cancelUpload).not.toHaveBeenCalled();
    });

    it('uploads a file in chunks and completes the upload', async () => {
      const page = await mountPage();
      const file = new File([new Uint8Array(10)], 'big.bin', {
        type: 'application/octet-stream',
      });
      setInputFiles(uploadInput(page).element as HTMLInputElement, [file]);

      await uploadInput(page).trigger('change');
      await flushPromises();

      expect(mocks.api.initUpload).toHaveBeenCalledWith(
        'big.bin',
        'application/octet-stream',
        10,
        null,
      );
      expect(mocks.api.uploadChunk).toHaveBeenCalledTimes(3);
      expect(mocks.api.uploadChunk.mock.calls[0]![0]).toBe(100);
      expect(mocks.api.uploadChunk.mock.calls[0]![1]).toBe(0);
      expect(mocks.api.uploadChunk.mock.calls[0]![2]).toBeInstanceOf(Blob);
      expect(mocks.api.uploadChunk.mock.calls[0]![3]).toBe('upload-token');
      expect(mocks.api.completeUpload).toHaveBeenCalledWith(100, 'upload-token');
      expect(state.setThumbnail).not.toHaveBeenCalled();
      expect(page.find('.upload-panel').text()).toContain('big.bin');
      expect(page.find('.upload-panel').text()).toContain('Concluído');
      expect(state.reload).toHaveBeenCalledTimes(2);
    });

    it('transcodes non-mp4 videos before initializing a pubshare upload', async () => {
      const proxy = new File([new Uint8Array(6)], 'filme_proxy.mp4', { type: 'video/mp4' });
      mocks.videoTranscoder.transcodeToProxy.mockResolvedValueOnce(proxy);
      const page = await mountPage();
      const file = new File([new Uint8Array(10)], 'filme.mkv', { type: 'video/x-matroska' });
      setInputFiles(uploadInput(page).element as HTMLInputElement, [file]);

      await uploadInput(page).trigger('change');
      await flushPromises();

      expect(mocks.videoTranscoder.transcodeToProxy).toHaveBeenCalledWith(
        file,
        'pure',
        expect.any(Function),
        expect.any(AbortSignal),
      );
      expect(mocks.api.initUpload).toHaveBeenCalledWith('filme.mp4', 'video/mp4', 6, null);
      expect(mocks.generateThumbnail).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'filme.mp4', type: 'video/mp4' }),
      );
      expect(mocks.generateThumbnail).toHaveBeenCalledTimes(1);
      expect(page.find('.upload-panel').text()).toContain('Concluído');
    });

    it('uploads an optional thumbnail and stores it', async () => {
      mocks.generateThumbnail.mockResolvedValueOnce('data:image/png;base64,aGVsbG8=');
      const page = await mountPage();
      const file = new File(['abc'], 'foto.png', { type: 'image/png' });
      setInputFiles(uploadInput(page).element as HTMLInputElement, [file]);

      await uploadInput(page).trigger('change');
      await flushPromises();

      expect(mocks.generateThumbnail).toHaveBeenCalledWith(file);
      expect(mocks.api.uploadThumbnail).toHaveBeenCalledWith(
        100,
        expect.any(Blob),
        'image/png',
        'upload-token',
        expect.any(AbortSignal),
      );
      expect(state.setThumbnail).toHaveBeenCalledWith(100, 'data:image/png;base64,aGVsbG8=');
    });

    it('keeps a successful commit if the local preview cache fails', async () => {
      mocks.generateThumbnail.mockResolvedValueOnce('data:image/png;base64,aGVsbG8=');
      state.setThumbnail.mockImplementationOnce(() => {
        throw new Error('Cache unavailable');
      });
      const page = await mountPage();
      const input = uploadInput(page);
      setInputFiles(input.element as HTMLInputElement, [new File(['abc'], 'foto.png')]);
      await input.trigger('change');
      await flushPromises();
      expect(state.setThumbnail).toHaveBeenCalledOnce();
      expect(mocks.api.completeUpload).toHaveBeenCalledOnce();
      expect(mocks.api.cancelUpload).not.toHaveBeenCalled();
      expect(page.get('.upload-panel').text()).toContain('Concluído');
    });

    it('clears finished upload rows', async () => {
      const page = await mountPage();
      const file = new File(['abc'], 'done.txt', { type: 'text/plain' });
      setInputFiles(uploadInput(page).element as HTMLInputElement, [file]);
      await uploadInput(page).trigger('change');
      await flushPromises();

      await page.find('[aria-label="Limpar envios"]').trigger('click');

      expect(page.find('.upload-panel').exists()).toBe(false);
    });

    it('rejects files over the per-file limit before initializing', async () => {
      state.config.value = { ...baseConfig, max_file_bytes: 2 };
      const page = await mountPage();
      const file = new File(['abc'], 'grande.bin', { type: 'application/octet-stream' });
      setInputFiles(uploadInput(page).element as HTMLInputElement, [file]);

      await uploadInput(page).trigger('change');
      await flushPromises();

      expect(mocks.api.initUpload).not.toHaveBeenCalled();
      expect(page.find('.upload-panel').text()).toContain('Maior que o limite de 2 B.');
    });

    it('rejects files when the quota is exhausted', async () => {
      state.config.value = { ...baseConfig, available_bytes: 1 };
      const page = await mountPage();
      const file = new File(['abc'], 'cheio.bin', { type: 'application/octet-stream' });
      setInputFiles(uploadInput(page).element as HTMLInputElement, [file]);

      await uploadInput(page).trigger('change');
      await flushPromises();

      expect(mocks.api.initUpload).not.toHaveBeenCalled();
      expect(page.find('.upload-panel').text()).toContain('O Pubshare está sem espaço disponível.');
    });

    it('explains a duplicate upload name', async () => {
      mocks.api.initUpload.mockRejectedValueOnce(new ApiError(409, { code: 'NAME_CONFLICT' }));
      const page = await mountPage();
      setInputFiles(uploadInput(page).element as HTMLInputElement, [
        new File(['abc'], 'ocupado.txt'),
      ]);
      await uploadInput(page).trigger('change');
      await flushPromises();
      expect(page.get('.upload-panel').text()).toContain('Já existe um item com esse nome.');
      expect(mocks.api.uploadChunk).not.toHaveBeenCalled();
    });

    it('reports init failures', async () => {
      mocks.api.initUpload.mockRejectedValueOnce(new Error('init'));
      const page = await mountPage();
      const file = new File(['abc'], 'falha.bin', { type: 'application/octet-stream' });
      setInputFiles(uploadInput(page).element as HTMLInputElement, [file]);

      await uploadInput(page).trigger('change');
      await flushPromises();

      expect(page.find('.upload-panel').text()).toContain('Falha ao iniciar o upload.');
    });

    it('reports chunk failures and cancels the upload reservation', async () => {
      mocks.api.uploadChunk.mockRejectedValueOnce(new Error('HTTP 500'));
      const page = await mountPage();
      const file = new File(['abc'], 'quebra.bin', { type: 'application/octet-stream' });
      setInputFiles(uploadInput(page).element as HTMLInputElement, [file]);

      await uploadInput(page).trigger('change');
      await flushPromises();

      expect(page.find('.upload-panel').text()).toContain('Falha no upload');
      expect(mocks.api.cancelUpload).toHaveBeenCalledWith(100, 'upload-token');
      expect(mocks.api.completeUpload).not.toHaveBeenCalled();
      expect(mocks.api.uploadThumbnail).not.toHaveBeenCalled();
    });

    it('pauses, resumes and cancels an in-flight upload', async () => {
      let finishChunk: (value?: unknown) => void = () => {};
      mocks.api.uploadChunk.mockReturnValueOnce(
        new Promise((resolve) => {
          finishChunk = resolve;
        }),
      );
      mocks.api.initUpload.mockResolvedValueOnce({
        ...uploadInit(),
        chunk_size: 1024,
      });
      const page = await mountPage();
      const file = new File(['abc'], 'pausa.bin', { type: 'application/octet-stream' });
      setInputFiles(uploadInput(page).element as HTMLInputElement, [file]);

      await uploadInput(page).trigger('change');
      await flushPromises();

      expect(page.find('.upload-panel').text()).toContain('Enviando 1 arquivo');
      await page.find('[aria-label="Pausar upload"]').trigger('click');
      expect(page.find('.upload-panel').text()).toContain('Pausado');

      await page.find('[aria-label="Retomar upload"]').trigger('click');
      expect(page.find('[aria-label="Pausar upload"]').exists()).toBe(true);

      await page.find('[aria-label="Pausar upload"]').trigger('click');
      await page.find('[aria-label="Cancelar upload"]').trigger('click');
      await flushPromises();

      expect(page.find('.upload-panel').text()).toContain('Cancelado');
      expect(mocks.api.cancelUpload).toHaveBeenCalledWith(100, 'upload-token');

      finishChunk();
      await flushPromises();
      expect(page.find('.upload-panel').text()).toContain('Cancelado');
    });

    it('uploads up to four chunks concurrently for large files', async () => {
      let inFlight = 0;
      let peakInFlight = 0;
      const resolvers: Array<() => void> = [];
      mocks.api.initUpload.mockResolvedValueOnce({
        id: 102,
        chunk_size: 4,
        upload_token: 'tok-parallel',
      });
      mocks.api.uploadChunk.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            inFlight += 1;
            peakInFlight = Math.max(peakInFlight, inFlight);
            resolvers.push(() => {
              inFlight -= 1;
              resolve();
            });
          }),
      );
      mocks.api.completeUpload.mockResolvedValueOnce(undefined);

      const page = await mountPage();
      const file = new File([new Uint8Array(20)], 'parallel.bin', {
        type: 'application/octet-stream',
      });
      setInputFiles(uploadInput(page).element as HTMLInputElement, [file]);
      const uploadPromise = uploadInput(page).trigger('change');
      await flushPromises();

      await vi.waitFor(() => expect(resolvers).toHaveLength(4));
      expect(peakInFlight).toBe(4);
      await page.find('[aria-label="Pausar upload"]').trigger('click');
      for (const resolve of resolvers.splice(0)) resolve();
      await flushPromises();
      expect(mocks.api.uploadChunk).toHaveBeenCalledTimes(4);
      await page.find('[aria-label="Retomar upload"]').trigger('click');
      await vi.waitFor(() => expect(mocks.api.uploadChunk).toHaveBeenCalledTimes(5));

      while (resolvers.length > 0 || mocks.api.uploadChunk.mock.calls.length < 5) {
        resolvers.shift()?.();
        await flushPromises();
      }
      await uploadPromise;
      await flushPromises();

      expect(mocks.api.uploadChunk).toHaveBeenCalledTimes(5);
      expect(page.find('.upload-panel').text()).toContain('Concluído');
    });

    it('shares the request budget across concurrent files', async () => {
      let id = 100;
      mocks.api.initUpload.mockImplementation(async () => ({
        ...uploadInit(),
        id: ++id,
        chunk_size: 1,
      }));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mocks.api.uploadChunk.mockImplementation(() => gate);
      const page = await mountPage();
      const files = Array.from({ length: 5 }, (_, i) => new File(['ab'], i + '.bin'));
      setInputFiles(uploadInput(page).element as HTMLInputElement, files);
      await uploadInput(page).trigger('change');
      await flushPromises();
      expect(mocks.api.initUpload).toHaveBeenCalledTimes(3);
      expect(mocks.api.uploadChunk).toHaveBeenCalledTimes(4);
      release();
      await vi.waitFor(() => expect(mocks.api.completeUpload).toHaveBeenCalledTimes(5));
      expect(mocks.api.uploadChunk).toHaveBeenCalledTimes(10);
    });

    it('uploads a folder tree and groups the files', async () => {
      mocks.api.createFolder
        .mockResolvedValueOnce({
          id: 71,
          public_id: 'folder-71',
          parent_id: null,
          is_folder: true,
          name: 'MyFolder',
          mime_type: 'inode/directory',
          size_bytes: 0,
          status: 'ready',
          total_chunks: 0,
          uploaded_chunks: 0,
          has_thumbnail: false,
          created_at: '2026-11-15 16:00:00',
          updated_at: '2026-11-15 16:00:00',
        })
        .mockResolvedValueOnce({
          id: 72,
          public_id: 'folder-72',
          parent_id: 71,
          is_folder: true,
          name: 'sub',
          mime_type: 'inode/directory',
          size_bytes: 0,
          status: 'ready',
          total_chunks: 0,
          uploaded_chunks: 0,
          has_thumbnail: false,
          created_at: '2026-11-15 16:00:00',
          updated_at: '2026-11-15 16:00:00',
        });
      const page = await mountPage();
      const file = new File(['abc'], 'f.txt', { type: 'text/plain' });
      Object.defineProperty(file, 'webkitRelativePath', {
        configurable: true,
        value: 'MyFolder/sub/f.txt',
      });
      setInputFiles(folderInput(page).element as HTMLInputElement, [file]);

      await folderInput(page).trigger('change');
      await flushPromises();

      expect(mocks.api.createFolder).toHaveBeenNthCalledWith(1, 'MyFolder', null);
      expect(mocks.api.createFolder).toHaveBeenNthCalledWith(2, 'sub', 71);
      expect(mocks.api.initUpload).toHaveBeenCalledWith('f.txt', 'text/plain', 3, 72);
      const panel = page.find('.upload-panel');
      expect(panel.text()).toContain('Pasta MyFolder');
      expect(panel.text()).toContain('1/1');
      expect(panel.text()).toContain('Concluído · 100%');

      await panel.find('.upload-group-header').trigger('click');
      expect(page.find('.upload-row-nested').text()).toContain('f.txt');
    });

    it('reports invalid folder selections', async () => {
      const page = await mountPage();
      const file = new File(['abc'], 'f.txt', { type: 'text/plain' });
      setInputFiles(folderInput(page).element as HTMLInputElement, [file]);

      await folderInput(page).trigger('change');
      await flushPromises();

      expect(state.error.value).toBe('Caminho de pasta inválido');
      expect(mocks.api.createFolder).not.toHaveBeenCalled();
    });

    it('reports folder import failures and still reloads the tree', async () => {
      mocks.api.createFolder.mockRejectedValueOnce(new Error('create failed'));
      const page = await mountPage();
      const file = new File(['abc'], 'f.txt', { type: 'text/plain' });
      Object.defineProperty(file, 'webkitRelativePath', {
        configurable: true,
        value: 'MyFolder/f.txt',
      });
      setInputFiles(folderInput(page).element as HTMLInputElement, [file]);

      await folderInput(page).trigger('change');
      await flushPromises();

      expect(state.error.value).toBe('Não foi possível importar a pasta.');
      expect(state.reload).toHaveBeenCalledTimes(2);
    });
  });

  describe('upload row labels', () => {
    it('shows grouped failures and group toggling', async () => {
      mocks.api.createFolder.mockResolvedValueOnce({
        id: 71,
        public_id: 'folder-71',
        parent_id: null,
        is_folder: true,
        name: 'Falha',
        mime_type: 'inode/directory',
        size_bytes: 0,
        status: 'ready',
        total_chunks: 0,
        uploaded_chunks: 0,
        has_thumbnail: false,
        created_at: '2026-11-15 16:00:00',
        updated_at: '2026-11-15 16:00:00',
      });
      mocks.api.initUpload.mockRejectedValueOnce(new Error('init'));
      const page = await mountPage();
      const file = new File(['abc'], 'f.txt', { type: 'text/plain' });
      Object.defineProperty(file, 'webkitRelativePath', {
        configurable: true,
        value: 'Falha/f.txt',
      });
      setInputFiles(folderInput(page).element as HTMLInputElement, [file]);

      await folderInput(page).trigger('change');
      await flushPromises();

      const panel = page.find('.upload-panel');
      expect(panel.text()).toContain('Falhou');
      await panel.find('.upload-group-header').trigger('click');
      expect(page.find('.upload-row-nested').text()).toContain('Falha ao iniciar o upload.');
    });
  });
});
