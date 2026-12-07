import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref, type Ref } from 'vue';

const { vaultMockState, decryptNameMock, fetchTargetsMock, fetchTreeMock } = vi.hoisted(() => ({
  vaultMockState: { unlocked: null as unknown as Ref<boolean> },
  decryptNameMock: vi.fn(),
  fetchTargetsMock: vi.fn(),
  fetchTreeMock: vi.fn(),
}));

vi.mock('@/entities/vault/model/vault-session', async () => {
  const { ref } = await import('vue');
  vaultMockState.unlocked = ref(true);
  return {
    vaultSession: {
      get isUnlocked() {
        return vaultMockState.unlocked;
      },
      decryptMetadataName: decryptNameMock,
    },
  };
});

vi.mock('@/entities/drive-entry/api/drive-api', () => ({
  driveApi: {
    fetchStorageTargets: fetchTargetsMock,
    fetchStorageTree: fetchTreeMock,
  },
}));

import type { StorageTargetDto, StorageTreeResponse } from '@/entities/drive-entry/api/drive-api';
import { createComputerState } from './computer-state';

function target(overrides: Partial<StorageTargetDto> = {}): StorageTargetDto {
  return {
    key: 'local:1',
    provider: 'local',
    label: 'Local',
    external_storage_id: null,
    used_bytes: 10,
    max_bytes: 100,
    available_bytes: 90,
    nanika_used_bytes: 10,
    status: 'ready',
    ...overrides,
  };
}

function page(overrides: Partial<StorageTreeResponse> = {}): StorageTreeResponse {
  return { folders: [], files: [], has_more: false, ...overrides };
}

function folder(id: number, name: string, parentId: number | null = null) {
  return { id, parent_id: parentId, encrypted_name: `enc-${name}` };
}

function file(id: number, name: string, folderId: number | null = null, mime = 'image/jpeg') {
  return {
    id,
    folder_id: folderId,
    encrypted_name: `enc-${name}`,
    size_bytes: 1234,
    encrypted_fdk: `fdk-${id}`,
    is_hidden: false,
    mime_type: mime,
    storage_provider: 'local',
    external_storage_id: null,
  };
}

describe('computer-state', () => {
  beforeEach(() => {
    vaultMockState.unlocked.value = true;
    decryptNameMock.mockReset();
    decryptNameMock.mockImplementation(async (name: string) => name.replace(/^enc-/, ''));
    fetchTargetsMock.mockReset();
    fetchTreeMock.mockReset();
    fetchTreeMock.mockResolvedValue(page());
  });

  it('loads, deduplicates and caches storage targets', async () => {
    fetchTargetsMock.mockResolvedValue([
      target(),
      target({ key: 'local:1', label: 'Local duplicate' }),
      target({
        key: 'google:2',
        provider: 'google_drive',
        label: 'Google',
        external_storage_id: 2,
        account_email: 'a@b.test',
        status: 'ready',
      }),
    ]);
    const state = createComputerState();

    await state.loadTargets();

    expect(state.targets.value).toHaveLength(2);
    expect(state.targets.value[0]).toMatchObject({ key: 'local:1', label: 'Local duplicate' });
    expect(state.targets.value[1]).toMatchObject({
      key: 'google:2',
      provider: 'google_drive',
      externalStorageId: 2,
      accountEmail: 'a@b.test',
    });
    expect(state.loading.value).toBe(false);
    expect(state.error.value).toBeNull();

    await state.loadTargets();
    expect(fetchTargetsMock).toHaveBeenCalledTimes(1);

    await state.loadTargets({ force: true });
    expect(fetchTargetsMock).toHaveBeenCalledTimes(2);
  });

  it('shares an in-flight target request', async () => {
    let resolveTargets!: (value: StorageTargetDto[]) => void;
    fetchTargetsMock.mockReturnValue(
      new Promise<StorageTargetDto[]>((resolve) => {
        resolveTargets = resolve;
      }),
    );
    const state = createComputerState();

    const first = state.loadTargets();
    const second = state.loadTargets();
    expect(fetchTargetsMock).toHaveBeenCalledTimes(1);

    resolveTargets([target()]);
    await Promise.all([first, second]);
    expect(state.targets.value).toHaveLength(1);
  });

  it('keeps the refreshed storage quota when an older request finishes later', async () => {
    let resolveOld!: (value: StorageTargetDto[]) => void;
    fetchTargetsMock
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
      )
      .mockResolvedValueOnce([target({ nanika_used_bytes: 10 })]);
    const state = createComputerState();
    const oldRequest = state.loadTargets();

    await state.loadTargets({ force: true });
    resolveOld([target({ nanika_used_bytes: 50 })]);
    await oldRequest;

    expect(state.targets.value[0]?.nanikaUsedBytes).toBe(10);
    expect(state.loading.value).toBe(false);
  });

  it('reports a friendly error when targets fail to load', async () => {
    fetchTargetsMock.mockRejectedValue(new Error('offline'));
    const state = createComputerState();

    await state.loadTargets();

    expect(state.error.value).toBe('Não foi possível carregar os dispositivos e unidades.');
    expect(state.loading.value).toBe(false);
  });

  it('opens a ready target, maps entries and builds breadcrumbs/history', async () => {
    fetchTargetsMock.mockResolvedValue([target()]);
    fetchTreeMock.mockResolvedValue(
      page({
        folders: [folder(10, 'Fotos')],
        files: [file(20, 'imagem.jpg')],
        has_more: true,
      }),
    );
    const state = createComputerState();
    await state.loadTargets();

    await state.openTarget(state.targets.value[0]!);

    expect(state.selectedTarget.value?.key).toBe('local:1');
    expect(state.currentFolderId.value).toBeNull();
    expect(state.files.value).toHaveLength(2);
    expect(state.files.value[0]).toMatchObject({
      id: 10,
      kind: 'folder',
      decryptedName: 'Fotos',
      storageProvider: 'local',
    });
    expect(state.files.value[1]).toMatchObject({
      id: 20,
      kind: 'file',
      decryptedName: 'imagem.jpg',
      sizeFormatted: '1.2 KB',
      owner: 'eu',
    });
    expect(state.hasMore.value).toBe(true);
    expect(state.canGoUp.value).toBe(true);
    expect(state.currentPath.value.map((segment) => segment.name)).toEqual([
      'Nanika',
      'Este Computador',
      'Local',
    ]);
  });

  it('does not open targets that are not ready', async () => {
    fetchTargetsMock.mockResolvedValue([target({ status: 'unlinking' })]);
    const state = createComputerState();
    await state.loadTargets();

    await state.openTarget(state.targets.value[0]!);

    expect(state.selectedTarget.value).toBeNull();
    expect(fetchTreeMock).not.toHaveBeenCalled();
  });

  it('reuses the custom folder icon and color from the Drive catalog while unlocked', async () => {
    const catalog = ref([
      {
        id: 10,
        kind: 'folder' as const,
        encryptedName: 'enc-Fotos',
        decryptedName: null,
        encryptedIcon: 'enc-folder-music:blue',
        parentId: null,
        sizeBytes: 0,
      },
    ]);
    fetchTargetsMock.mockResolvedValue([target()]);
    fetchTreeMock.mockResolvedValue(page({ folders: [folder(10, 'Fotos')] }));
    const state = createComputerState({ catalog });

    await state.openRoute('local:1', null);
    expect(state.files.value[0]?.folderIcon).toBe('folder-music:blue');

    vaultMockState.unlocked.value = false;
    expect(state.files.value[0]?.folderIcon).toBeNull();
    expect(state.files.value[0]?.encryptedIcon).toBe('enc-folder-music:blue');

    vaultMockState.unlocked.value = true;
    await state.refresh();
    expect(state.files.value[0]?.folderIcon).toBe('folder-music:blue');
  });

  it('opens folders, goes up, back and forward preserving the location', async () => {
    fetchTargetsMock.mockResolvedValue([target()]);
    fetchTreeMock.mockImplementation(async (_provider, _id, folderId) => {
      if (folderId === 10) {
        return page({ folders: [folder(11, 'Sub', 10)], files: [file(21, 'a.png', 10)] });
      }
      return page({ folders: [folder(10, 'Fotos')], files: [file(20, 'raiz.jpg')] });
    });
    const state = createComputerState();
    await state.loadTargets();
    await state.openTarget(state.targets.value[0]!);

    await state.openFolder(state.files.value[0]!);
    expect(state.currentFolderId.value).toBe(10);
    expect(state.currentPath.value.at(-1)?.name).toBe('Fotos');
    expect(state.canGoBack.value).toBe(true);

    await state.openFolder(state.files.value.find((entry) => entry.id === 11)!);
    expect(state.currentFolderId.value).toBe(11);
    expect(state.currentPath.value.at(-1)?.name).toBe('Sub');

    await state.goUp();
    expect(state.currentFolderId.value).toBe(10);

    await state.goBack();
    expect(state.currentFolderId.value).toBe(11);
    await state.goBack();
    expect(state.currentFolderId.value).toBe(10);
    await state.goBack();
    expect(state.currentFolderId.value).toBeNull();

    await state.goForward();
    expect(state.currentFolderId.value).toBe(10);
  });

  it('does not open files as folders or folders without a target', async () => {
    fetchTargetsMock.mockResolvedValue([target()]);
    fetchTreeMock.mockResolvedValue(page({ files: [file(20, 'a.jpg')] }));
    const state = createComputerState();
    await state.loadTargets();
    await state.openTarget(state.targets.value[0]!);

    await state.openFolder(state.files.value[0]!);
    expect(state.currentFolderId.value).toBeNull();

    const root = createComputerState();
    await root.openFolder({ ...state.files.value[0]!, kind: 'folder' });
    expect(root.currentFolderId.value).toBeNull();
  });

  it('goes back to the computer root and reloads targets', async () => {
    fetchTargetsMock.mockResolvedValue([target()]);
    const state = createComputerState();
    await state.loadTargets();
    await state.openTarget(state.targets.value[0]!);

    await state.goUp();

    expect(state.selectedTarget.value).toBeNull();
    expect(state.canGoUp.value).toBe(false);
    expect(fetchTargetsMock).toHaveBeenCalledTimes(1);
  });

  it('loads additional pages without duplicating folders or skewing file offset', async () => {
    fetchTargetsMock.mockResolvedValue([target()]);
    fetchTreeMock.mockImplementation(async (_provider, _storageId, folderId, _limit, offset) => {
      if (folderId === 10) return page();
      if (offset === 0) {
        return page({ folders: [folder(10, 'Fotos')], files: [file(1, 'a.jpg')], has_more: true });
      }
      return page({ folders: [folder(10, 'Fotos')], files: [file(2, 'b.jpg')], has_more: false });
    });
    const state = createComputerState();
    await state.loadTargets();
    await state.openTarget(state.targets.value[0]!);
    expect(state.hasMore.value).toBe(true);

    await state.loadMore();
    expect(fetchTreeMock).toHaveBeenCalledWith('local', null, null, 50, 1);
    expect(state.files.value.map((entry) => `${entry.kind}:${entry.id}`)).toEqual([
      'folder:10',
      'file:1',
      'file:2',
    ]);
    expect(state.hasMore.value).toBe(false);

    const callsBeforeNoop = fetchTreeMock.mock.calls.length;
    await state.loadMore();
    expect(fetchTreeMock).toHaveBeenCalledTimes(callsBeforeNoop);
  });

  it('navigates by typed address and ignores invalid destinations', async () => {
    fetchTargetsMock.mockResolvedValue([
      target(),
      target({ key: 'broken', label: 'Offline', status: 'unlinking' }),
    ]);
    fetchTreeMock.mockImplementation(async (_provider, _id, folderId) => {
      if (folderId === 10) return page({ files: [file(21, 'dentro.jpg', 10)] });
      return page({ folders: [folder(10, 'Fotos')], files: [] });
    });
    const state = createComputerState();
    await state.loadTargets();

    await state.navigateAddress('Nanika > Este Computador > Local > Fotos');
    expect(state.selectedTarget.value?.key).toBe('local:1');
    expect(state.currentFolderId.value).toBe(10);

    await state.navigateAddress('Offline');
    expect(state.selectedTarget.value?.key).toBe('local:1');

    await state.navigateAddress('Missing');
    expect(state.selectedTarget.value?.key).toBe('local:1');

    await state.navigateAddress('Este Computador');
    expect(state.selectedTarget.value).toBeNull();
  });

  it('refreshes targets or the current folder as appropriate', async () => {
    fetchTargetsMock.mockResolvedValue([target()]);
    const state = createComputerState();

    await state.refresh();
    expect(fetchTargetsMock).toHaveBeenCalledTimes(1);

    await state.refresh();
    expect(fetchTargetsMock).toHaveBeenCalledTimes(2);

    await state.openTarget(state.targets.value[0]!);
    fetchTreeMock.mockClear();
    await state.refresh();
    expect(fetchTreeMock).toHaveBeenCalledTimes(1);
  });

  it('maps folder previews to image/video files and tolerates preview failures', async () => {
    fetchTargetsMock.mockResolvedValue([target()]);
    fetchTreeMock.mockImplementation(async (_provider, _id, folderId) => {
      if (folderId === 10) {
        if (fetchTreeMock.mock.calls.filter((call) => call[2] === 10).length > 1) {
          throw new Error('preview failed');
        }
        return page({
          files: [file(30, 'preview.jpg'), file(31, 'doc.pdf', 10, 'application/pdf')],
        });
      }
      if (folderId === 11) {
        return page({ files: [file(32, 'video.mp4', 11, 'video/mp4')] });
      }
      return page({ folders: [folder(10, 'Fotos'), folder(11, 'Vídeos')], files: [] });
    });
    const state = createComputerState();
    await state.loadTargets();
    await state.openTarget(state.targets.value[0]!);

    expect(state.loading.value).toBe(false);
    await vi.waitFor(() =>
      expect(state.folderPreviewFiles.value.map((entry) => entry.id).sort()).toEqual([30, 32]),
    );
  });

  it('leaves names null when the vault is locked', async () => {
    vaultMockState.unlocked.value = false;
    fetchTargetsMock.mockResolvedValue([target()]);
    fetchTreeMock.mockResolvedValue(page({ folders: [folder(10, 'Fotos')] }));
    const state = createComputerState();
    await state.loadTargets();

    await state.openTarget(state.targets.value[0]!);

    expect(state.files.value[0]?.decryptedName).toBeNull();
    expect(decryptNameMock).not.toHaveBeenCalled();
  });

  it('removes decrypted file and breadcrumb names when the vault locks', async () => {
    fetchTargetsMock.mockResolvedValue([target()]);
    fetchTreeMock.mockImplementation(async (_provider, _storageId, folderId) =>
      folderId === 10
        ? page({ files: [file(20, 'pessoal.jpg')] })
        : page({ folders: [folder(10, 'Fotos')] }),
    );
    const state = createComputerState();
    await state.loadTargets();
    await state.openTarget(state.targets.value[0]!);
    await state.openFolder(state.files.value[0]!);

    expect(state.files.value[0]?.decryptedName).toBe('pessoal.jpg');
    expect(state.currentPath.value.at(-1)?.name).toBe('Fotos');
    vaultMockState.unlocked.value = false;
    expect(state.files.value[0]?.decryptedName).toBeNull();
    expect(state.currentPath.value.at(-1)?.name).toBe('enc-Fotos');
    expect(state.folderPreviewFiles.value).toEqual([]);

    vaultMockState.unlocked.value = true;
    await state.refresh();
    expect(state.currentPath.value.at(-1)?.name).toBe('Fotos');
  });

  it('reports a friendly error when a page cannot be loaded', async () => {
    fetchTargetsMock.mockResolvedValue([target()]);
    fetchTreeMock.mockRejectedValue(new Error('boom'));
    const state = createComputerState();
    await state.loadTargets();

    await state.openTarget(state.targets.value[0]!);

    expect(state.error.value).toBe('Não foi possível abrir esta unidade.');
    expect(state.loading.value).toBe(false);
    expect(state.files.value).toEqual([]);
  });

  it('resets to home and clears history/files', async () => {
    fetchTargetsMock.mockResolvedValue([target()]);
    const state = createComputerState();
    await state.loadTargets();
    await state.openTarget(state.targets.value[0]!);

    await state.openHome({ refreshTargets: false });

    expect(state.selectedTarget.value).toBeNull();
    expect(state.files.value).toEqual([]);
    expect(state.canGoBack.value).toBe(false);
    expect(state.canGoForward.value).toBe(false);
  });
});
