import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ref, readonly, nextTick, type Ref } from 'vue';
import { mount, flushPromises, enableAutoUnmount, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter, createWebHistory } from 'vue-router';
import VaultHomePage from './VaultHomePage.vue';
import DriveShell from '@/widgets/drive-shell/ui/DriveShell.vue';
import DriveFileList from '@/widgets/drive-explorer/ui/DriveFileList.vue';
import ComputerView from '@/widgets/computer-view/ui/ComputerView.vue';
import FolderTreePicker from '@/features/file-operations/ui/FolderTreePicker.vue';
import BatchRenameDialog from '@/features/file-operations/ui/BatchRenameDialog.vue';
import StorageTargetPicker from '@/features/storage-move/ui/StorageTargetPicker.vue';
import { authState } from '@/entities/session/model/auth-state';
import { authSession } from '@/entities/session/api/auth-session';
import { vaultSession, SecurityPhraseChangeError } from '@/entities/vault/model/vault-session';
import * as recoveryFileModule from '@/shared/crypto/recovery-file';
import {
  driveState,
  type DriveEntry,
  type StorageTarget,
} from '@/entities/drive-entry/model/drive-state';
import { driveApi } from '@/entities/drive-entry/api/drive-api';
import { appConfig } from '@/shared/config/app-config';
import { kasumiApi } from '@/entities/kasumi/api/kasumi-api';
import { kasumiVaultSession } from '@/entities/kasumi/model/kasumi-vault-state';
import { ApiError } from '@/shared/api/api-client';

const transferMocks = vi.hoisted(() => ({
  cancelPendingUpload: vi.fn(),
  downloadEntry: vi.fn(),
  downloadFolder: vi.fn(),
  downloadSelection: vi.fn(),
  uploadFile: vi.fn(),
  resumeUploadFile: vi.fn(),
}));

enableAutoUnmount(afterEach);

vi.mock('@/features/file-transfer/model/file-transfer', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, ...transferMocks };
});

const storageMoveMock = vi.hoisted(() => ({ latest: null as any }));

vi.mock('@/features/storage-move/model/storage-move', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/features/storage-move/model/storage-move')>();
  const { ref: vueRef } = await import('vue');
  return {
    ...actual,
    createStorageMoveEngine: vi.fn(
      (onFinished?: () => void | Promise<void>, onFailure?: (error: unknown) => void) => {
        const engine = {
          onFinished,
          onFailure,
          jobs: vueRef([]),
          start: vi.fn().mockResolvedValue(undefined),
          startFolder: vi.fn().mockResolvedValue(undefined),
          loadActive: vi.fn().mockResolvedValue(undefined),
          setLocked: vi.fn(),
          pause: vi.fn().mockResolvedValue(undefined),
          resume: vi.fn().mockResolvedValue(undefined),
          cancel: vi.fn().mockResolvedValue(undefined),
          clear: vi.fn().mockResolvedValue(undefined),
        };
        storageMoveMock.latest = engine;
        return engine;
      },
    ),
  };
});

const folderEntry: DriveEntry = {
  id: 10,
  kind: 'folder',
  encryptedName: 'enc-folder',
  decryptedName: 'Documentos',
  parentId: null,
  sizeBytes: 0,
};

const nestedFolderEntry: DriveEntry = {
  id: 13,
  kind: 'folder',
  encryptedName: 'enc-nested',
  decryptedName: 'Subpasta',
  parentId: 10,
  sizeBytes: 0,
};

const fileEntry: DriveEntry = {
  id: 11,
  kind: 'file',
  encryptedName: 'enc-file',
  decryptedName: 'relatorio.pdf',
  parentId: null,
  sizeBytes: 2048,
  mimeType: 'application/pdf',
  storageProvider: 'local',
};

const biggerFileEntry: DriveEntry = {
  id: 12,
  kind: 'file',
  encryptedName: 'enc-big',
  decryptedName: 'relatorio-grande.pdf',
  parentId: null,
  sizeBytes: 8192,
  mimeType: 'application/pdf',
  storageProvider: 'local',
};

const hiddenFileEntry: DriveEntry = {
  ...biggerFileEntry,
  id: 14,
  decryptedName: 'relatorio-oculto.pdf',
  isHidden: true,
};

const gdriveFileEntry: DriveEntry = {
  ...fileEntry,
  id: 15,
  decryptedName: 'remoto.pdf',
  storageProvider: 'google_drive',
};

const localTarget: StorageTarget = {
  key: 'local',
  provider: 'local',
  label: 'Servidor Local',
  externalStorageId: null,
  usedBytes: 1024,
  maxBytes: 10000,
  availableBytes: 8976,
  nanikaUsedBytes: 1024,
  status: 'ready',
};

const gdriveTarget: StorageTarget = {
  key: 'gdrive-1',
  provider: 'google_drive',
  label: 'Google Drive',
  externalStorageId: 1,
  usedBytes: 100,
  maxBytes: 5000,
  availableBytes: 4900,
  nanikaUsedBytes: 100,
  status: 'ready',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('VaultHomePage.vue', () => {
  let router: ReturnType<typeof createRouter>;
  const isUnlockedState = ref(false);

  beforeEach(() => {
    authState.setUnauthenticated();
    authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);
    isUnlockedState.value = false;

    vi.spyOn(vaultSession, 'isUnlocked', 'get').mockReturnValue(readonly(isUnlockedState));

    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/drive/home', component: VaultHomePage },
        { path: '/login', component: { template: '<div>Login</div>' } },
      ],
    });
  });

  describe('Unlocked state', () => {
    beforeEach(() => {
      isUnlockedState.value = true;
    });

    it('opens change phrase modal, validates inputs, and calls changeSecurityPhrase', async () => {
      const changeSpy = vi.spyOn(vaultSession, 'changeSecurityPhrase').mockResolvedValue();
      const downloadSpy = vi
        .spyOn(recoveryFileModule, 'downloadSecurityPhraseRecoveryFile')
        .mockImplementation(() => {});

      router.push('/drive/home');
      await router.isReady();

      const wrapper = mount(VaultHomePage, {
        global: { plugins: [router] },
      });

      await wrapper.find('.avatar-btn').trigger('click');
      await wrapper.find('.profile-manage-account-btn').trigger('click');
      await vi.waitFor(() => expect(wrapper.find('.settings-modal').exists()).toBe(true));

      const submitBtn = wrapper.find('#change-phrase-submit-btn');
      expect(submitBtn.attributes('disabled')).toBeUndefined();

      await wrapper.find('#old-phrase').setValue('OldPhrase123!');
      await wrapper.find('#new-phrase').setValue('NewPhrase456!');
      await wrapper.find('#confirm-new-phrase').setValue('NewPhrase456!');
      expect(submitBtn.attributes('disabled')).toBeUndefined();

      await wrapper.find('.settings-modal form').trigger('submit');
      await flushPromises();

      expect(changeSpy).toHaveBeenCalledWith('OldPhrase123!', 'NewPhrase456!');
      expect(downloadSpy).toHaveBeenCalledWith(
        'NewPhrase456!',
        expect.objectContaining({
          email: 'alice@nanika.test',
        }),
      );
      expect(wrapper.text()).toContain('Frase de segurança alterada com sucesso!');
      expect(wrapper.text()).toContain('anterior não é mais válido');

      // Sensitive fields cleared
      expect(
        (wrapper.find('#old-phrase').element as HTMLInputElement | undefined)?.value ?? '',
      ).toBe('');
      expect(
        (wrapper.find('#new-phrase').element as HTMLInputElement | undefined)?.value ?? '',
      ).toBe('');
    });

    it('handles recovery download failure after rotation by offering retry and continue options without repeating changeSecurityPhrase', async () => {
      const changeSpy = vi.spyOn(vaultSession, 'changeSecurityPhrase').mockResolvedValue();
      const downloadSpy = vi
        .spyOn(recoveryFileModule, 'downloadSecurityPhraseRecoveryFile')
        .mockImplementationOnce(() => {
          throw new Error('Sandbox blocked download');
        })
        .mockImplementationOnce(() => {});

      router.push('/drive/home');
      await router.isReady();

      const wrapper = mount(VaultHomePage, {
        global: { plugins: [router] },
      });

      await wrapper.find('.avatar-btn').trigger('click');
      await wrapper.find('.profile-manage-account-btn').trigger('click');
      await vi.waitFor(() => expect(wrapper.find('.settings-modal').exists()).toBe(true));
      await wrapper.find('#old-phrase').setValue('OldPhrase123!');
      await wrapper.find('#new-phrase').setValue('NewPhrase456!');
      await wrapper.find('#confirm-new-phrase').setValue('NewPhrase456!');
      await wrapper.find('.settings-modal form').trigger('submit');
      await flushPromises();

      expect(changeSpy).toHaveBeenCalledOnce();
      expect(downloadSpy).toHaveBeenCalledOnce();

      // Rotation succeeded but download failed: shows recovery warning
      expect(wrapper.text()).toContain('Não foi possível baixar');
      expect(wrapper.text()).toContain('anterior não é mais válido');
      expect(wrapper.find('#retry-recovery-btn').exists()).toBe(true);
      expect(wrapper.find('#continue-without-recovery-btn').exists()).toBe(true);

      // Clicking retry calls download again without invoking changeSecurityPhrase again
      await wrapper.find('#retry-recovery-btn').trigger('click');
      await flushPromises();

      expect(downloadSpy).toHaveBeenCalledTimes(2);
      expect(changeSpy).toHaveBeenCalledOnce(); // NEVER repeated!
      expect(wrapper.text()).toContain('sucesso');
    });

    it('allows continuing without recovery download when download fails and frees closing', async () => {
      const changeSpy = vi.spyOn(vaultSession, 'changeSecurityPhrase').mockResolvedValue();
      const lockSpy = vi.spyOn(vaultSession, 'lockVault');
      const unlockSpy = vi.spyOn(vaultSession, 'unlockVault');
      vi.spyOn(recoveryFileModule, 'downloadSecurityPhraseRecoveryFile').mockImplementation(() => {
        throw new Error('Disk full');
      });

      router.push('/drive/home');
      await router.isReady();

      const wrapper = mount(VaultHomePage, {
        global: { plugins: [router] },
      });

      await wrapper.find('.avatar-btn').trigger('click');
      await wrapper.find('.profile-manage-account-btn').trigger('click');
      await vi.waitFor(() => expect(wrapper.find('.settings-modal').exists()).toBe(true));
      await wrapper.find('#old-phrase').setValue('OldPhrase123!');
      await wrapper.find('#new-phrase').setValue('NewPhrase456!');
      await wrapper.find('#confirm-new-phrase').setValue('NewPhrase456!');
      await wrapper.find('.settings-modal form').trigger('submit');
      await flushPromises();

      expect(wrapper.find('#continue-without-recovery-btn').exists()).toBe(true);

      // Controls initially disabled while recovery pending
      expect(wrapper.find('.close-btn').attributes('disabled')).toBeDefined();

      await wrapper.find('#continue-without-recovery-btn').trigger('click');
      await flushPromises();

      expect(wrapper.find('.recovery-warning-box').exists()).toBe(false);
      expect(changeSpy).toHaveBeenCalledOnce();

      // Modal can now be closed normally
      expect(wrapper.find('.close-btn').attributes('disabled')).toBeUndefined();
      await wrapper.find('.modal-footer .btn-primary').trigger('click');
      await flushPromises();
      expect(wrapper.find('.settings-modal').exists()).toBe(false);

      expect(lockSpy).not.toHaveBeenCalled();
      expect(unlockSpy).not.toHaveBeenCalled();
    });

    it('blocks closing the modal via X, Cancelar, backdrop, or Escape while recovery download is pending and allows closing after continuing or retrying', async () => {
      const changeSpy = vi.spyOn(vaultSession, 'changeSecurityPhrase').mockResolvedValue();
      const lockSpy = vi.spyOn(vaultSession, 'lockVault');
      const unlockSpy = vi.spyOn(vaultSession, 'unlockVault');
      let shouldFailDownload = true;
      const downloadSpy = vi
        .spyOn(recoveryFileModule, 'downloadSecurityPhraseRecoveryFile')
        .mockImplementation(() => {
          if (shouldFailDownload) {
            throw new Error('Download blocked');
          }
        });

      router.push('/drive/home');
      await router.isReady();

      const wrapper = mount(VaultHomePage, {
        global: { plugins: [router] },
      });

      await wrapper.find('.avatar-btn').trigger('click');
      await wrapper.find('.profile-manage-account-btn').trigger('click');
      await vi.waitFor(() => expect(wrapper.find('.settings-modal').exists()).toBe(true));
      await wrapper.find('#old-phrase').setValue('OldPhrase123!');
      await wrapper.find('#new-phrase').setValue('NewPhrase456!');
      await wrapper.find('#confirm-new-phrase').setValue('NewPhrase456!');
      await wrapper.find('.settings-modal form').trigger('submit');
      await flushPromises();

      // Rotation succeeded, download failed: recovery is pending
      expect(wrapper.find('.recovery-warning-box').exists()).toBe(true);

      const closeBtn = wrapper.find('.close-btn');
      const cancelBtn = wrapper.find('.modal-footer .btn-primary');

      // 1. Controls are visually disabled
      expect(closeBtn.attributes('disabled')).toBeDefined();
      expect(cancelBtn.attributes('disabled')).toBeDefined();

      // 2. Triggering close button does not close modal
      await closeBtn.trigger('click');
      expect(wrapper.find('.settings-modal').exists()).toBe(true);

      // 3. Triggering cancel button does not close modal
      await cancelBtn.trigger('click');
      expect(wrapper.find('.settings-modal').exists()).toBe(true);

      // 4. Triggering backdrop does not close modal
      await wrapper.find('.modal-backdrop').trigger('click');
      expect(wrapper.find('.settings-modal').exists()).toBe(true);

      // 5. Triggering Escape key does not close modal
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await flushPromises();
      expect(wrapper.find('.settings-modal').exists()).toBe(true);

      // 6. Retry recovery succeeds
      shouldFailDownload = false;
      await wrapper.find('#retry-recovery-btn').trigger('click');
      await flushPromises();

      expect(downloadSpy).toHaveBeenCalledTimes(2);
      expect(changeSpy).toHaveBeenCalledOnce();
      expect(wrapper.find('.recovery-warning-box').exists()).toBe(false);
      expect(wrapper.text()).toContain('sucesso');

      // 7. Modal can now be closed normally via Fechar / close-btn
      expect(closeBtn.attributes('disabled')).toBeUndefined();
      await closeBtn.trigger('click');
      await flushPromises();
      expect(wrapper.find('.settings-modal').exists()).toBe(false);

      // 8. Invariants: no extra rotation, lock, or unlock calls
      expect(changeSpy).toHaveBeenCalledOnce();
      expect(lockSpy).not.toHaveBeenCalled();
      expect(unlockSpy).not.toHaveBeenCalled();
    });

    it('blocks closing the modal while changeSecurityPhrase is in flight', async () => {
      let resolveChange: () => void = () => {};
      vi.spyOn(vaultSession, 'changeSecurityPhrase').mockReturnValue(
        new Promise((resolve) => {
          resolveChange = resolve;
        }),
      );
      vi.spyOn(recoveryFileModule, 'downloadSecurityPhraseRecoveryFile').mockImplementation(
        () => {},
      );

      router.push('/drive/home');
      await router.isReady();

      const wrapper = mount(VaultHomePage, {
        global: { plugins: [router] },
      });

      await wrapper.find('.avatar-btn').trigger('click');
      await wrapper.find('.profile-manage-account-btn').trigger('click');
      await vi.waitFor(() => expect(wrapper.find('.settings-modal').exists()).toBe(true));

      await wrapper.find('#old-phrase').setValue('OldPhrase123!');
      await wrapper.find('#new-phrase').setValue('NewPhrase456!');
      await wrapper.find('#confirm-new-phrase').setValue('NewPhrase456!');
      await wrapper.find('.settings-modal form').trigger('submit');

      // Now rotation is in progress
      const closeBtn = wrapper.find('.close-btn');
      expect(closeBtn.attributes('disabled')).toBeDefined();

      // Trigger close attempts
      await closeBtn.trigger('click');
      expect(wrapper.find('.settings-modal').exists()).toBe(true);

      await wrapper.find('.modal-backdrop').trigger('click');
      expect(wrapper.find('.settings-modal').exists()).toBe(true);

      // Escape key
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await flushPromises();
      expect(wrapper.find('.settings-modal').exists()).toBe(true);

      // Finish rotation
      resolveChange();
      await flushPromises();

      expect(wrapper.text()).toContain('Frase de segurança alterada com sucesso!');
    });
  });
});

describe('VaultHomePage explorer interactions', () => {
  let router: ReturnType<typeof createRouter>;
  let unlocked: Ref<boolean>;
  const mountedWrappers: VueWrapper[] = [];
  let pendingUploads: Array<{
    id: number;
    encrypted_name: string;
    folder_id?: number | null;
    total_chunks: number;
    uploaded_chunks_count: number;
    storage_provider?: 'local' | 'google_drive';
  }> = [];
  const pageApi = {
    get: vi.fn(),
    post: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
    delete: vi.fn().mockResolvedValue({}),
    request: vi.fn().mockResolvedValue({}),
  };

  function resetDriveState(): void {
    // This fixture installs a complete in-memory catalog with loadTree mocked.
    if (driveState.catalogComplete) driveState.catalogComplete.value = true;
    if (driveState.catalogProgress) driveState.catalogProgress.value = null;
    driveState.entries.value = [
      folderEntry,
      nestedFolderEntry,
      fileEntry,
      biggerFileEntry,
      hiddenFileEntry,
      gdriveFileEntry,
    ];
    driveState.currentFolderId.value = null;
    driveState.selectedKeys.value = new Set();
    driveState.displayMode.value = 'grid';
    driveState.sortColumn.value = 'name';
    driveState.sortDirection.value = 'asc';
    driveState.foldersMode.value = 'mixed';
    driveState.searchQuery.value = '';
    driveState.viewMode.value = 'drive';
    driveState.detailsPaneOpen.value = false;
    driveState.trashEntries.value = [];
    driveState.trashRetentionDays.value = 30;
    driveState.storageTargets.value = [localTarget, gdriveTarget];
    driveState.linkedAccounts.value = [];
    driveState.storageProvider.value = 'local';
    driveState.quota.value = {
      usedBytes: 1024,
      maxBytes: 10 * 1024 * 1024,
      usedFiles: 1,
      maxFiles: 100000,
      gdriveUsedBytes: 0,
      gdriveMaxBytes: 0,
    };
    driveState.pinnedFolderIds.value = [];
    driveState.pinnedFoldersLoading.value = false;
    driveState.pinnedFoldersError.value = null;
  }

  beforeEach(async () => {
    appConfig.pubshareEnabled = true;
    vi.restoreAllMocks();
    authState.setUnauthenticated();
    authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);
    unlocked = ref(true);
    vi.spyOn(vaultSession, 'isUnlocked', 'get').mockReturnValue(readonly(unlocked));
    vi.spyOn(vaultSession, 'lockVault').mockImplementation(() => {
      unlocked.value = false;
    });
    vi.spyOn(vaultSession, 'encryptMetadataName').mockResolvedValue('encrypted-name');
    vi.spyOn(vaultSession, 'decryptMetadataName').mockResolvedValue('arquivo.iso');
    vi.spyOn(vaultSession, 'changeSecurityPhrase').mockResolvedValue();
    vi.spyOn(recoveryFileModule, 'downloadSecurityPhraseRecoveryFile').mockImplementation(() => {});
    vi.spyOn(authSession, 'consumeTransientLogoutWarning').mockReturnValue(null);
    vi.spyOn(authSession, 'getSessions').mockResolvedValue([]);
    vi.spyOn(authSession, 'setTransientLogoutWarning').mockImplementation(() => {});
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    resetDriveState();
    pendingUploads = [];
    pageApi.get.mockReset();
    pageApi.get.mockImplementation(async (url: string) => {
      if (url === '/pending-uploads?limit=200&offset=0')
        return { pending_uploads: pendingUploads, has_more: false };
      if (url === '/pubshare/config') {
        return {
          enabled: true,
          capacity_bytes: 1024 * 1024,
          used_bytes: 0,
          available_bytes: 1024 * 1024,
          max_file_bytes: 1024 * 1024,
          chunk_size: 4096,
          retention_days: 30,
          is_admin: true,
        };
      }
      if (url.startsWith('/pubshare/items?'))
        return { items: [], breadcrumbs: [], has_more: false, has_other_folders: false };
      return [];
    });
    vi.spyOn(kasumiApi, 'getConfig').mockResolvedValue({
      enabled: true,
      configured: true,
      service_account_email: 'sa@nanika.test',
    });
    vi.spyOn(kasumiApi, 'listVaults').mockResolvedValue([]);
    pageApi.post.mockClear();
    pageApi.put.mockClear();
    pageApi.delete.mockClear();
    vi.spyOn(authSession, 'getApiClient').mockReturnValue(pageApi as never);

    vi.spyOn(driveState, 'loadTree').mockResolvedValue();
    vi.spyOn(driveState, 'loadQuota').mockResolvedValue();
    vi.spyOn(driveState, 'loadStorageTargets').mockResolvedValue();
    vi.spyOn(driveState, 'loadPinnedFolders').mockResolvedValue();
    vi.spyOn(driveState, 'loadLinkedAccounts').mockResolvedValue();
    vi.spyOn(driveState, 'loadTrash').mockResolvedValue();
    vi.spyOn(driveState, 'loadTrashRetention').mockResolvedValue();
    vi.spyOn(driveState, 'setTrashRetention').mockResolvedValue();
    vi.spyOn(driveState, 'setViewMode').mockImplementation(async (mode) => {
      driveState.viewMode.value = mode;
    });
    vi.spyOn(driveState, 'navigateTo').mockImplementation(async (folderId) => {
      driveState.currentFolderId.value = folderId;
    });
    vi.spyOn(driveState, 'navigateUp').mockResolvedValue();
    vi.spyOn(driveState, 'goBack').mockResolvedValue();
    vi.spyOn(driveState, 'goForward').mockResolvedValue();
    vi.spyOn(driveState, 'resetToRoot').mockImplementation(() => {
      driveState.currentFolderId.value = null;
      driveState.selectedKeys.value = new Set();
    });
    vi.spyOn(driveState, 'clearSelection').mockImplementation(() => {
      driveState.selectedKeys.value = new Set();
    });
    vi.spyOn(driveState, 'createFolder').mockResolvedValue(900);
    vi.spyOn(driveState, 'updateFolderProperties').mockResolvedValue();
    vi.spyOn(driveState, 'renameEntry').mockResolvedValue();
    vi.spyOn(driveState, 'renameEntries').mockResolvedValue();
    vi.spyOn(driveState, 'moveEntries').mockResolvedValue();
    vi.spyOn(driveState, 'trashEntry').mockResolvedValue();
    vi.spyOn(driveState, 'trashSelectedEntries').mockResolvedValue();
    vi.spyOn(driveState, 'restoreEntry').mockResolvedValue();
    vi.spyOn(driveState, 'restoreEntries').mockResolvedValue();
    vi.spyOn(driveState, 'permanentDeleteEntry').mockResolvedValue();
    vi.spyOn(driveState, 'permanentDeleteEntries').mockResolvedValue();
    vi.spyOn(driveState, 'emptyTrash').mockResolvedValue();
    vi.spyOn(driveState, 'setStorageProvider').mockImplementation((provider) => {
      driveState.storageProvider.value = provider;
    });
    vi.spyOn(driveState, 'linkGoogleDrive').mockResolvedValue();
    vi.spyOn(driveState, 'unlinkGoogleAccount').mockResolvedValue();
    vi.spyOn(driveApi, 'createFolder').mockResolvedValue({ id: 950 });
    vi.spyOn(driveApi, 'fetchStorageTargets').mockResolvedValue([]);

    transferMocks.downloadEntry.mockReset().mockResolvedValue(undefined);
    transferMocks.cancelPendingUpload.mockReset().mockResolvedValue(undefined);
    transferMocks.downloadFolder.mockReset().mockResolvedValue(undefined);
    transferMocks.downloadSelection.mockReset().mockResolvedValue(undefined);
    transferMocks.uploadFile.mockReset().mockResolvedValue(undefined);
    transferMocks.resumeUploadFile.mockReset().mockResolvedValue(undefined);

    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/drive/home', component: VaultHomePage },
        { path: '/drive/home/:folderId', component: VaultHomePage },
        { path: '/drive/computer/:targetKey?/:folderId?', component: VaultHomePage },
        { path: '/drive/trash', component: VaultHomePage },
        { path: '/drive/pubshare/:publicId?', component: VaultHomePage },
        { path: '/drive/pubshare/folder/:publicId', component: VaultHomePage },
        { path: '/login', component: { template: '<div>Login</div>' } },
      ],
    });
    await router.push('/drive/home');
    await router.isReady();
  });

  afterEach(() => {
    mountedWrappers.length = 0;
  });

  async function mountPage(path = '/drive/home', attachTo?: HTMLElement) {
    if (path !== '/drive/home') {
      await router.push(path);
      await router.isReady();
    }
    const wrapper = mount(VaultHomePage, { attachTo, global: { plugins: [router] } });
    mountedWrappers.push(wrapper);
    await flushPromises();
    await nextTick();
    return wrapper;
  }

  function shell(wrapper: VueWrapper) {
    return wrapper.findComponent(DriveShell);
  }

  function fileList(wrapper: VueWrapper) {
    return wrapper.findComponent(DriveFileList);
  }

  async function openSettings(wrapper: VueWrapper) {
    await wrapper.find('.avatar-btn').trigger('click');
    await nextTick();
    await wrapper.find('.profile-manage-account-btn').trigger('click');
    await flushPromises();
  }

  function buttonWithTitle(wrapper: VueWrapper, title: string) {
    const button = wrapper.findAll('button').find((item) => item.attributes('title') === title);
    if (!button) throw new Error(`button with title ${title} not found`);
    return button;
  }

  describe('shell, theme and settings', () => {
    it.each(['Configurações do Drive', 'Desbloquear Drive'])(
      'cycles focus in %s and returns it to the toolbar on Escape',
      async (name) => {
        const settings = name === 'Configurações do Drive';
        unlocked.value = settings;
        const wrapper = await mountPage('/drive/home', document.body);
        const opener = wrapper.get(settings ? '.avatar-btn' : '[aria-label="Desbloquear"]');
        if (settings) await openSettings(wrapper);
        else await opener.trigger('click');

        const dialog = wrapper.get(`[role="dialog"][aria-label="${name}"]`);
        const first = dialog.get<HTMLButtonElement>('.close-btn');
        const cancel = dialog.find('.cancel-btn, .unlock-cancel-btn');
        const last = cancel.exists() ? cancel : dialog.findAll('button').at(-1)!;
        expect(document.activeElement).toBe(
          settings ? first.element : dialog.get('#phrase').element,
        );
        first.element.focus();
        await first.trigger('keydown', { key: 'Tab', shiftKey: true });
        expect(document.activeElement).toBe(last.element);
        await last.trigger('keydown', { key: 'Tab' });
        expect(document.activeElement).toBe(first.element);
        await first.trigger('keydown', { key: 'Escape' });
        await flushPromises();
        expect(wrapper.find(`[aria-label="${name}"]`).exists()).toBe(false);
        expect(document.activeElement).toBe(opener.element);
      },
    );
    it.each(['storage-move', 'bulk-move', 'bulk-rename'] as const)(
      'keeps focus in the %s dialog and restores the originating control',
      async (event) => {
        const wrapper = await mountPage('/drive/home', document.body);
        const opener = wrapper.get<HTMLElement>('.avatar-btn');
        opener.element.focus();
        const list = fileList(wrapper);
        if (event === 'storage-move') list.vm.$emit(event, fileEntry, opener.element);
        else list.vm.$emit(event, [fileEntry, folderEntry], opener.element);
        await flushPromises();
        const dialog = wrapper.get('[role="dialog"][aria-modal="true"]');
        const first = dialog.findAll<HTMLElement>('button:not([disabled]), input').at(0)!;
        const last = dialog.findAll<HTMLElement>('button:not([disabled]), input').at(-1)!;
        const initial =
          event === 'bulk-rename'
            ? dialog.get('input').element
            : event === 'storage-move'
              ? dialog.get('[role="radio"]:not([disabled])').element
              : first.element;
        expect(document.activeElement).toBe(initial);
        expect(opener.element.closest('[inert]')).not.toBeNull();

        first.element.focus();
        await first.trigger('keydown', { key: 'Tab', shiftKey: true });
        expect(document.activeElement).toBe(last.element);
        await last.trigger('keydown', { key: 'Tab' });
        expect(document.activeElement).toBe(first.element);
        await first.trigger('keydown', { key: 'Escape' });
        await flushPromises();
        expect(wrapper.find('[role="dialog"][aria-modal="true"]').exists()).toBe(false);
        expect(opener.element.closest('[inert]')).toBeNull();
        expect(document.activeElement).toBe(opener.element);
      },
    );

    it('locks the vault and closes open dialogs from the shell lock action', async () => {
      const wrapper = await mountPage();
      await openSettings(wrapper);
      expect(wrapper.find('.settings-modal').exists()).toBe(true);

      shell(wrapper).vm.$emit('lock');
      await flushPromises();

      expect(vaultSession.lockVault).toHaveBeenCalled();
      expect(wrapper.find('.settings-modal').exists()).toBe(false);
      expect(wrapper.find('[aria-label="Desbloquear"]').exists()).toBe(true);
    });

    it('locks the Kasumi session even after leaving its workspace', async () => {
      if (!appConfig.capabilities.kasumiVaultViewer) return;
      const lockKasumi = vi.spyOn(kasumiVaultSession, 'lock');
      const wrapper = await mountPage();
      shell(wrapper).vm.$emit('view-change', 'kasumi');
      await flushPromises();
      shell(wrapper).vm.$emit('view-change', 'drive');
      await flushPromises();
      shell(wrapper).vm.$emit('lock');
      await vi.waitFor(() => expect(lockKasumi).toHaveBeenCalled());
    });

    it('opens the unlock modal, cancels it and reports generic unlock failures', async () => {
      unlocked.value = false;
      vi.spyOn(vaultSession, 'unlockVault').mockRejectedValue(new Error('network down'));
      const wrapper = await mountPage();

      await wrapper.find('[aria-label="Desbloquear"]').trigger('click');
      expect(wrapper.find('#phrase').exists()).toBe(true);
      await wrapper.find('.modal-content .unlock-cancel-btn').trigger('click');
      expect(wrapper.find('#phrase').exists()).toBe(false);

      await wrapper.find('[aria-label="Desbloquear"]').trigger('click');
      await wrapper.find('#phrase').setValue('any-phrase');
      await wrapper.find('.modal-content form').trigger('submit');
      await flushPromises();
      expect(wrapper.text()).toContain('Falha ao desbloquear o cofre');
    });

    it('reloads drive data after a successful unlock', async () => {
      unlocked.value = false;
      vi.spyOn(vaultSession, 'unlockVault').mockImplementation(async () => {
        unlocked.value = true;
      });
      const wrapper = await mountPage();
      const loadTree = vi.mocked(driveState.loadTree);

      await wrapper.find('[aria-label="Desbloquear"]').trigger('click');
      await wrapper.find('#phrase').setValue('SecretPhrase123!');
      await wrapper.find('.modal-content form').trigger('submit');
      await flushPromises();

      expect(loadTree.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(wrapper.find('[aria-label="Trancar Drive"]').exists()).toBe(true);
    });

    it('shows only the original unlock spinner while asynchronous preparation is pending', async () => {
      unlocked.value = false;
      vi.spyOn(vaultSession, 'unlockVault').mockImplementation(async () => {
        unlocked.value = true;
      });
      const wrapper = await mountPage();
      let finishCatalog!: () => void;
      vi.mocked(driveState.loadTree).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishCatalog = resolve;
          }),
      );
      await wrapper.find('[aria-label="Desbloquear"]').trigger('click');
      await wrapper.find('#phrase').setValue('SecretPhrase123!');
      vi.useFakeTimers();
      try {
        await wrapper.find('.modal-content form').trigger('submit');
        await vi.advanceTimersByTimeAsync(2500);
        expect(wrapper.find('.unlock-btn .spinner-small').isVisible()).toBe(true);

        finishCatalog();
        await vi.advanceTimersByTimeAsync(0);
        expect(wrapper.find('.modal-content').exists()).toBe(false);
      } finally {
        finishCatalog?.();
        vi.useRealTimers();
      }
    });

    it('opens the command palette with Ctrl+K and runs the new folder command', async () => {
      const wrapper = await mountPage();

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
      await nextTick();
      expect(wrapper.find('.palette-backdrop').exists()).toBe(true);

      const newFolder = wrapper
        .findAll('.palette-item')
        .find((item) => item.text().includes('Nova pasta'));
      expect(newFolder).toBeTruthy();
      await newFolder!.trigger('click');
      await nextTick();
      expect(wrapper.find('.dialog-title').text()).toBe('Nova pasta');

      await wrapper.find('.dialog-input').setValue('Projetos');
      await wrapper.find('.dialog-actions .confirm-btn').trigger('click');
      await flushPromises();
      expect(driveState.createFolder).toHaveBeenCalledWith('Projetos');
      expect(wrapper.find('.dialog-card').exists()).toBe(false);
    });

    it('handles keyboard shortcuts for new folder, uploads and the shortcuts dialog', async () => {
      const wrapper = await mountPage();

      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, shiftKey: true }),
      );
      await nextTick();
      expect(wrapper.find('.dialog-title').text()).toBe('Nova pasta');
      await wrapper.find('.dialog-actions .cancel-btn').trigger('click');

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'u', ctrlKey: true }));
      await nextTick();
      expect(wrapper.find('[data-testid="upload-input"]').exists()).toBe(true);

      window.dispatchEvent(new KeyboardEvent('keydown', { key: '?' }));
      await nextTick();
      expect(wrapper.find('.shortcuts-backdrop').exists()).toBe(true);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await nextTick();
      expect(wrapper.find('.shortcuts-backdrop').exists()).toBe(false);
    });

    it('edits the profile name and surfaces validation and API errors', async () => {
      const updateProfile = vi
        .spyOn(authSession, 'updateProfile')
        .mockResolvedValue({ full_name: 'Alice Nova', avatar_url: 'avatar.png' });
      const wrapper = await mountPage();

      await wrapper.find('.avatar-btn').trigger('click');
      await wrapper.find('.edit-name-btn').trigger('click');
      expect(wrapper.find('.dialog-title').text()).toBe('Editar Nome');

      const input = wrapper.find('.dialog-card .dialog-input');
      await input.setValue('');
      await input.trigger('keyup.enter');
      await nextTick();
      expect(wrapper.find('.dialog-card .error-msg').text()).toBe('Informe um nome.');

      await input.setValue('Alice Nova');
      await wrapper.find('.dialog-card .confirm-btn').trigger('click');
      await flushPromises();

      expect(updateProfile).toHaveBeenCalledWith('Alice Nova', '');
      expect(authState.user.value?.name).toBe('Alice Nova');
      expect(wrapper.find('.dialog-card').exists()).toBe(false);

      updateProfile.mockRejectedValueOnce({ data: { error: 'Nome já utilizado' } });
      await wrapper.find('.edit-name-btn').trigger('click');
      await wrapper.find('.dialog-card .dialog-input').setValue('Outro Nome');
      await wrapper.find('.dialog-card .confirm-btn').trigger('click');
      await flushPromises();
      expect(wrapper.find('.dialog-card .error-msg').text()).toBe('Nome já utilizado');
    });

    it('switches the storage provider and manages linked Google accounts', async () => {
      const wrapper = await mountPage();
      driveState.linkedAccounts.value = [
        {
          id: 7,
          accountEmail: 'gdrive@nanika.test',
          accountPicture: '',
          rootFolderId: 'root-7',
          status: 'ready',
        },
      ];
      await openSettings(wrapper);

      const googleSwitch = wrapper
        .findAll('.switch-option')
        .find((item) => item.text().includes('Google Drive'));
      await googleSwitch!.trigger('click');
      expect(driveState.setStorageProvider).toHaveBeenCalledWith('google_drive');
      expect(wrapper.text()).toContain('gdrive@nanika.test');

      const linkButton = wrapper
        .findAll('button')
        .find((item) => item.text().includes('Vincular outra conta Google'));
      await linkButton!.trigger('click');
      expect(driveState.linkGoogleDrive).toHaveBeenCalled();

      await wrapper.find('.unlink-btn-item').trigger('click');
      expect(wrapper.text()).toContain('Desvincular conta?');
      await wrapper.find('.dialog-actions .confirm-pill-btn').trigger('click');
      await flushPromises();
      expect(driveState.unlinkGoogleAccount).toHaveBeenCalledWith(7, false);
      expect(wrapper.text()).not.toContain('Desvincular conta?');
    });

    it('requires a forced unlink when external cleanup is pending', async () => {
      const unlink = vi
        .spyOn(driveState, 'unlinkGoogleAccount')
        .mockRejectedValueOnce({ data: { error_code: 'ACCOUNT_HAS_PENDING_CLEANUP' } })
        .mockResolvedValueOnce();
      const wrapper = await mountPage();
      driveState.linkedAccounts.value = [
        {
          id: 8,
          accountEmail: 'cleanup@nanika.test',
          accountPicture: '',
          rootFolderId: 'root-8',
          status: 'ready',
        },
      ];
      await openSettings(wrapper);
      await wrapper
        .findAll('.switch-option')
        .find((item) => item.text().includes('Google Drive'))!
        .trigger('click');

      await wrapper.find('.unlink-btn-item').trigger('click');
      await wrapper.find('.dialog-actions .confirm-pill-btn').trigger('click');
      await flushPromises();

      expect(unlink).toHaveBeenCalledTimes(1);
      expect(wrapper.text()).toContain('Limpeza externa pendente');
      await wrapper.find('.dialog-actions .confirm-pill-btn').trigger('click');
      await flushPromises();
      expect(unlink).toHaveBeenLastCalledWith(8, true);
      expect(wrapper.text()).not.toContain('Limpeza externa pendente');
    });

    it('maps unlink errors and saves trash retention settings', async () => {
      const unlink = vi
        .spyOn(driveState, 'unlinkGoogleAccount')
        .mockRejectedValueOnce({ data: { error_code: 'ACCOUNT_HAS_ACTIVE_STORAGE_MOVES' } })
        .mockRejectedValueOnce({ data: { error_code: 'ACCOUNT_HAS_PENDING_UPLOADS' } })
        .mockRejectedValueOnce({ data: { error_code: 'UNKNOWN' } });
      const wrapper = await mountPage();
      driveState.linkedAccounts.value = [
        {
          id: 9,
          accountEmail: 'busy@nanika.test',
          accountPicture: '',
          rootFolderId: 'root-9',
          status: 'ready',
        },
      ];
      await openSettings(wrapper);
      await wrapper
        .findAll('.switch-option')
        .find((item) => item.text().includes('Google Drive'))!
        .trigger('click');

      await wrapper.find('.unlink-btn-item').trigger('click');
      await wrapper.find('.dialog-actions .confirm-pill-btn').trigger('click');
      await flushPromises();
      expect(wrapper.find('.dialog-error').text()).toContain(
        'transferências de armazenamento ativas',
      );

      await wrapper.find('.dialog-actions .confirm-pill-btn').trigger('click');
      await flushPromises();
      expect(wrapper.find('.dialog-error').text()).toContain('uploads pendentes');

      await wrapper.find('.dialog-actions .confirm-pill-btn').trigger('click');
      await flushPromises();
      expect(wrapper.find('.dialog-error').text()).toContain('Não foi possível desvincular');
      expect(unlink).toHaveBeenCalledTimes(3);

      await wrapper
        .find('.dialog-actions .btn-primary, .dialog-actions .dialog-btn')
        .trigger('click');
      const retention = wrapper.find('.trash-retention-select');
      await retention.setValue('7');
      expect(driveState.setTrashRetention).toHaveBeenCalledWith(7);

      vi.mocked(driveState.setTrashRetention).mockRejectedValueOnce(new Error('fail'));
      await retention.setValue('90');
      await flushPromises();
      expect(window.alert).toHaveBeenCalledWith('Não foi possível salvar a retenção da lixeira.');
    });

    it('logs out globally from settings and follows remote failure to /login', async () => {
      const logoutGlobal = vi
        .spyOn(authSession, 'logoutGlobal')
        .mockResolvedValueOnce({ success: false, error: 'offline' })
        .mockResolvedValueOnce({ success: true });
      const wrapper = await mountPage();
      await openSettings(wrapper);

      await wrapper.find('.logout-global-btn').trigger('click');
      expect(logoutGlobal).not.toHaveBeenCalled();
      await wrapper
        .get('[aria-label="Confirmar saída de todos os dispositivos"] .session-revoke')
        .trigger('click');
      expect(logoutGlobal).not.toHaveBeenCalled();
      await wrapper.find('.logout-global-btn').trigger('click');
      await wrapper
        .get('[aria-label="Confirmar saída de todos os dispositivos"] .logout-global-btn')
        .trigger('click');
      await flushPromises();
      expect(logoutGlobal).toHaveBeenCalledOnce();
      expect(router.currentRoute.value.path).toBe('/login');

      await router.push('/drive/home');
      await flushPromises();
      const second = await mountPage();
      await openSettings(second);
      await second.find('.logout-global-btn').trigger('click');
      await second
        .get('[aria-label="Confirmar saída de todos os dispositivos"] .logout-global-btn')
        .trigger('click');
      await flushPromises();
      expect(logoutGlobal).toHaveBeenCalledTimes(2);
      expect(router.currentRoute.value.path).toBe('/login');
    });

    it('validates phrase changes and maps security phrase errors', async () => {
      const change = vi.spyOn(vaultSession, 'changeSecurityPhrase').mockResolvedValue();
      const wrapper = await mountPage();
      await openSettings(wrapper);
      const form = wrapper.find('.settings-modal form');

      await form.trigger('submit');
      await flushPromises();
      expect(wrapper.find('.phrase-error').text()).toBe('Digite a frase de segurança atual.');

      await wrapper.find('#old-phrase').setValue('OldPhrase123!');
      await wrapper.find('#new-phrase').setValue('short');
      await wrapper.find('#confirm-new-phrase').setValue('short');
      await form.trigger('submit');
      await flushPromises();
      expect(wrapper.find('.phrase-error').text()).toContain('pelo menos 8 caracteres');

      await wrapper.find('#new-phrase').setValue('NewPhrase456!');
      await wrapper.find('#confirm-new-phrase').setValue('Different456!');
      await form.trigger('submit');
      await flushPromises();
      expect(wrapper.find('.phrase-error').text()).toContain('não coincide');

      await wrapper.find('#confirm-new-phrase').setValue('NewPhrase456!');
      change.mockRejectedValueOnce(new SecurityPhraseChangeError('CURRENT_PHRASE_INCORRECT'));
      await form.trigger('submit');
      await flushPromises();
      expect(wrapper.find('.phrase-error').text()).toBe('Frase atual incorreta.');

      change.mockRejectedValueOnce(new SecurityPhraseChangeError('SESSION_EXPIRED'));
      await form.trigger('submit');
      await flushPromises();
      expect(wrapper.find('.phrase-error').text()).toContain('Sessão expirada');

      change.mockRejectedValueOnce(new SecurityPhraseChangeError('VAULT_UPDATE_FAILED'));
      await form.trigger('submit');
      await flushPromises();
      expect(wrapper.find('.phrase-error').text()).toBe(
        'Não foi possível alterar a frase de segurança.',
      );

      change.mockRejectedValueOnce(new Error('boom'));
      await form.trigger('submit');
      await flushPromises();
      expect(wrapper.find('.phrase-error').text()).toBe('Erro ao alterar frase de segurança.');
    });
  });

  describe('folder and entry actions', () => {
    it('creates folders and validates names before calling the API', async () => {
      const create = vi.spyOn(driveState, 'createFolder').mockResolvedValue(42);
      const wrapper = await mountPage();

      shell(wrapper).vm.$emit('create-folder');
      await nextTick();
      expect(wrapper.find('.dialog-title').text()).toBe('Nova pasta');
      expect(wrapper.find('.dialog-actions .confirm-btn').attributes('disabled')).toBeDefined();

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await flushPromises();
      expect(wrapper.find('.error-msg').text()).toBe('Digite o nome da pasta.');

      await wrapper.find('.dialog-input').setValue('foo/bar');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await flushPromises();
      expect(wrapper.find('.error-msg').text()).toContain('não pode conter barras');

      await wrapper.find('.dialog-input').setValue('Projetos');
      await wrapper.find('.dialog-actions .confirm-btn').trigger('click');
      await flushPromises();
      expect(create).toHaveBeenCalledWith('Projetos');
      expect(wrapper.find('.dialog-card').exists()).toBe(false);

      create.mockRejectedValueOnce(new Error('Já existe uma pasta com esse nome.'));
      shell(wrapper).vm.$emit('create-folder');
      await nextTick();
      await wrapper.find('.dialog-input').setValue('Projetos');
      await wrapper.find('.dialog-actions .confirm-btn').trigger('click');
      await flushPromises();
      expect(wrapper.find('.error-msg').text()).toContain('Já existe uma pasta');
      expect(wrapper.find('.dialog-title').text()).toBe('Nova pasta');
    });

    it('opens folder properties modal to edit folder name, icon, and color', async () => {
      const updateProps = vi.spyOn(driveState, 'updateFolderProperties').mockResolvedValue();
      const folderWithIcon: DriveEntry = {
        ...folderEntry,
        folderIcon: 'folder-music:blue',
      };
      const wrapper = await mountPage();

      fileList(wrapper).vm.$emit('properties', folderWithIcon);
      await nextTick();

      expect(wrapper.find('.dialog-title').text()).toBe('Propriedades da pasta');
      expect(wrapper.find<HTMLInputElement>('.dialog-input').element.value).toBe('Documentos');
      expect(wrapper.find('.picker-preview-name').text()).toBe('Música · Blue');

      await wrapper.find('.dialog-input').setValue('Projetos Tech');
      const codeStyleBtn = wrapper
        .findAll('.picker-icon-tile')
        .find((btn) => btn.text().includes('Código'))!;
      await codeStyleBtn.trigger('click');
      await wrapper.get('.picker-color-swatch[aria-label="teal"]').trigger('click');
      expect(wrapper.find('.picker-preview-name').text()).toBe('Código · Teal');

      await wrapper.find('.dialog-actions .confirm-btn').trigger('click');
      await flushPromises();

      expect(updateProps).toHaveBeenCalledWith(folderWithIcon, 'Projetos Tech', 'folder-code:teal');
      expect(wrapper.find('.dialog-card').exists()).toBe(false);
    });

    it.each(['', '   '])('explains an empty rename and focuses the field (%j)', async (value) => {
      const rename = vi.mocked(driveState.renameEntry);
      const wrapper = await mountPage('/drive/home', document.body);
      fileList(wrapper).vm.$emit('rename', fileEntry);
      await nextTick();
      const input = wrapper.get<HTMLInputElement>('.dialog-input');
      await input.setValue(value);
      const confirm = wrapper.get<HTMLButtonElement>('.dialog-actions .confirm-btn');
      confirm.element.focus();
      await confirm.trigger('click');

      expect(wrapper.get('[role="alert"]').text()).toBe('Digite o novo nome.');
      expect(document.activeElement).toBe(input.element);
      expect(rename).not.toHaveBeenCalled();
    });

    it('renames an entry with validation and API errors', async () => {
      const rename = vi.spyOn(driveState, 'renameEntry').mockResolvedValue();
      const wrapper = await mountPage();

      fileList(wrapper).vm.$emit('rename', fileEntry);
      await nextTick();
      expect(wrapper.find('.dialog-title').text()).toBe('Renomear');
      expect(wrapper.find<HTMLInputElement>('.dialog-input').element.value).toBe('relatorio.pdf');

      await wrapper.find('.dialog-input').setValue('novo.pdf');
      await wrapper.find('.dialog-actions .confirm-btn').trigger('click');
      await flushPromises();
      expect(rename).toHaveBeenCalledWith(fileEntry, 'novo.pdf');
      expect(wrapper.find('.dialog-card').exists()).toBe(false);

      fileList(wrapper).vm.$emit('rename', fileEntry);
      await nextTick();
      await wrapper.find('.dialog-input').setValue('a/b.pdf');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await flushPromises();
      expect(wrapper.find('.error-msg').text()).toContain('não pode conter barras');

      rename.mockRejectedValueOnce(new Error('Falha ao renomear'));
      await wrapper.find('.dialog-input').setValue('novo.pdf');
      await wrapper.find('.dialog-actions .confirm-btn').trigger('click');
      await flushPromises();
      expect(wrapper.find('.error-msg').text()).toBe('Falha ao renomear');
    });

    it('moves an entry to the trash and allows undo', async () => {
      const trash = vi.spyOn(driveState, 'trashEntry').mockResolvedValue();
      const restore = vi.spyOn(driveState, 'restoreEntry').mockResolvedValue();
      const wrapper = await mountPage();

      fileList(wrapper).vm.$emit('trash', fileEntry);
      await nextTick();
      expect(wrapper.find('.dialog-title').text()).toBe('Mover para a lixeira?');
      expect(wrapper.text()).toContain('Tem certeza de que deseja mover "relatorio.pdf"');

      await wrapper.find('.dialog-actions .confirm-btn').trigger('click');
      await flushPromises();
      expect(trash).toHaveBeenCalledWith(fileEntry);
      expect(wrapper.find('.trash-undo-toast').text()).toContain('Item movido para a lixeira.');

      await wrapper.find('.trash-undo-toast button').trigger('click');
      await flushPromises();
      expect(restore).toHaveBeenCalledWith(fileEntry);
      expect(wrapper.find('.trash-undo-toast').exists()).toBe(false);
    });

    it('dismisses Undo when the same item is restored through the trash menu', async () => {
      const wrapper = await mountPage();
      fileList(wrapper).vm.$emit('trash', fileEntry);
      await nextTick();
      await wrapper.get('.dialog-actions .confirm-btn').trigger('click');
      await flushPromises();
      expect(wrapper.find('.trash-undo-toast').exists()).toBe(true);

      fileList(wrapper).vm.$emit('restore', fileEntry);
      await flushPromises();
      expect(wrapper.find('.trash-undo-toast').exists()).toBe(false);
    });

    it('permanently deletes an entry after confirmation', async () => {
      const permanent = vi.spyOn(driveState, 'permanentDeleteEntry').mockResolvedValue();
      const wrapper = await mountPage();

      fileList(wrapper).vm.$emit('permanent-delete', fileEntry);
      await nextTick();
      expect(wrapper.find('.dialog-title').text()).toBe('Excluir permanentemente?');
      expect(wrapper.find('.dialog-card').classes()).toContain('danger-card');

      await wrapper.find('.dialog-actions .confirm-pill-btn').trigger('click');
      await flushPromises();
      expect(permanent).toHaveBeenCalledWith(fileEntry);
      expect(wrapper.find('.dialog-card').exists()).toBe(false);
    });

    it('bulk trashes, permanently deletes and reports failures', async () => {
      const trash = vi.spyOn(driveState, 'trashSelectedEntries').mockResolvedValue();
      const permanent = vi.spyOn(driveState, 'permanentDeleteEntries').mockResolvedValue();
      const wrapper = await mountPage();

      fileList(wrapper).vm.$emit('bulk-trash', [fileEntry, biggerFileEntry]);
      await nextTick();
      expect(wrapper.text()).toContain('2 itens selecionados');
      expect(trash).not.toHaveBeenCalled();
      await wrapper.find('.dialog-actions .confirm-btn').trigger('click');
      await flushPromises();
      expect(trash).toHaveBeenCalledWith([fileEntry, biggerFileEntry]);
      expect(driveState.clearSelection).toHaveBeenCalled();

      fileList(wrapper).vm.$emit('bulk-permanent-delete', [fileEntry]);
      await nextTick();
      expect(wrapper.text()).toContain('excluir permanentemente o item selecionado');
      await wrapper.find('.dialog-actions .confirm-pill-btn').trigger('click');
      await flushPromises();
      expect(permanent).toHaveBeenCalledWith([fileEntry]);

      trash.mockRejectedValueOnce(new Error('Falha em lote'));
      fileList(wrapper).vm.$emit('bulk-trash', [fileEntry]);
      await nextTick();
      await wrapper.find('.dialog-actions .confirm-btn').trigger('click');
      await flushPromises();
      expect(wrapper.find('.error-msg').text()).toBe('Falha em lote');
    });

    it.each(['bulk-trash', 'bulk-permanent-delete'] as const)(
      'rejects an oversized %s before asking for confirmation',
      async (action) => {
        const wrapper = await mountPage();
        const files = Array.from({ length: 101 }, (_, index) => ({
          ...fileEntry,
          id: index + 100,
        }));
        fileList(wrapper).vm.$emit(action, files);
        await nextTick();
        expect(wrapper.get('.drive-operation-message').text()).toContain(
          'até 100 arquivos e 100 pastas',
        );
        expect(wrapper.find('#bulk-delete-title').exists()).toBe(false);
        expect(driveState.trashSelectedEntries).not.toHaveBeenCalled();
        expect(driveState.permanentDeleteEntries).not.toHaveBeenCalled();

        fileList(wrapper).vm.$emit(action, [...files.slice(0, 100), folderEntry]);
        await nextTick();
        expect(wrapper.find('#bulk-delete-title').exists()).toBe(true);
      },
    );

    it.each([true, false])(
      'moves focus after deleting selected cards (next card present: %s)',
      async (hasNext) => {
        const first = { ...fileEntry, id: 201, decryptedName: 'A.txt' };
        const second = { ...fileEntry, id: 202, decryptedName: 'B.txt' };
        const next = { ...fileEntry, id: 203, decryptedName: 'C.txt' };
        driveState.entries.value = [first, second, ...(hasNext ? [next] : [])];
        vi.mocked(driveState.trashSelectedEntries).mockImplementation(async () => {
          driveState.entries.value = hasNext ? [next] : [];
        });
        const wrapper = await mountPage('/drive/home', document.body);
        const firstCard = wrapper.get<HTMLElement>('[data-item-key="file-201"]');
        await firstCard.trigger('click');
        await wrapper.get('[data-item-key="file-202"]').trigger('click', { ctrlKey: true });
        expect(wrapper.find('.bulk-action-bar').exists()).toBe(false);
        const bulkDelete = wrapper
          .findAll<HTMLButtonElement>('.commandbar-selection-actions button')
          .find((button) => button.text().includes('Excluir'))!;
        expect(bulkDelete).toBeDefined();
        bulkDelete.element.focus();
        await bulkDelete.trigger('click');
        await wrapper.get('.dialog-actions .confirm-btn').trigger('click');
        await flushPromises();

        const expected = wrapper.get(hasNext ? '[data-item-key="file-203"]' : '.avatar-btn');
        expect(document.activeElement).toBe(expected.element);
      },
    );

    it('bulk restores and downloads the selection as one ZIP', async () => {
      const restore = vi.spyOn(driveState, 'restoreEntries').mockResolvedValue();
      const wrapper = await mountPage();

      fileList(wrapper).vm.$emit('bulk-restore', [fileEntry, folderEntry]);
      await flushPromises();
      expect(restore).toHaveBeenCalledWith([fileEntry, folderEntry]);
      expect(driveState.clearSelection).toHaveBeenCalled();

      await fileList(wrapper).vm.$emit('bulk-download', [fileEntry, folderEntry, gdriveFileEntry]);
      await flushPromises();
      expect(transferMocks.downloadSelection).toHaveBeenCalledWith(
        [fileEntry, folderEntry, gdriveFileEntry],
        driveState.entries.value,
        expect.any(Function),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(transferMocks.downloadEntry).not.toHaveBeenCalled();
    });

    it('reports a dismissed native ZIP picker outside transfer history', async () => {
      transferMocks.downloadSelection.mockRejectedValueOnce(
        new DOMException('dismissed', 'AbortError'),
      );
      const wrapper = await mountPage();

      fileList(wrapper).vm.$emit('bulk-download', [fileEntry, folderEntry]);
      await flushPromises();

      expect(wrapper.get('.drive-operation-message[role="alert"]').text()).toContain(
        'O download do ZIP foi cancelado antes de salvar',
      );
      expect(wrapper.find('.upload-panel').exists()).toBe(false);
    });

    it('renames entries in bulk through the batch dialog', async () => {
      const rename = vi.spyOn(driveState, 'renameEntries').mockResolvedValue();
      const wrapper = await mountPage();

      fileList(wrapper).vm.$emit('bulk-rename', [fileEntry, biggerFileEntry]);
      await flushPromises();
      expect(wrapper.findComponent(BatchRenameDialog).exists()).toBe(true);

      const inputs = wrapper.findAll('.rename-row input');
      expect(inputs).toHaveLength(2);
      await inputs[0]!.setValue('primeiro.pdf');
      await inputs[1]!.setValue('segundo.pdf');
      await wrapper.find('.rename-footer .primary').trigger('click');
      await flushPromises();

      expect(rename).toHaveBeenCalledWith([
        { entry: fileEntry, name: 'primeiro.pdf' },
        { entry: biggerFileEntry, name: 'segundo.pdf' },
      ]);
      expect(driveState.clearSelection).toHaveBeenCalled();
      expect(wrapper.findComponent(BatchRenameDialog).exists()).toBe(false);
    });

    it('moves a single entry and supports cancelling the picker', async () => {
      const move = vi.spyOn(driveState, 'moveEntries').mockResolvedValue();
      const wrapper = await mountPage();

      fileList(wrapper).vm.$emit('move', fileEntry);
      await flushPromises();
      const picker = wrapper.findComponent(FolderTreePicker);
      expect(picker.exists()).toBe(true);
      await picker.findAll('.picker-btn')[0]!.trigger('click');
      expect(wrapper.findComponent(FolderTreePicker).exists()).toBe(false);

      fileList(wrapper).vm.$emit('move', fileEntry);
      await flushPromises();
      const rows = wrapper.findAll('.tree-row');
      const documentsRow = rows.find((row) => row.text().includes('Documentos'));
      await documentsRow!.trigger('click');
      await wrapper.find('.picker-btn.primary').trigger('click');
      await flushPromises();
      expect(move).toHaveBeenCalledWith([fileEntry], 10);
    });

    it('keeps the move picker open on a conflict and allows another destination', async () => {
      const conflict = 'Uma pasta com este nome já existe neste diretório';
      let rejectMove!: (error: Error) => void;
      const move = vi.mocked(driveState.moveEntries).mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectMove = reject;
          }),
      );
      const wrapper = await mountPage();
      driveState.entries.value = [
        ...driveState.entries.value,
        { ...folderEntry, id: 17, decryptedName: 'Outro destino' },
      ];

      fileList(wrapper).vm.$emit('move', nestedFolderEntry);
      await flushPromises();
      const picker = wrapper.getComponent(FolderTreePicker);
      const confirm = picker.get('.picker-btn.primary');
      await picker.get('.tree-row').trigger('click');
      await confirm.trigger('click');
      expect(move).toHaveBeenCalledWith([nestedFolderEntry], null);
      expect(confirm.attributes('disabled')).toBeDefined();

      rejectMove(new ApiError(409, { error: conflict }));
      await flushPromises();
      expect(picker.get('[role="alert"]').text()).toBe(conflict);
      expect(confirm.attributes('disabled')).toBeUndefined();

      const other = picker.findAll('.tree-row').find((row) => row.text().includes('Outro destino'));
      await other!.trigger('click');
      expect(picker.find('[role="alert"]').exists()).toBe(false);
      await confirm.trigger('click');
      await flushPromises();
      expect(move).toHaveBeenLastCalledWith([nestedFolderEntry], 17);
      expect(wrapper.findComponent(FolderTreePicker).exists()).toBe(false);
    });

    it('bulk moves to the root and disables selected folders', async () => {
      const move = vi.spyOn(driveState, 'moveEntries').mockResolvedValue();
      const nestedFile = { ...fileEntry, parentId: nestedFolderEntry.id };
      const wrapper = await mountPage();

      fileList(wrapper).vm.$emit('bulk-move', [nestedFile, folderEntry]);
      await flushPromises();
      expect(wrapper.findComponent(FolderTreePicker).exists()).toBe(true);

      const rows = wrapper.findAll('.tree-row');
      const documents = rows.find((row) => row.text().includes('Documentos'));
      const nested = rows.find((row) => row.text().includes('Subpasta'));
      expect(documents!.attributes('disabled')).toBeDefined();
      expect(nested!.attributes('disabled')).toBeDefined();

      await rows[0]!.trigger('click');
      await wrapper.find('.picker-btn.primary').trigger('click');
      await flushPromises();
      expect(move).toHaveBeenCalledWith([nestedFile, folderEntry], null);
      expect(driveState.clearSelection).toHaveBeenCalled();
    });

    it('disables the current folder as a move destination when nothing would move', async () => {
      const wrapper = await mountPage();
      fileList(wrapper).vm.$emit('move', { ...fileEntry, parentId: null });
      await flushPromises();
      expect(wrapper.get('.tree-row').attributes('disabled')).toBeDefined();
      expect(driveState.moveEntries).not.toHaveBeenCalled();
    });
  });

  describe('storage moves and transfers', () => {
    it('refreshes both storage summaries after a transfer completes outside Este Computador', async () => {
      await mountPage();
      const computerTargets = vi.mocked(driveApi.fetchStorageTargets);
      const driveTargets = vi.mocked(driveState.loadStorageTargets);
      computerTargets.mockClear();
      driveTargets.mockClear();

      await storageMoveMock.latest.onFinished();

      expect(computerTargets).toHaveBeenCalledOnce();
      expect(driveTargets).toHaveBeenCalledOnce();
    });

    it('starts a storage move from the target picker', async () => {
      const wrapper = await mountPage();
      const engine = storageMoveMock.latest;
      engine.start.mockImplementationOnce(async () => {
        engine.jobs.value = [
          {
            id: 101,
            fileId: fileEntry.id,
            fileName: 'relatorio.pdf',
            status: 'transferring',
            sourceLabel: 'Local',
            targetLabel: 'Google Drive',
            totalBytes: 100,
            transferredBytes: 0,
            progress: 0,
            errorDetail: null,
            isRetryable: false,
            items: [],
          },
        ];
      });

      fileList(wrapper).vm.$emit('storage-move', fileEntry);
      await flushPromises();
      expect(wrapper.findComponent(StorageTargetPicker).exists()).toBe(true);

      const targets = wrapper.findAll('[role="radio"]');
      expect(targets).toHaveLength(2);
      expect(targets[0]!.attributes('disabled')).toBeDefined();
      await targets[1]!.trigger('click');
      await wrapper.find('.storage-move-primary').trigger('click');
      await flushPromises();

      expect(engine.start).toHaveBeenCalledWith(fileEntry, gdriveTarget);
      expect(wrapper.find('.upload-panel').exists()).toBe(true);
    });

    it('refreshes the selected disk after a move while viewing another workspace', async () => {
      const wrapper = await mountPage();
      shell(wrapper).vm.$emit('view-change', 'computer');
      await flushPromises();
      const computer = wrapper.getComponent(ComputerView).props('computer');
      computer.selectedTarget.value = gdriveTarget;
      const refresh = vi.spyOn(computer, 'refresh').mockResolvedValue();
      shell(wrapper).vm.$emit('view-change', 'drive');
      await nextTick();
      expect(wrapper.findComponent(ComputerView).exists()).toBe(false);

      const openHome = vi.spyOn(computer, 'openHome').mockResolvedValue();
      await storageMoveMock.latest.onFinished();
      expect(refresh).toHaveBeenCalledOnce();
      shell(wrapper).vm.$emit('view-change', 'computer');
      await vi.waitFor(() => expect(openHome).toHaveBeenCalledOnce());
    });

    it('suspends the move engine and shows a notice when the Drive is locked during a move', async () => {
      const wrapper = await mountPage();
      const engine = storageMoveMock.latest;
      engine.jobs.value = [{ id: 1, status: 'transferring' }];
      shell(wrapper).vm.$emit('lock');
      await nextTick();

      expect(engine.setLocked).toHaveBeenLastCalledWith(true);
      expect(wrapper.text()).toContain('Desbloqueie o Drive para retomá-las.');
    });

    it('starts a folder storage move with files from its nested folders', async () => {
      const wrapper = await mountPage();
      const engine = storageMoveMock.latest;
      engine.startFolder.mockImplementationOnce(async () => {
        engine.jobs.value = [
          {
            id: 102,
            fileId: 452,
            fileName: 'relatorio.pdf',
            status: 'transferring',
            sourceLabel: 'Local',
            targetLabel: 'Google Drive',
            totalBytes: 100,
            transferredBytes: 0,
            progress: 0,
            errorDetail: null,
            isRetryable: false,
            items: [],
          },
        ];
      });
      const nestedFile = { ...fileEntry, id: 452, parentId: nestedFolderEntry.id };
      driveState.entries.value = [folderEntry, nestedFolderEntry, fileEntry, nestedFile];

      fileList(wrapper).vm.$emit('storage-move', folderEntry);
      await vi.waitFor(() =>
        expect(wrapper.findComponent(StorageTargetPicker).exists()).toBe(true),
      );
      const picker = wrapper.getComponent(StorageTargetPicker);
      expect(picker.text()).toContain('1 arquivo');
      expect(picker.findAll('[role="radio"]')[0]!.attributes('disabled')).toBeDefined();
      await picker.findAll('[role="radio"]')[1]!.trigger('click');
      await picker.get('.storage-move-primary').trigger('click');

      expect(engine.startFolder).toHaveBeenCalledWith(
        [nestedFile],
        gdriveTarget,
        expect.any(Function),
        expect.any(AbortSignal),
      );
      expect(engine.start).not.toHaveBeenCalled();
      expect(wrapper.find('.upload-panel').exists()).toBe(true);
    });

    it('moves a single-disk folder back from Este Computador, rejecting a mixed folder', async () => {
      const wrapper = await mountPage();
      const source = { ...gdriveTarget, externalStorageId: 7 };
      const nestedFile = {
        ...fileEntry,
        id: 454,
        parentId: nestedFolderEntry.id,
        externalStorageId: 7,
        storageProvider: 'google_drive',
      };
      const otherFile = { ...nestedFile, id: 455, externalStorageId: 8 };
      driveState.entries.value = [folderEntry, nestedFolderEntry, nestedFile, otherFile];
      shell(wrapper).vm.$emit('view-change', 'computer');
      await flushPromises();
      const computer = wrapper.getComponent(ComputerView);
      computer.props('computer').selectedTarget.value = source;
      computer.vm.$emit('storage-move', folderEntry);
      await nextTick();
      expect(wrapper.findComponent(StorageTargetPicker).exists()).toBe(false);

      driveState.entries.value = [folderEntry, nestedFolderEntry, nestedFile];
      computer.vm.$emit('storage-move', folderEntry);
      await vi.waitFor(() =>
        expect(wrapper.findComponent(StorageTargetPicker).exists()).toBe(true),
      );
      const picker = wrapper.getComponent(StorageTargetPicker);
      expect(picker.text()).toContain('1 arquivo');
      await picker.findAll('[role="radio"]')[0]!.trigger('click');
      await picker.get('.storage-move-primary').trigger('click');

      expect(storageMoveMock.latest.startFolder).toHaveBeenCalledWith(
        [nestedFile],
        localTarget,
        expect.any(Function),
        expect.any(AbortSignal),
      );
    });

    it('downloads a folder via the ZIP transfer path', async () => {
      const wrapper = await mountPage();
      fileList(wrapper).vm.$emit('download', folderEntry);
      await flushPromises();

      expect(transferMocks.downloadFolder).toHaveBeenCalledWith(
        folderEntry,
        driveState.entries.value,
        expect.any(Function),
        expect.any(Object),
      );
      expect(transferMocks.downloadEntry).not.toHaveBeenCalled();
    });

    it('keeps the picker open and immediately explains a destination conflict', async () => {
      const wrapper = await mountPage();
      const engine = storageMoveMock.latest;
      engine.start.mockRejectedValueOnce(
        new ApiError(409, { error_code: 'STORAGE_MOVE_TARGET_CONFLICT' }),
      );

      fileList(wrapper).vm.$emit('storage-move', fileEntry);
      await flushPromises();
      await wrapper.findAll('[role="radio"]')[1]!.trigger('click');
      await wrapper.find('.storage-move-primary').trigger('click');
      await flushPromises();

      expect(wrapper.getComponent(StorageTargetPicker).get('[role="alert"]').text()).toContain(
        'Já existe um item com esse nome no destino',
      );
      expect(wrapper.find('.upload-panel').exists()).toBe(false);
    });

    it('preflights homonyms on the destination disk before starting any moves', async () => {
      const wrapper = await mountPage();
      const homonym = {
        ...fileEntry,
        id: 987,
        decryptedName: 'RELATORIO.PDF',
        storageProvider: 'google_drive',
        externalStorageId: gdriveTarget.externalStorageId,
      };
      driveState.entries.value = [...driveState.entries.value, homonym];

      fileList(wrapper).vm.$emit('storage-move', fileEntry);
      await flushPromises();
      await wrapper
        .getComponent(StorageTargetPicker)
        .findAll('[role="radio"]')[1]!
        .trigger('click');
      await flushPromises();

      expect(wrapper.get<HTMLButtonElement>('.storage-move-primary').element.disabled).toBe(true);
      expect(storageMoveMock.latest.start).not.toHaveBeenCalled();
      expect(wrapper.getComponent(StorageTargetPicker).get('[role="alert"]').text()).toContain(
        'Os arquivos foram preservados',
      );
    });

    it('shows a late move conflict immediately and retains it after switching views', async () => {
      const wrapper = await mountPage();
      const engine = storageMoveMock.latest;
      engine.start.mockImplementationOnce(async () => {
        engine.jobs.value = [
          {
            id: 103,
            fileId: fileEntry.id,
            fileName: 'relatorio.pdf',
            status: 'transferring',
            sourceLabel: 'Local',
            targetLabel: 'Google Drive',
            totalBytes: 100,
            transferredBytes: 0,
            progress: 0,
            errorDetail: null,
            isRetryable: false,
            items: [],
          },
        ];
      });
      fileList(wrapper).vm.$emit('storage-move', fileEntry);
      await flushPromises();
      await wrapper.findAll('[role="radio"]')[1]!.trigger('click');
      await wrapper.get('.storage-move-primary').trigger('click');
      await flushPromises();
      expect(wrapper.find('.upload-panel').exists()).toBe(true);
      storageMoveMock.latest.onFailure(
        new ApiError(409, { error_code: 'STORAGE_MOVE_TARGET_CONFLICT' }),
      );
      await nextTick();

      expect(wrapper.get('.drive-operation-message[role="alert"]').text()).toContain(
        'Os arquivos foram preservados',
      );
      shell(wrapper).vm.$emit('view-change', 'computer');
      await nextTick();

      expect(wrapper.get('.drive-operation-message[role="alert"]').text()).toContain(
        'Já existe um item com esse nome no destino',
      );
      await wrapper.get('[aria-label="Dispensar aviso de transferência"]').trigger('click');
      expect(wrapper.find('.drive-operation-message').exists()).toBe(false);
    });

    it('ignores a pending check from a cancelled picker reopened with the same selection', async () => {
      const wrapper = await mountPage();
      const pending = deferred<string>();
      const encryptedName = 'pending-homonym';
      vi.mocked(vaultSession.decryptMetadataName).mockImplementation((name) =>
        name === encryptedName ? pending.promise : Promise.resolve('arquivo.iso'),
      );
      driveState.entries.value = [
        ...driveState.entries.value,
        {
          ...fileEntry,
          id: 987,
          encryptedName,
          decryptedName: null,
          storageProvider: 'google_drive',
          externalStorageId: gdriveTarget.externalStorageId,
        },
      ];
      const selection = [fileEntry];
      fileList(wrapper).vm.$emit('bulk-storage-move', selection);
      await flushPromises();
      const picker = wrapper.getComponent(StorageTargetPicker);
      await picker.findAll('[role="radio"]')[1]!.trigger('click');
      expect(picker.get('[role="status"]').text()).toContain('Verificando');
      await picker.get('footer button').trigger('click');
      fileList(wrapper).vm.$emit('bulk-storage-move', selection);
      await flushPromises();

      pending.resolve(fileEntry.decryptedName!);
      await flushPromises();
      const reopened = wrapper.getComponent(StorageTargetPicker);
      expect(reopened.text()).toContain('Escolha um destino');
      expect(reopened.find('[role="alert"]').exists()).toBe(false);
      expect(storageMoveMock.latest.start).not.toHaveBeenCalled();
    });

    it('moves a same-disk selection through the disk picker', async () => {
      const wrapper = await mountPage();
      const list = fileList(wrapper);
      const second = { ...biggerFileEntry, id: 193, sizeBytes: 1024 };
      driveState.entries.value = [...driveState.entries.value, second];
      list.vm.$emit('bulk-storage-move', [fileEntry, second]);
      await flushPromises();

      const picker = wrapper.getComponent(StorageTargetPicker);
      expect(picker.text()).toContain('2 itens selecionados');
      await picker.findAll('[role="radio"]')[1]!.trigger('click');
      await picker.get('.storage-move-primary').trigger('click');
      await flushPromises();

      expect(storageMoveMock.latest.startFolder).toHaveBeenCalledWith(
        [fileEntry, second],
        gdriveTarget,
        expect.any(Function),
        expect.any(AbortSignal),
      );
    });

    it('renders active storage moves and forwards pause, resume and clear', async () => {
      const wrapper = await mountPage();
      const engine = storageMoveMock.latest;
      engine.jobs.value = [
        {
          id: 1,
          fileId: 11,
          fileName: 'relatorio.pdf',
          status: 'transferring',
          sourceLabel: 'Local',
          targetLabel: 'Google Drive',
          totalBytes: 1000,
          transferredBytes: 400,
          progress: 40,
          errorDetail: null,
          isRetryable: false,
          items: [],
        },
      ];
      await nextTick();
      expect(wrapper.find('.upload-panel').text()).toContain('relatorio.pdf');

      await buttonWithTitle(wrapper, 'Pausar').trigger('click');
      expect(engine.pause).toHaveBeenCalledWith(1);

      engine.jobs.value[0]!.status = 'paused';
      await nextTick();
      await buttonWithTitle(wrapper, 'Retomar').trigger('click');
      expect(engine.resume).toHaveBeenCalledWith(1);

      engine.jobs.value[0]!.status = 'completed';
      await nextTick();
      await buttonWithTitle(wrapper, 'Limpar').trigger('click');
      expect(engine.clear).toHaveBeenCalledWith(1);

      engine.jobs.value[0]!.status = 'transferring';
      await nextTick();
      expect(wrapper.find('.upload-panel').exists()).toBe(true);
      expect(wrapper.find('.upload-panel').text()).toContain('Transferindo');
      expect(wrapper.find('.upload-panel').text()).toContain('40%');

      await buttonWithTitle(wrapper, 'Pausar').trigger('click');
      expect(engine.pause).toHaveBeenCalledTimes(2);

      engine.jobs.value[0]!.status = 'failed';
      engine.jobs.value[0]!.errorDetail = 'Falha de rede';
      await nextTick();
      expect(wrapper.find('.upload-subline.upload-error').text()).toContain('Falha de rede');
    });

    it('clears completed transfers from the upload panel', async () => {
      const wrapper = await mountPage();
      expect(wrapper.find('.upload-panel').exists()).toBe(false);

      const input = wrapper.find('[data-testid="upload-input"]');
      Object.defineProperty(input.element, 'files', {
        value: [new File(['data'], 'nota.txt', { type: 'text/plain' })],
        configurable: true,
      });
      await input.trigger('change');
      await flushPromises();
      expect(wrapper.find('.upload-panel').text()).toContain('nota.txt');
      expect(wrapper.find('.upload-panel').text()).toContain('Concluído');

      const clear = wrapper.find('.upload-panel-clear');
      expect(clear.exists()).toBe(true);
      await clear.trigger('click');
      await flushPromises();
      expect(wrapper.find('.upload-panel').exists()).toBe(false);
    });

    it('uploads files with progress, pause, resume and cancel', async () => {
      const upload = deferred<void>();
      const uploadFile = transferMocks.uploadFile.mockReturnValue(upload.promise);
      const wrapper = await mountPage();
      const file = new File(['data'], 'grande.bin', { type: 'application/octet-stream' });
      const input = wrapper.find('[data-testid="upload-input"]');
      Object.defineProperty(input.element, 'files', { value: [file], configurable: true });

      await input.trigger('change');
      await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(1));
      const [, folderId, onProgress, control, provider, statusCallback] = uploadFile.mock.calls[0]!;
      expect(folderId).toBeNull();
      expect(provider).toBe('local');
      statusCallback('A enviar partes...');
      onProgress({ loaded: 40, total: 100 });
      await nextTick();
      expect(wrapper.find('.upload-fill').attributes('style')).toContain('40%');
      expect(wrapper.find('.upload-panel').text()).toContain('Enviando');
      expect(wrapper.find('.upload-panel').text()).toContain('40%');
      expect(wrapper.find('.upload-panel').text()).toContain('A enviar partes...');

      await buttonWithTitle(wrapper, 'Pausar').trigger('click');
      expect(wrapper.find('.upload-panel').text()).toContain('Pausado');
      await buttonWithTitle(wrapper, 'Retomar').trigger('click');
      expect(wrapper.find('.upload-panel').text()).toContain('40%');

      await buttonWithTitle(wrapper, 'Cancelar').trigger('click');
      expect(control.signal.aborted).toBe(true);
      upload.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      await flushPromises();
      expect(wrapper.find('.upload-panel').text()).toContain('Cancelado');
      expect(driveState.loadTree).toHaveBeenCalled();
    });

    it('keeps calculating speed and ETA when slow chunks arrive more than 2 seconds apart', async () => {
      const upload = deferred<void>();
      const uploadFile = transferMocks.uploadFile.mockReturnValue(upload.promise);
      const wrapper = await mountPage();
      const file = new File(['data'], 'lento.rar', { type: 'application/octet-stream' });
      const input = wrapper.find('[data-testid="upload-input"]');
      Object.defineProperty(input.element, 'files', { value: [file], configurable: true });

      await input.trigger('change');
      await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(1));
      const [, , onProgress] = uploadFile.mock.calls[0]!;

      const nowSpy = vi.spyOn(Date, 'now');
      try {
        nowSpy.mockReturnValue(1_000_000);
        onProgress({ loaded: 0, total: 128 * 1024 * 1024 });
        await nextTick();

        nowSpy.mockReturnValue(1_015_000);
        onProgress({ loaded: 32 * 1024 * 1024, total: 128 * 1024 * 1024 });
        await nextTick();

        const panelText = wrapper.find('.upload-panel').text();
        expect(panelText).toContain('MB/s');
        expect(panelText).not.toContain('Calculando...');
        expect(panelText).not.toContain('--:-- restantes');

        upload.resolve();
        await flushPromises();
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('asks to link Google before uploading when no storage is available', async () => {
      const wrapper = await mountPage();
      driveState.storageTargets.value = [];
      driveState.linkedAccounts.value = [];
      driveState.storageProvider.value = 'google_drive';

      shell(wrapper).vm.$emit('upload-files');
      await nextTick();

      expect(wrapper.find('.dialog-card').text()).toContain('Conta Google necessária');
      expect(wrapper.find('.dialog-card').text()).toContain(
        'Vincule uma conta Google Drive para enviar arquivos',
      );
      expect(transferMocks.uploadFile).not.toHaveBeenCalled();

      await wrapper.find('.dialog-btn.confirm-btn').trigger('click');
      await flushPromises();
      expect(driveState.linkGoogleDrive).toHaveBeenCalledTimes(1);
    });

    it('reports upload failures and closes the transfer panel', async () => {
      transferMocks.uploadFile.mockRejectedValueOnce(new Error('Sem espaço disponível'));
      const wrapper = await mountPage();
      const input = wrapper.find('[data-testid="upload-input"]');
      Object.defineProperty(input.element, 'files', {
        value: [new File(['data'], 'falha.bin')],
        configurable: true,
      });

      await input.trigger('change');
      await flushPromises();
      expect(wrapper.find('.upload-panel').text()).toContain('Sem espaço disponível');
      expect(wrapper.get('.drive-operation-message[role="alert"]').text()).toContain(
        'falha.bin: Sem espaço disponível',
      );
      expect(driveState.loadTree).toHaveBeenCalled();

      await wrapper.find('.upload-panel-close').trigger('click');
      await flushPromises();
      expect(wrapper.find('.upload-panel').exists()).toBe(false);
    });

    it('updates the catalog for a completed file while the next upload remains paused', async () => {
      const nextUpload = deferred<number>();
      transferMocks.uploadFile
        .mockImplementationOnce(async (...args) => {
          args[3].onUploadCompleted({ ...fileEntry, id: 321, decryptedName: 'primeiro.bin' });
          return 321;
        })
        .mockReturnValueOnce(nextUpload.promise);
      const publish = vi.spyOn(driveState, 'publishUploadedFiles').mockImplementation((items) => {
        driveState.entries.value = [...driveState.entries.value, ...items];
      });
      const wrapper = await mountPage();
      vi.mocked(driveState.loadTree).mockClear();
      const input = wrapper.get('[data-testid="upload-input"]');
      Object.defineProperty(input.element, 'files', {
        value: [new File(['first'], 'primeiro.bin'), new File(['second'], 'segundo.bin')],
      });
      await input.trigger('change');
      await vi.waitFor(() => expect(transferMocks.uploadFile).toHaveBeenCalledTimes(2));
      await vi.waitFor(() =>
        expect(publish).toHaveBeenCalledWith([expect.objectContaining({ id: 321 })]),
      );
      await buttonWithTitle(wrapper, 'Pausar').trigger('click');
      expect(wrapper.get('[data-item-key="file-321"]').text()).toContain('primeiro.bin');
      expect(wrapper.get('.upload-panel').text()).toContain('Pausado');
      expect(driveState.loadTree).not.toHaveBeenCalled();
      nextUpload.resolve(322);
      await flushPromises();
    });

    it('blocks case variants across uploads from the same selection', async () => {
      const assertName = vi.spyOn(driveState, 'assertNameAvailable').mockResolvedValue();
      transferMocks.uploadFile.mockImplementation(async (...args) => {
        const file = args[0] as File;
        const checkName = args[6] as (name: string) => Promise<void>;
        await checkName(file.name);
        return 42;
      });
      const wrapper = await mountPage();
      const input = wrapper.get('[data-testid="upload-input"]');
      Object.defineProperty(input.element, 'files', {
        value: [new File(['first'], 'ação.TXT'), new File(['second'], 'AÇÃO.txt')],
      });
      await input.trigger('change');
      await flushPromises();

      expect(assertName).toHaveBeenCalledTimes(1);
      expect(assertName).toHaveBeenCalledWith('ação.TXT', null);
      expect(wrapper.get('.upload-panel').text()).toContain('Já existe um envio com esse nome');
    });

    it('shows the import conflict immediately without opening Transfers', async () => {
      vi.mocked(driveState.createFolder).mockRejectedValueOnce(new Error('Este nome já existe.'));
      const wrapper = await mountPage();
      const input = wrapper.get('[data-testid="folder-input"]');
      const file = new File(['data'], 'a.txt');
      Object.defineProperty(file, 'webkitRelativePath', { value: 'Raiz/a.txt' });
      Object.defineProperty(input.element, 'files', { value: [file], configurable: true });

      await input.trigger('change');
      await flushPromises();

      expect(wrapper.get('.drive-operation-message').text()).toContain('Este nome já existe.');
      expect(wrapper.get('.upload-panel').text()).toContain('Falhou');
      await wrapper.get('.upload-group-header').trigger('click');
      expect(wrapper.get('.upload-panel').text()).toContain('Este nome já existe.');
      expect(transferMocks.uploadFile).not.toHaveBeenCalled();
    });

    it('uploads a folder tree, creates directories and exposes group controls', async () => {
      const upload = deferred<void>();
      const uploadFile = transferMocks.uploadFile.mockReturnValue(upload.promise);
      const createFolder = vi
        .mocked(driveState.createFolder)
        .mockResolvedValueOnce(776)
        .mockResolvedValueOnce(777);
      const wrapper = await mountPage();
      const input = wrapper.find('[data-testid="folder-input"]');
      const file = new File(['data'], 'a.txt');
      Object.defineProperty(file, 'webkitRelativePath', {
        value: 'Raiz/Sub/a.txt',
        configurable: true,
      });
      Object.defineProperty(input.element, 'files', { value: [file], configurable: true });

      await input.trigger('change');
      await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(1));

      expect(createFolder).toHaveBeenNthCalledWith(1, 'Raiz', null);
      expect(createFolder).toHaveBeenNthCalledWith(2, 'Sub', 776);
      expect(uploadFile.mock.calls[0]![1]).toBe(777);
      expect(wrapper.find('.upload-group').text()).toContain('Pasta Raiz');
      expect(wrapper.find('.upload-group').text()).toContain('0/1');

      await buttonWithTitle(wrapper, 'Pausar grupo').trigger('click');
      expect(wrapper.find('.upload-group').text()).toContain('Pausado');
      await buttonWithTitle(wrapper, 'Retomar grupo').trigger('click');
      expect(wrapper.find('.upload-group').text()).toContain('Transferindo');

      await buttonWithTitle(wrapper, 'Cancelar grupo').trigger('click');
      upload.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      await flushPromises();
      expect(wrapper.find('.upload-group').text()).toContain('Cancelado');
      expect(wrapper.find('.upload-group').text()).toContain('0/1');

      await buttonWithTitle(wrapper, 'Limpar grupo').trigger('click');
      await flushPromises();
      expect(wrapper.find('.upload-group').exists()).toBe(false);
      expect(wrapper.find('.upload-panel').exists()).toBe(false);
    });

    it('uploads three folder files at a time and shares pending directory creation', async () => {
      const root = deferred<number>();
      const subfolder = deferred<number>();
      const uploads = Array.from({ length: 4 }, () => deferred<void>());
      const files = uploads.map((_, index) => {
        const file = new File(['image'], `foto-${index}.png`, { type: 'image/png' });
        Object.defineProperty(file, 'webkitRelativePath', { value: `Raiz/Sub/${file.name}` });
        return file;
      });
      const createFolder = vi
        .mocked(driveState.createFolder)
        .mockReturnValueOnce(root.promise)
        .mockReturnValueOnce(subfolder.promise);
      const uploadFile = transferMocks.uploadFile.mockImplementation(
        (file: File) => uploads[files.indexOf(file)]!.promise,
      );
      const wrapper = await mountPage();
      const input = wrapper.get('[data-testid="folder-input"]');
      Object.defineProperty(input.element, 'files', { value: files, configurable: true });

      await input.trigger('change');
      await flushPromises();
      expect(createFolder).toHaveBeenCalledExactlyOnceWith('Raiz', null);
      root.resolve(776);
      await flushPromises();
      expect(createFolder.mock.calls).toEqual([
        ['Raiz', null],
        ['Sub', 776],
      ]);
      expect(uploadFile).not.toHaveBeenCalled();

      subfolder.resolve(777);
      await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(3));
      expect(uploadFile.mock.calls.map(([file, parentId]) => [file, parentId])).toEqual(
        files.slice(0, 3).map((file) => [file, 777]),
      );

      await buttonWithTitle(wrapper, 'Pausar grupo').trigger('click');
      uploads[0]!.resolve();
      await flushPromises();
      expect(uploadFile).toHaveBeenCalledTimes(3);
      expect(wrapper.find('.upload-group').text()).toContain('Pausado');

      await buttonWithTitle(wrapper, 'Retomar grupo').trigger('click');
      await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(4));
      expect(uploadFile.mock.calls[3]!.slice(0, 2)).toEqual([files[3], 777]);
      for (const upload of uploads.slice(1)) upload.resolve();
      await flushPromises();
      expect(createFolder).toHaveBeenCalledTimes(2);
      expect(wrapper.find('.upload-group').text()).toContain('4/4');
    });

    it('cancels folder files that are still queued', async () => {
      const activeUploads = Array.from({ length: 3 }, () => deferred<void>());
      const files = Array.from({ length: 4 }, (_, index) => {
        const file = new File(['data'], `foto-${index}.png`);
        Object.defineProperty(file, 'webkitRelativePath', { value: `Raiz/${file.name}` });
        return file;
      });
      const uploadFile = transferMocks.uploadFile.mockImplementation(
        (file: File) => activeUploads[files.indexOf(file)]!.promise,
      );
      const wrapper = await mountPage();
      const input = wrapper.get('[data-testid="folder-input"]');
      Object.defineProperty(input.element, 'files', { value: files, configurable: true });

      await input.trigger('change');
      await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(3));
      await buttonWithTitle(wrapper, 'Cancelar grupo').trigger('click');
      for (const [, , , control] of uploadFile.mock.calls)
        expect(control.signal.aborted).toBe(true);
      for (const upload of activeUploads) upload.reject(new DOMException('aborted', 'AbortError'));
      await flushPromises();

      expect(uploadFile).toHaveBeenCalledTimes(3);
      expect(wrapper.find('.upload-group').text()).toContain('Cancelado');
    });

    it('ignores empty upload selections while locked', async () => {
      const wrapper = await mountPage();
      const uploadInput = wrapper.find('[data-testid="upload-input"]');
      const folderInput = wrapper.find('[data-testid="folder-input"]');
      Object.defineProperty(uploadInput.element, 'files', { value: [], configurable: true });
      Object.defineProperty(folderInput.element, 'files', { value: [], configurable: true });

      await uploadInput.trigger('change');
      await folderInput.trigger('change');
      await flushPromises();
      expect(transferMocks.uploadFile).not.toHaveBeenCalled();
      expect(driveApi.createFolder).not.toHaveBeenCalled();

      unlocked.value = false;
      shell(wrapper).vm.$emit('upload-files');
      shell(wrapper).vm.$emit('upload-folder');
      await nextTick();
      expect(wrapper.find('.upload-panel').exists()).toBe(false);
    });

    it('keeps a folder ZIP from silently omitting a pending upload', async () => {
      pendingUploads = [
        {
          id: 77,
          encrypted_name: 'enc-pending',
          folder_id: folderEntry.id,
          total_chunks: 10,
          uploaded_chunks_count: 3,
        },
      ];
      const wrapper = await mountPage();
      fileList(wrapper).vm.$emit('download', folderEntry);
      await flushPromises();
      expect(transferMocks.downloadFolder).not.toHaveBeenCalled();
      expect(wrapper.get('.drive-operation-message').text()).toContain(
        'Há arquivos sendo enviados',
      );
    });

    it('downloads files with progress and reports download failures', async () => {
      const progress = vi.fn();
      transferMocks.downloadEntry.mockImplementationOnce(
        async (_entry, onProgress?: (value: { loaded: number; total: number }) => void) => {
          onProgress?.({ loaded: 50, total: 100 });
          progress();
        },
      );
      const wrapper = await mountPage();

      fileList(wrapper).vm.$emit('download', fileEntry);
      await flushPromises();
      expect(transferMocks.downloadEntry).toHaveBeenCalledWith(
        fileEntry,
        expect.any(Function),
        expect.anything(),
      );
      expect(progress).toHaveBeenCalled();
      expect(wrapper.find('.upload-panel').text()).toContain('relatorio.pdf');
      expect(wrapper.find('.upload-panel').text()).toContain('Concluído');

      transferMocks.downloadEntry.mockRejectedValueOnce(new Error('Falha de rede'));
      fileList(wrapper).vm.$emit('download', biggerFileEntry);
      await flushPromises();
      expect(wrapper.find('.upload-panel').text()).toContain('Falha de rede');
      expect(wrapper.find('[aria-label="Tentar novamente"]').exists()).toBe(true);
    });

    it('discovers pending uploads and resumes them with a recovery file', async () => {
      pendingUploads = [
        { id: 44, encrypted_name: 'enc-pending', total_chunks: 10, uploaded_chunks_count: 4 },
      ];
      const wrapper = await mountPage();

      await vi.waitFor(() => expect(wrapper.find('.upload-panel').text()).toContain('arquivo.iso'));
      expect(wrapper.find('.upload-panel').text()).toContain('Pausado');
      expect(wrapper.find('.upload-fill').attributes('style')).toContain('40%');
      expect(wrapper.find('.upload-panel').text()).toContain('Aguardando arquivo original...');

      await buttonWithTitle(wrapper, 'Selecionar arquivo para retomar').trigger('click');
      const recoveryInput = wrapper.find('[data-testid="recovery-input"]');
      const file = new File(['data'], 'arquivo.iso');
      Object.defineProperty(recoveryInput.element, 'files', { value: [file], configurable: true });
      await recoveryInput.trigger('change');
      await flushPromises();

      expect(transferMocks.resumeUploadFile).toHaveBeenCalledWith(
        expect.objectContaining({ id: 44 }),
        file,
        expect.any(Function),
        expect.anything(),
      );
      expect(wrapper.find('.upload-panel').text()).toContain('Concluído');
    });

    it('deduplicates pending uploads across pages', async () => {
      const originalGet = pageApi.get.getMockImplementation()!;
      const pending = {
        id: 44,
        encrypted_name: 'enc-pending',
        total_chunks: 10,
        uploaded_chunks_count: 4,
      };
      pageApi.get.mockImplementation(async (url: string) => {
        if (url === '/pending-uploads?limit=200&offset=0') {
          return { pending_uploads: [pending], has_more: true };
        }
        if (url === '/pending-uploads?limit=200&offset=1') {
          return { pending_uploads: [pending, { ...pending, id: 45 }], has_more: false };
        }
        return originalGet(url);
      });
      const wrapper = await mountPage();

      await vi.waitFor(() =>
        expect(wrapper.findAll('[title="Selecionar arquivo para retomar"]')).toHaveLength(2),
      );
      expect(pageApi.get).toHaveBeenCalledWith('/pending-uploads?limit=200&offset=1', {
        signal: expect.any(AbortSignal),
        withCredentials: true,
        bypassLogout: true,
      });
    });

    it('cancels a pending recovery and skips pending files already visible', async () => {
      pendingUploads = [
        { id: 45, encrypted_name: 'enc-pending', total_chunks: 10, uploaded_chunks_count: 2 },
      ];
      driveState.entries.value = [
        ...driveState.entries.value,
        {
          id: 45,
          kind: 'file',
          encryptedName: 'enc-pending',
          decryptedName: 'arquivo.iso',
          parentId: null,
          sizeBytes: 100,
        },
      ];
      const wrapper = await mountPage();
      await flushPromises();

      expect(wrapper.find('.upload-panel').exists()).toBe(false);

      pendingUploads = [
        { id: 46, encrypted_name: 'enc-pending', total_chunks: 10, uploaded_chunks_count: 2 },
      ];
      const second = await mountPage();
      await vi.waitFor(() => expect(second.find('.upload-panel').text()).toContain('arquivo.iso'));
      expect(second.find('.upload-panel').text()).toContain('Pausado');
      await buttonWithTitle(second, 'Cancelar').trigger('click');
      await flushPromises();
      expect(second.find('.upload-panel').text()).toContain('Cancelado');
      expect(transferMocks.cancelPendingUpload).toHaveBeenCalledWith({ id: 46, provider: 'local' });
    });

    it('waits for server cancellation and allows a failed attempt to be retried', async () => {
      pendingUploads = [
        {
          id: 45,
          encrypted_name: 'enc-pending',
          total_chunks: 0,
          uploaded_chunks_count: 0,
          storage_provider: 'google_drive',
        },
      ];
      const discard = deferred<void>();
      transferMocks.cancelPendingUpload.mockReturnValueOnce(discard.promise);
      const wrapper = await mountPage();
      await buttonWithTitle(wrapper, 'Cancelar').trigger('click');
      expect(wrapper.get('.upload-panel').text()).toContain('Cancelando');
      expect(wrapper.get('.upload-panel').text()).not.toContain('Cancelado');

      discard.reject(new Error('Sem conexão.'));
      await flushPromises();
      expect(wrapper.get('.drive-operation-message').text()).toContain('Falha ao cancelar');
      expect(wrapper.get('.upload-panel').text()).toContain('Pausado');

      await buttonWithTitle(wrapper, 'Cancelar').trigger('click');
      await flushPromises();
      expect(transferMocks.cancelPendingUpload).toHaveBeenCalledTimes(2);
      expect(transferMocks.cancelPendingUpload).toHaveBeenLastCalledWith({
        id: 45,
        provider: 'google_drive',
      });
      expect(wrapper.get('.upload-panel').text()).toContain('Cancelado');
      expect(wrapper.find('.drive-operation-message').exists()).toBe(false);
    });

    it('cancels a server reservation created after the user already clicked cancel', async () => {
      const pending = deferred<number>();
      transferMocks.uploadFile.mockReturnValueOnce(pending.promise);
      const wrapper = await mountPage();
      const input = wrapper.get('[data-testid="upload-input"]');
      Object.defineProperty(input.element, 'files', {
        value: [new File(['data'], 'atrasado.bin')],
      });
      await input.trigger('change');
      const control = transferMocks.uploadFile.mock.calls[0]![3];
      await buttonWithTitle(wrapper, 'Cancelar').trigger('click');
      expect(control.signal.aborted).toBe(true);

      control.onUploadInitialized({ id: 490, provider: 'local' });
      pending.reject(new DOMException('aborted', 'AbortError'));
      await flushPromises();
      expect(transferMocks.cancelPendingUpload).toHaveBeenCalledWith({
        id: 490,
        provider: 'local',
      });
      expect(wrapper.get('.upload-panel').text()).toContain('Cancelado');
    });

    it('prevents closing the transfer popup while an upload or move is active', async () => {
      const upload = deferred<void>();
      transferMocks.uploadFile.mockReturnValueOnce(upload.promise);
      const wrapper = await mountPage();
      const input = wrapper.get('[data-testid="upload-input"]');
      Object.defineProperty(input.element, 'files', {
        value: [new File(['data'], 'ativo.bin')],
        configurable: true,
      });
      await input.trigger('change');
      await vi.waitFor(() => expect(wrapper.find('.upload-panel').exists()).toBe(true));

      const closeBtn = wrapper.get<HTMLButtonElement>('.upload-panel-close');
      expect(closeBtn.element.disabled).toBe(true);
      await closeBtn.trigger('click');
      expect(wrapper.find('.upload-panel').exists()).toBe(true);

      upload.resolve();
      await flushPromises();
      expect(closeBtn.element.disabled).toBe(false);

      storageMoveMock.latest.jobs.value = [
        {
          id: 91,
          fileId: 11,
          fileName: 'relatorio.pdf',
          status: 'transferring',
          sourceLabel: 'Local',
          targetLabel: 'Google Drive',
          totalBytes: 1000,
          transferredBytes: 200,
          progress: 20,
          errorDetail: null,
          isRetryable: false,
          items: [],
        },
      ];
      await nextTick();
      expect(wrapper.get<HTMLButtonElement>('.upload-panel-close').element.disabled).toBe(true);
    });

    it('cancels pending recovery uploads and non-running moves when closing the popup', async () => {
      pendingUploads = [
        { id: 77, encrypted_name: 'enc-pending', total_chunks: 10, uploaded_chunks_count: 3 },
      ];
      const wrapper = await mountPage();
      const engine = storageMoveMock.latest;
      engine.cancel.mockImplementation(async (id: number) => {
        const job = engine.jobs.value.find((item: { id: number }) => item.id === id);
        if (job) job.status = 'cancelled';
      });
      engine.clear.mockImplementation(async (id: number) => {
        engine.jobs.value = engine.jobs.value.filter((item: { id: number }) => item.id !== id);
      });
      engine.jobs.value = [
        {
          id: 501,
          fileId: 11,
          fileName: 'pausado.pdf',
          status: 'paused',
          sourceLabel: 'Local',
          targetLabel: 'Google Drive',
          totalBytes: 100,
          transferredBytes: 50,
          progress: 50,
          errorDetail: null,
          isRetryable: false,
          items: [],
        },
        {
          id: 502,
          fileId: 12,
          fileName: 'concluido.pdf',
          status: 'completed',
          sourceLabel: 'Local',
          targetLabel: 'Google Drive',
          totalBytes: 100,
          transferredBytes: 100,
          progress: 100,
          errorDetail: null,
          isRetryable: false,
          items: [],
        },
      ];
      await vi.waitFor(() => expect(wrapper.find('.upload-panel').text()).toContain('arquivo.iso'));

      const closeBtn = wrapper.get<HTMLButtonElement>('.upload-panel-close');
      expect(closeBtn.element.disabled).toBe(false);
      await closeBtn.trigger('click');
      await flushPromises();

      expect(transferMocks.cancelPendingUpload).toHaveBeenCalledWith({ id: 77, provider: 'local' });
      expect(engine.cancel).toHaveBeenCalledWith(501);
      expect(engine.clear).toHaveBeenCalledWith(501);
      expect(engine.clear).toHaveBeenCalledWith(502);
      expect(wrapper.find('.upload-panel').exists()).toBe(false);
    });

    it('keeps a move visible until both cancellation and cleanup succeed', async () => {
      const wrapper = await mountPage();
      const engine = storageMoveMock.latest;
      engine.jobs.value = [
        {
          id: 501,
          fileId: 11,
          fileName: 'pausado.pdf',
          status: 'paused',
          sourceLabel: 'Local',
          targetLabel: 'Google Drive',
          totalBytes: 100,
          transferredBytes: 50,
          progress: 50,
          errorDetail: null,
          isRetryable: false,
          items: [],
        },
      ];
      engine.cancel
        .mockRejectedValueOnce(new Error('Falha ao cancelar'))
        .mockImplementation(async () => {
          engine.jobs.value[0].status = 'cancelled';
        });
      engine.clear
        .mockRejectedValueOnce(new Error('Falha ao limpar'))
        .mockImplementation(async () => {
          engine.jobs.value = [];
        });
      await nextTick();
      const close = wrapper.get('.upload-panel-close');

      await close.trigger('click');
      await flushPromises();
      expect(engine.clear).not.toHaveBeenCalled();
      expect(wrapper.get('.upload-panel').text()).toContain('pausado.pdf');
      expect(wrapper.find('.upload-close-error').exists()).toBe(true);

      await close.trigger('click');
      await flushPromises();
      expect(wrapper.get('.upload-panel').text()).toContain('pausado.pdf');
      expect(wrapper.find('.upload-close-error').exists()).toBe(true);

      await close.trigger('click');
      await flushPromises();
      expect(engine.cancel.mock.calls).toEqual([[501], [501]]);
      expect(engine.clear.mock.calls).toEqual([[501], [501]]);
      expect(wrapper.find('.upload-panel').exists()).toBe(false);
    });

    it('retains only the upload whose cancellation failed when closing the popup', async () => {
      pendingUploads = [
        { id: 77, encrypted_name: 'enc-pending', total_chunks: 10, uploaded_chunks_count: 3 },
        { id: 78, encrypted_name: 'enc-other', total_chunks: 10, uploaded_chunks_count: 1 },
      ];
      const failedCancellation = deferred<void>();
      transferMocks.cancelPendingUpload.mockReturnValueOnce(failedCancellation.promise);
      const wrapper = await mountPage();
      await vi.waitFor(() => expect(wrapper.findAll('.upload-panel .upload-row')).toHaveLength(2));
      const close = wrapper.get<HTMLButtonElement>('.upload-panel-close');

      await close.trigger('click');
      expect(close.element.disabled).toBe(true);
      expect(wrapper.get('.upload-panel').text()).toContain('Cancelando');
      failedCancellation.reject(new Error('Sem conexão.'));
      await flushPromises();

      expect(wrapper.findAll('.upload-panel .upload-row')).toHaveLength(1);
      expect(wrapper.get('.upload-close-error').text()).toContain('Tente fechar novamente');
      expect(wrapper.get('.upload-panel').text()).toContain('Sem conexão.');
      expect(close.element.disabled).toBe(false);
      await close.trigger('click');
      await flushPromises();

      expect(transferMocks.cancelPendingUpload.mock.calls.map(([upload]) => upload.id)).toEqual([
        77, 78, 77,
      ]);
      expect(wrapper.find('.upload-panel').exists()).toBe(false);
    });

    it('waits for a paused upload to report its reservation before closing the popup', async () => {
      const activeUpload = deferred<number>();
      transferMocks.uploadFile.mockReturnValueOnce(activeUpload.promise);
      const wrapper = await mountPage();
      const input = wrapper.get('[data-testid="upload-input"]');
      Object.defineProperty(input.element, 'files', {
        value: [new File(['data'], 'pendente.bin')],
      });
      await input.trigger('change');
      await buttonWithTitle(wrapper, 'Pausar').trigger('click');
      await wrapper.get('.upload-panel-close').trigger('click');

      const control = transferMocks.uploadFile.mock.calls[0]![3];
      expect(control.signal.aborted).toBe(true);
      expect(transferMocks.cancelPendingUpload).not.toHaveBeenCalled();
      expect(wrapper.find('.upload-panel').exists()).toBe(true);
      control.onUploadInitialized({ id: 490, provider: 'local' });
      activeUpload.reject(new DOMException('aborted', 'AbortError'));
      await flushPromises();

      expect(transferMocks.cancelPendingUpload).toHaveBeenCalledExactlyOnceWith({
        id: 490,
        provider: 'local',
      });
      expect(wrapper.find('.upload-panel').exists()).toBe(false);
    });

    it.each(['upload-input', 'folder-input'])(
      'retries %s using its original storage and folder',
      async (inputId) => {
        transferMocks.uploadFile
          .mockRejectedValueOnce(new Error('Falha temporária'))
          .mockResolvedValueOnce(undefined);
        const wrapper = await mountPage();
        const input = wrapper.get(`[data-testid="${inputId}"]`);
        const file = new File(['data'], 'tentar.txt', { type: 'text/plain' });
        if (inputId === 'folder-input') {
          Object.defineProperty(file, 'webkitRelativePath', { value: 'Raiz/tentar.txt' });
        }
        Object.defineProperty(input.element, 'files', {
          value: [file],
          configurable: true,
        });
        await input.trigger('change');
        await flushPromises();

        if (inputId === 'folder-input') await wrapper.get('.upload-group-header').trigger('click');
        expect(wrapper.find('.upload-panel').text()).toContain('Falha temporária');
        driveState.setStorageProvider('google_drive');
        await wrapper.get('[aria-label="Tentar novamente"]').trigger('click');
        await flushPromises();

        expect(transferMocks.uploadFile).toHaveBeenCalledTimes(2);
        const first = transferMocks.uploadFile.mock.calls[0]!;
        const retry = transferMocks.uploadFile.mock.calls[1]!;
        expect(retry[1]).toBe(first[1]);
        expect([first[4], retry[4]]).toEqual(['local', 'local']);
        expect(wrapper.find('.upload-panel').text()).toContain('Concluído');
      },
    );
  });

  describe('trash, storage and URL state', () => {
    it.each(['contexto', 'detalhes'])(
      'returns to the Visualizar action from %s after closing the viewer',
      async (origin) => {
        const image = { ...fileEntry, decryptedName: 'foto.png', mimeType: 'image/png' };
        driveState.entries.value = [image];
        const wrapper = await mountPage('/drive/home', document.body);
        const card = wrapper.get('[data-item-key="file-11"]');
        if (origin === 'contexto') {
          await card.trigger('keydown', { key: 'F10', shiftKey: true });
        } else {
          await card.trigger('click');
          driveState.detailsPaneOpen.value = true;
          await nextTick();
        }
        const selector = origin === 'contexto' ? '.action-menu button' : '.details-actions button';
        const opener = wrapper
          .findAll<HTMLButtonElement>(selector)
          .find((button) => button.text().includes('Visualizar'))!;
        opener.element.focus();
        await opener.trigger('click');
        const closeSelector = '[aria-label="Fechar visualizador"]';
        await vi.waitFor(() => expect(wrapper.find(closeSelector).exists()).toBe(true), {
          timeout: 5000,
        });
        await wrapper.get(closeSelector).trigger('keydown', { key: 'Escape' });
        await flushPromises();

        expect(wrapper.find(closeSelector).exists()).toBe(false);
        const restored = wrapper
          .findAll(selector)
          .find((button) => button.text().includes('Visualizar'))!;
        expect(document.activeElement).toBe(restored.element);
      },
    );

    it('silently refreshes an unlocked catalog on return to the tab and coalesces focus events', async () => {
      const wrapper = await mountPage();
      const load = vi.mocked(driveState.loadTree);
      const pending = deferred<void>();
      load.mockClear();
      load.mockReturnValueOnce(pending.promise);
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      expect(load).toHaveBeenCalledOnce();
      expect(load).toHaveBeenCalledWith({ silent: true });
      pending.resolve();
      await flushPromises();

      unlocked.value = false;
      await nextTick();
      window.dispatchEvent(new Event('focus'));
      expect(load).toHaveBeenCalledOnce();
      wrapper.unmount();
    });

    it.each(['Nova pasta', 'Renomear'])(
      'traps and restores keyboard focus for %s',
      async (title) => {
        const wrapper = await mountPage('/drive/home', document.body);
        const opener = wrapper.get<HTMLButtonElement>('.details-toggle-btn').element;
        opener.focus();
        if (title === 'Nova pasta') shell(wrapper).vm.$emit('create-folder');
        else fileList(wrapper).vm.$emit('rename', fileEntry);
        await flushPromises();

        const dialog = wrapper.get('[role="dialog"]');
        expect(dialog.get('.dialog-title').text()).toBe(title);
        const first = dialog.get('input').element as HTMLElement;
        const last = dialog.get('.dialog-actions .cancel-btn').element as HTMLElement;
        expect(document.activeElement).toBe(first);
        opener.focus();
        expect(document.activeElement).toBe(first);

        const tab = (element: HTMLElement, shiftKey = false) =>
          element.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }),
          );
        const confirm = dialog.get<HTMLButtonElement>('.confirm-btn').element;
        const finalStop = confirm.disabled ? last : confirm;
        expect(tab(first, true)).toBe(false);
        expect(document.activeElement).toBe(finalStop);
        expect(tab(finalStop)).toBe(false);
        expect(document.activeElement).toBe(first);

        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
        await flushPromises();
        expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
        expect(document.activeElement).toBe(opener);
      },
    );

    it('focuses the empty-trash confirmation and prevents tabbing to the background', async () => {
      driveState.viewMode.value = 'trash';
      driveState.trashEntries.value = [{ ...fileEntry, id: 21 }];
      const wrapper = await mountPage('/drive/trash', document.body);
      const opener = wrapper.get<HTMLButtonElement>('.empty-trash-btn');
      opener.element.focus();
      await opener.trigger('click');
      const dialog = wrapper.get('[aria-labelledby="empty-trash-title"]');
      const cancel = dialog.get<HTMLButtonElement>('.cancel-btn').element;
      const confirm = dialog.get<HTMLButtonElement>('.confirm-pill-btn').element;
      expect(document.activeElement).toBe(cancel);
      expect(opener.element.closest('[inert]')).not.toBeNull();
      confirm.focus();
      const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      expect(confirm.dispatchEvent(tab)).toBe(false);
      expect(document.activeElement).toBe(cancel);
    });

    it('shows the trash banner, restores entries and empties the trash', async () => {
      const trashFile: DriveEntry = { ...fileEntry, id: 21, parentId: null };
      driveState.viewMode.value = 'trash';
      driveState.trashEntries.value = [trashFile];
      driveState.trashRetentionDays.value = 15;
      const restore = vi.spyOn(driveState, 'restoreEntry').mockResolvedValue();
      const empty = vi.spyOn(driveState, 'emptyTrash').mockResolvedValue();
      const wrapper = await mountPage('/drive/trash');

      expect(wrapper.find('.explorer-commandbar .trash-banner').text()).toContain('15 dias');
      fileList(wrapper).vm.$emit('restore', trashFile);
      await flushPromises();
      expect(restore).toHaveBeenCalledWith(trashFile);

      await wrapper.find('.empty-trash-btn').trigger('click');
      expect(wrapper.text()).toContain('Esvaziar lixeira?');
      await wrapper.find('.dialog-actions .confirm-pill-btn').trigger('click');
      await flushPromises();
      expect(empty).toHaveBeenCalled();
      expect(wrapper.find('.dialog-card').exists()).toBe(false);

      empty.mockRejectedValueOnce(new Error('Falha ao esvaziar'));
      await wrapper.find('.empty-trash-btn').trigger('click');
      await wrapper.find('.dialog-actions .confirm-pill-btn').trigger('click');
      await flushPromises();
      expect(wrapper.find('.error-msg').text()).toBe('Falha ao esvaziar');
      await wrapper.find('.dialog-actions .cancel-btn').trigger('click');
    });

    it('shows the restore conflict and retries with a new name', async () => {
      vi.mocked(driveState.restoreEntry)
        .mockRejectedValueOnce(new ApiError(409, { error: 'Item já existe no destino' }))
        .mockResolvedValueOnce(undefined);
      const wrapper = await mountPage();
      fileList(wrapper).vm.$emit('restore', fileEntry);
      await flushPromises();

      expect(wrapper.get('[role="dialog"]').text()).toContain('Restaurar com outro nome');
      expect(wrapper.get('[role="dialog"]').text()).toContain('preservar os dois');
      await wrapper.get('input[aria-label="Novo nome do item"]').setValue('arquivo recuperado.pdf');
      await wrapper.get('.dialog-actions .confirm-btn').trigger('click');
      await flushPromises();

      expect(driveState.restoreEntry).toHaveBeenLastCalledWith(fileEntry, 'arquivo recuperado.pdf');
      expect(wrapper.find('.dialog-card').exists()).toBe(false);
    });

    it('tells the user to restore the original folder before restoring its file', async () => {
      vi.mocked(driveState.restoreEntry).mockRejectedValueOnce(
        new ApiError(409, {
          code: 'RESTORE_PARENT_UNAVAILABLE',
          error: 'Restaure a pasta original primeiro.',
        }),
      );
      const wrapper = await mountPage();
      fileList(wrapper).vm.$emit('restore', fileEntry);
      await flushPromises();

      expect(wrapper.get('[role="alert"]').text()).toContain('Restaure a pasta original primeiro.');
      expect(wrapper.find('.dialog-card').exists()).toBe(false);
    });

    it('refreshes both storage target lists after emptying the trash', async () => {
      driveState.viewMode.value = 'trash';
      driveState.trashEntries.value = [fileEntry];
      const wrapper = await mountPage('/drive/trash');
      vi.mocked(driveApi.fetchStorageTargets).mockClear();
      vi.mocked(driveState.loadStorageTargets).mockClear();

      await wrapper.get('.empty-trash-btn').trigger('click');
      await wrapper.get('.dialog-actions .confirm-pill-btn').trigger('click');
      await flushPromises();

      expect(driveState.emptyTrash).toHaveBeenCalledOnce();
      expect(driveState.loadStorageTargets).toHaveBeenCalledOnce();
      expect(driveApi.fetchStorageTargets).toHaveBeenCalledOnce();
    });

    it('reloads and decrypts the trash view when unlocking while on Trash', async () => {
      unlocked.value = false;
      vi.spyOn(vaultSession, 'unlockVault').mockImplementation(async () => {
        unlocked.value = true;
      });
      const wrapper = await mountPage();

      shell(wrapper).vm.$emit('view-change', 'trash');
      await flushPromises();
      expect(driveState.viewMode.value).toBe('trash');

      const loadTrash = vi.mocked(driveState.loadTrash);
      loadTrash.mockClear();

      await wrapper.find('[aria-label="Desbloquear"]').trigger('click');
      await wrapper.find('#phrase').setValue('SecretPhrase123!');
      await wrapper.find('.modal-content form').trigger('submit');
      await flushPromises();

      expect(loadTrash).toHaveBeenCalledOnce();
      expect(driveState.viewMode.value).toBe('trash');
    });

    it('uses root navigation after unlocking on a folder deep link', async () => {
      const wrapper = await mountPage('/drive/home/10');
      vi.mocked(driveState.navigateTo).mockClear();
      vi.mocked(driveState.resetToRoot).mockClear();
      shell(wrapper).vm.$emit('view-change', 'drive');
      await flushPromises();
      expect(driveState.navigateTo).toHaveBeenCalledWith(null);
      expect(driveState.resetToRoot).not.toHaveBeenCalled();
    });

    it('uses browser Back from Trash and closes a folder dialog before leaving its location', async () => {
      const wrapper = await mountPage('/drive/home/10');
      shell(wrapper).vm.$emit('create-folder');
      await nextTick();
      expect(wrapper.get('#new-folder-title').text()).toBe('Nova pasta');
      router.back();
      await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/drive/home'));
      expect(wrapper.find('#new-folder-title').exists()).toBe(false);

      shell(wrapper).vm.$emit('view-change', 'trash');
      await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/drive/trash'));
      expect(driveState.viewMode.value).toBe('trash');
      router.back();
      await vi.waitFor(() => expect(driveState.viewMode.value).toBe('drive'));
      expect(router.currentRoute.value.path).toBe('/drive/home');
    });

    it('clears the unlocked query when the Drive locks', async () => {
      const wrapper = await mountPage();
      driveState.setSearchQuery('consulta privada');
      await wrapper.get('[aria-label="Trancar Drive"]').trigger('click');
      expect(driveState.searchQuery.value).toBe('');
    });

    it('writes a nested Drive URL when navigation starts from the Computer deep link', async () => {
      const wrapper = await mountPage('/drive/computer');
      expect(wrapper.findComponent(ComputerView).exists()).toBe(true);
      shell(wrapper).vm.$emit('view-change', 'drive');
      await driveState.navigateTo(10);
      await driveState.navigateTo(13);
      await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/drive/home/13'));

      wrapper.unmount();
      driveState.currentFolderId.value = null;
      await mountPage('/drive/home/13');
      expect(driveState.currentFolderId.value).toBe(13);
    });

    it('opens the computer view directly from the /drive/computer route', async () => {
      const wrapper = await mountPage('/drive/computer');
      await flushPromises();

      expect(router.currentRoute.value.path).toBe('/drive/computer');
      expect(wrapper.findComponent(ComputerView).exists()).toBe(true);
    });

    it('waits for folder metadata before deciding that a computer history entry is invalid', async () => {
      const complete = deferred<boolean>();
      driveState.catalogComplete!.value = false;
      driveState.entries.value = [];
      const ensure = vi.spyOn(driveState, 'ensureFullCatalog').mockReturnValue(complete.promise);
      vi.mocked(driveApi.fetchStorageTargets).mockResolvedValue([
        {
          key: 'local:1',
          provider: 'local',
          label: 'Local',
          external_storage_id: null,
          used_bytes: 0,
          max_bytes: 1000,
          available_bytes: 1000,
          nanika_used_bytes: 0,
          status: 'ready',
        },
      ]);
      const fetchTree = vi.spyOn(driveApi, 'fetchStorageTree').mockResolvedValue({
        files: [],
        folders: [],
        has_more: false,
      });
      const wrapper = await mountPage();
      const path = '/drive/computer/local%3A1/13';
      await router.push(path);
      await flushPromises();
      expect(ensure).toHaveBeenCalledTimes(1);
      expect(router.currentRoute.value.path).toBe(path);
      expect(fetchTree).not.toHaveBeenCalled();
      driveState.entries.value = [folderEntry, nestedFolderEntry];
      driveState.catalogComplete!.value = true;
      complete.resolve(true);
      await flushPromises();
      const state = wrapper.getComponent(ComputerView).props('computer');
      expect(state.currentFolderId.value).toBe(13);
      expect(fetchTree).toHaveBeenCalledTimes(1);
    });

    it('keeps the unit and folders in the browser history and restores a nested deep link', async () => {
      const targetKey = 'google:1';
      const targetPath = '/drive/computer/google%3A1';
      driveState.entries.value = driveState.entries.value.map((entry) =>
        entry.id === folderEntry.id ? { ...entry, encryptedIcon: 'enc-custom-icon' } : entry,
      );
      vi.mocked(driveApi.fetchStorageTargets).mockResolvedValue([
        {
          key: targetKey,
          provider: 'google_drive',
          label: 'Google Drive',
          external_storage_id: 1,
          used_bytes: 0,
          max_bytes: 1000,
          available_bytes: 1000,
          nanika_used_bytes: 0,
          status: 'ready',
        },
      ]);
      vi.spyOn(driveApi, 'fetchStorageTree').mockImplementation(
        async (_provider, _storage, folderId) => ({
          folders: [folderEntry, nestedFolderEntry]
            .filter((folder) => folder.parentId === folderId)
            .map((folder) => ({
              id: folder.id,
              parent_id: folder.parentId,
              encrypted_name: folder.encryptedName,
            })),
          files: [],
          has_more: false,
        }),
      );
      vi.mocked(vaultSession.decryptMetadataName).mockImplementation(async (encryptedName) =>
        encryptedName === 'enc-custom-icon'
          ? 'folder-music:blue'
          : (driveState.entries.value.find((entry) => entry.encryptedName === encryptedName)
              ?.decryptedName ?? encryptedName),
      );

      window.history.replaceState(null, '', '/drive/home');
      const history = createWebHistory();
      router = createRouter({ history, routes: router.options.routes });
      await router.replace('/drive/home');
      let wrapper: VueWrapper | undefined;
      try {
        wrapper = await mountPage();
        shell(wrapper).vm.$emit('view-change', 'computer');
        await vi.waitFor(() => expect(window.location.pathname).toBe('/drive/computer'));
        const state = wrapper.getComponent(ComputerView).props('computer');
        await vi.waitFor(() => expect(state.targets.value[0]?.key).toBe(targetKey));
        await state.openTarget(state.targets.value[0]!);
        await vi.waitFor(() => expect(window.location.pathname).toBe(targetPath));
        expect(
          wrapper.get('[data-item-key="folder-10"] .file-type-icon').attributes('data-icon-name'),
        ).toBe('folder-music');
        await state.openFolder(state.files.value[0]!);
        await vi.waitFor(() => expect(window.location.pathname).toBe(`${targetPath}/10`));
        await state.openFolder(state.files.value[0]!);
        await vi.waitFor(() => expect(window.location.pathname).toBe(`${targetPath}/13`));

        window.history.back();
        await vi.waitFor(() => {
          expect(window.location.pathname).toBe(`${targetPath}/10`);
          expect(state.currentFolderId.value).toBe(10);
        });
        window.history.forward();
        await vi.waitFor(() => expect(state.currentFolderId.value).toBe(13));

        await wrapper.get('[aria-label="Voltar"]').trigger('click');
        await vi.waitFor(() => expect(state.currentFolderId.value).toBe(10));
        await wrapper.get('[aria-label="Avançar"]').trigger('click');
        await vi.waitFor(() => expect(state.currentFolderId.value).toBe(13));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true }));
        await vi.waitFor(() => expect(state.currentFolderId.value).toBe(10));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true }));
        await vi.waitFor(() => expect(state.currentFolderId.value).toBe(13));

        wrapper.unmount();
        wrapper = await mountPage(`${targetPath}/13`);
        const restored = wrapper.getComponent(ComputerView).props('computer');
        expect(restored.currentFolderId.value).toBe(13);
        expect(restored.currentPath.value.slice(-2).map((segment) => segment.name)).toEqual([
          'Documentos',
          'Subpasta',
        ]);
        await wrapper
          .findAll('.address-segment')
          .find((segment) => segment.text() === 'Documentos')!
          .trigger('click');
        await vi.waitFor(() => expect(window.location.pathname).toBe(`${targetPath}/10`));
        expect(restored.currentFolderId.value).toBe(10);

        await router.push(`${targetPath}/999999`);
        await vi.waitFor(() => expect(window.location.pathname).toBe(targetPath));
        await vi.waitFor(() => expect(restored.currentFolderId.value).toBeNull());
      } finally {
        wrapper?.unmount();
        history.destroy();
        window.history.replaceState(null, '', '/drive/home');
      }
    });

    it('opens the computer view through the shell and forwards refresh', async () => {
      const wrapper = await mountPage();
      shell(wrapper).vm.$emit('view-change', 'computer');
      await flushPromises();
      expect(wrapper.findComponent(ComputerView).exists()).toBe(true);

      shell(wrapper).vm.$emit('refresh');
      await flushPromises();
      expect(driveState.loadTree).toHaveBeenCalled();
      expect(driveState.loadQuota).toHaveBeenCalled();
      expect(driveState.loadStorageTargets).toHaveBeenCalled();
      expect(driveState.loadPinnedFolders).toHaveBeenCalled();
    });

    it('opens a linked folder while its quota request is still pending', async () => {
      let resolveQuota!: () => void;
      const quota = vi.spyOn(driveState, 'loadQuota').mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveQuota = resolve;
          }),
      );
      const navigate = vi.spyOn(driveState, 'navigateTo').mockImplementation(async (id) => {
        driveState.currentFolderId.value = id;
      });

      await mountPage('/drive/home/10');
      try {
        expect(quota).toHaveBeenCalled();
        expect(navigate).toHaveBeenCalledWith(10);
        expect(driveState.currentFolderId.value).toBe(10);
      } finally {
        resolveQuota?.();
      }
    });

    it('syncs the current folder with the route and back to the drive home', async () => {
      const navigate = vi.spyOn(driveState, 'navigateTo').mockImplementation(async (id) => {
        driveState.currentFolderId.value = id;
      });
      await mountPage('/drive/home/10');
      await flushPromises();

      expect(navigate).toHaveBeenCalledWith(10);
      await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/drive/home/10'));

      driveState.currentFolderId.value = 13;
      await flushPromises();
      await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/drive/home/13'));

      driveState.currentFolderId.value = null;
      await flushPromises();
      await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/drive/home'));

      const invalid = await mountPage('/drive/home/nope');
      await flushPromises();
      expect(invalid.find('.vault-home-page').exists()).toBe(true);
      expect(driveState.navigateTo).toHaveBeenCalledWith(null);
    });

    it('replaces unknown or malformed folder routes with the root URL', async () => {
      const navigate = vi.spyOn(driveState, 'navigateTo').mockImplementation(async (id) => {
        driveState.currentFolderId.value = id;
      });
      const wrapper = await mountPage('/drive/home/999');
      await flushPromises();
      expect(wrapper.find('.vault-home-page').exists()).toBe(true);
      expect(navigate).not.toHaveBeenCalledWith(999);
      expect(driveState.currentFolderId.value).toBeNull();
      expect(router.currentRoute.value.path).toBe('/drive/home');

      await mountPage('/drive/home/not-a-number');
      await flushPromises();
      expect(navigate).toHaveBeenCalledWith(null);
      expect(router.currentRoute.value.path).toBe('/drive/home');
    });

    it('filters and sorts the drive list through the shell search and headers', async () => {
      const wrapper = await mountPage();
      driveState.displayMode.value = 'list';
      await nextTick();

      const search = wrapper.find('[data-explorer-search]');
      await search.setValue('relatorio');
      expect(driveState.searchQuery.value).toBe('relatorio');
      await nextTick();
      expect(wrapper.findAll('.file-row .file-name').map((item) => item.text())).toEqual([
        'relatorio-grande.pdf',
        'relatorio.pdf',
      ]);

      await wrapper.find('.file-list-header .col-size .sortable-header').trigger('click');
      await nextTick();
      expect(driveState.sortColumn.value).toBe('size');
      expect(wrapper.findAll('.file-row .file-name').map((item) => item.text())).toEqual([
        'relatorio.pdf',
        'relatorio-grande.pdf',
      ]);

      driveState.searchQuery.value = '';
      await nextTick();
      driveState.foldersMode.value = 'top';
      await flushPromises();
      expect(driveState.foldersMode.value).toBe('top');
      await wrapper
        .findAll('.file-list-view-toggle button')
        .find((item) => item.attributes('title') === 'Modo grade')!
        .trigger('click');
      expect(driveState.displayMode.value).toBe('grid');
      expect(wrapper.find('.folders-grid').text()).toContain('Documentos');
    });

    it('updates the trash retention through settings', async () => {
      const wrapper = await mountPage();
      await openSettings(wrapper);
      const select = wrapper.find('.trash-retention-select');
      await select.setValue('7');
      expect(driveState.setTrashRetention).toHaveBeenCalledWith(7);
    });

    it('keeps the Drive shell while navigating back inside authenticated Pubshare', async () => {
      const wrapper = await mountPage();
      const pubshareBtn = wrapper
        .findAll('.explorer-nav')
        .find((item) => item.text().includes('Pubshare'))!;
      await pubshareBtn.trigger('click');
      await vi.waitFor(() => expect(wrapper.find('.pubshare-page.embedded').exists()).toBe(true), {
        timeout: 4_000,
      });
      await flushPromises();

      expect(router.currentRoute.value.path).toBe('/drive/pubshare');
      expect(wrapper.find('.address-bar').text()).toContain('Pubshare');
      await router.push('/drive/pubshare/folder/qa-fixture');
      router.back();
      await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/drive/pubshare'));
      expect(wrapper.find('.pubshare-page.embedded').exists()).toBe(true);

      const driveBtn = wrapper
        .findAll('.explorer-nav')
        .find((item) => item.text().includes('Meu Drive'))!;
      await driveBtn.trigger('click');
      await flushPromises();

      expect(wrapper.find('.pubshare-page.embedded').exists()).toBe(false);
      expect(router.currentRoute.value.path).toBe('/drive/home');
      expect(wrapper.findComponent(DriveFileList).exists()).toBe(true);
    });

    it('switches to embedded Kasumi inside /drive/home and returns to Meu Drive', async () => {
      if (!appConfig.capabilities.kasumiVaultViewer) return;
      const wrapper = await mountPage();
      const kasumiBtn = wrapper
        .findAll('.explorer-nav')
        .find((item) => item.text().includes('Kasumi'))!;
      await kasumiBtn.trigger('click');
      await vi.waitFor(() => expect(wrapper.find('.kasumi-page.embedded').exists()).toBe(true), {
        timeout: 4_000,
      });
      await flushPromises();

      expect(router.currentRoute.value.path).toBe('/drive/home');
      expect(window.location.pathname).toBe('/kasumi');
      expect(wrapper.find('.address-bar').text()).toContain('Kasumi');

      const driveBtn = wrapper
        .findAll('.explorer-nav')
        .find((item) => item.text().includes('Meu Drive'))!;
      await driveBtn.trigger('click');
      await flushPromises();

      expect(wrapper.find('.kasumi-page.embedded').exists()).toBe(false);
      expect(window.location.pathname).toBe('/drive/home');
      expect(wrapper.findComponent(DriveFileList).exists()).toBe(true);

      const trashBtn = wrapper
        .findAll('.explorer-nav')
        .find((item) => item.text().includes('Lixeira'))!;
      await trashBtn.trigger('click');
      await flushPromises();
      expect(window.location.pathname).toBe('/drive/trash');

      const computerBtn = wrapper
        .findAll('.explorer-nav')
        .find((item) => item.text().includes('Este Computador'))!;
      await computerBtn.trigger('click');
      await flushPromises();
      expect(window.location.pathname).toBe('/drive/computer');

      const computerView = wrapper.getComponent(ComputerView);
      const computerState = computerView.props('computer');
      computerState.selectedTarget.value = gdriveTarget;
      const openHome = vi.spyOn(computerState, 'openHome');
      await computerBtn.trigger('click');
      await flushPromises();
      expect(openHome).toHaveBeenCalledOnce();
      expect(computerState.selectedTarget.value).toBeNull();

      await driveBtn.trigger('click');
      await flushPromises();
      expect(window.location.pathname).toBe('/drive/home');
    });
  });
});
