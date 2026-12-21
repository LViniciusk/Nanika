import { describe, it, expect, vi, beforeEach } from 'vitest';
import _sodium from 'libsodium-wrappers-sumo';
import { createDriveState, type DriveEntry } from './drive-state';
import {
  type DriveApi,
  type FetchTreeOptions,
  type TreeResponse,
} from '@/entities/drive-entry/api/drive-api';
import { createVaultSession, type VaultSession } from '@/entities/vault/model/vault-session';
import { createAuthState } from '@/entities/session/model/auth-state';
import { deriveMasterKeyDirect } from '@/shared/crypto/master-key';
import { decryptName, wrapVaultKey } from '@/shared/crypto/kasumi-crypto';
import { ApiError } from '@/shared/api/api-client';
import * as appConfig from '@/shared/config/app-config';

describe('DriveState', () => {
  let authState: ReturnType<typeof createAuthState>;
  let currentToken: string | null = 'test-token';
  let currentSessionIdentity: { userId: string; jti: string } | null = {
    userId: 'user-1',
    jti: 'jti-1',
  };
  let isVaultInit = true;
  let sessionInvalidatedCallbacks: Array<() => void> = [];

  const mockAuthSession = {
    getToken: () => currentToken,
    getSessionIdentity: () => currentSessionIdentity,
    isVaultInitialized: () => isVaultInit,
    setIsVaultInitialized: (v: boolean) => {
      isVaultInit = v;
    },
    onSessionInvalidated: (cb: () => void) => {
      sessionInvalidatedCallbacks.push(cb);
      return () => {
        sessionInvalidatedCallbacks = sessionInvalidatedCallbacks.filter((c) => c !== cb);
      };
    },
    getApiClient: () => apiClientMock,
  };

  let apiClientMock: any;
  let vaultSession: VaultSession;
  let driveApiMock: DriveApi;
  let driveState: ReturnType<typeof createDriveState>;

  async function unlockVault(phrase = 'Phrase123!'): Promise<void> {
    const masterKey = await deriveMasterKeyDirect(phrase, 'alice@test.com');
    const realVaultKey = new Uint8Array(32).fill(7);
    const wrapped = await wrapVaultKey(realVaultKey, masterKey);
    masterKey.fill(0);

    vi.mocked(apiClientMock.get).mockImplementation(async (path: string) => {
      if (path === '/api/vault/verification') {
        return { vault_verification: wrapped };
      }
      return {};
    });

    await vaultSession.unlockVault(phrase);
  }

  beforeEach(async () => {
    localStorage.removeItem('nanika:drive-view');
    await _sodium.ready;
    currentToken = 'test-token';
    currentSessionIdentity = { userId: 'user-1', jti: 'jti-1' };
    isVaultInit = true;
    sessionInvalidatedCallbacks = [];

    authState = createAuthState();
    authState.setAuthenticated({ email: 'alice@test.com', name: 'Alice', picture: '' }, true);

    apiClientMock = {
      request: vi.fn(),
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      delete: vi.fn(),
    };

    vaultSession = createVaultSession({
      apiClient: apiClientMock,
      authSession: mockAuthSession as any,
      authState,
      deriveKeyFn: deriveMasterKeyDirect,
    });

    driveApiMock = {
      fetchTree: vi.fn(),
      fetchQuota: vi.fn().mockResolvedValue({
        used_bytes: 0,
        max_bytes: 10 * 1024 * 1024 * 1024,
        gdrive_used_bytes: 0,
        gdrive_max_bytes: 0,
      }),
      fetchStorageTargets: vi.fn().mockResolvedValue([]),
      fetchPinnedFolders: vi.fn().mockResolvedValue([]),
      pinFolder: vi.fn().mockResolvedValue(undefined),
      unpinFolder: vi.fn().mockResolvedValue(undefined),
      createFolder: vi.fn(),
      mutateBatch: vi.fn(async ({ items }) => items.map(() => ({}))),
      updateFile: vi.fn(),
      updateFolder: vi.fn(),
      trashFile: vi.fn(),
      trashFolder: vi.fn(),
      batchTrashFiles: vi.fn(),
      batchTrashFolders: vi.fn(),
      fetchTrash: vi.fn(),
      restoreFile: vi.fn(),
      restoreFolder: vi.fn(),
      hardDeleteFile: vi.fn(),
      hardDeleteFolder: vi.fn(),
      batchPermanentDeleteFiles: vi.fn(),
      batchPermanentDeleteFolders: vi.fn(),
      emptyTrash: vi.fn(),
      getTrashRetention: vi.fn().mockResolvedValue({ days: 30 }),
      setTrashRetention: vi.fn().mockResolvedValue({ days: 30 }),
      fetchStorageTree: vi.fn(),
      startStorageMove: vi.fn(),
      getActiveStorageMoves: vi.fn().mockResolvedValue({ moves: [] }),
      getStorageMove: vi.fn(),
      pauseStorageMove: vi.fn(),
      resumeStorageMove: vi.fn(),
      cancelStorageMove: vi.fn(),
      clearStorageMove: vi.fn(),
      reportStorageMoveFailure: vi.fn(),
      reportStorageMoveProgress: vi.fn(),
      getStorageMoveSource: vi.fn(),
      downloadStorageMoveSourceRange: vi.fn(),
      getStorageMoveUploadedChunks: vi.fn(),
      uploadStorageMoveChunk: vi.fn(),
      markStorageMoveTargetUploaded: vi.fn(),
      reconcileStorageMove: vi.fn(),
      createStorageMoveGoogleSession: vi.fn(),
      completeStorageMove: vi.fn(),
      getLinkedGoogleAccounts: vi.fn().mockResolvedValue([]),
      generateGoogleState: vi.fn(),
      linkGoogleDrive: vi.fn(),
      unlinkGoogleAccount: vi.fn(),
      getExternalDownloadCredentials: vi.fn(),
      createExternalUploadSession: vi.fn(),
      finalizeExternalUpload: vi.fn(),
      cancelExternalUpload: vi.fn(),
    };

    driveState = createDriveState({
      driveApi: driveApiMock,
      vaultSession,
      authSession: mockAuthSession as any,
      authState,
    });
  });

  describe('loadTree and entry parsing', () => {
    it('opens folder windows, preserves covers and only fetches the full account for a global search', async () => {
      await unlockVault();
      vi.spyOn(vaultSession, 'decryptMetadataName').mockImplementation(async (name) => name);
      const fetch = vi.mocked(driveApiMock.fetchTree);
      const folders = [
        { id: 9, parent_id: null, encrypted_name: 'top' },
        { id: 10, parent_id: 9, encrypted_name: 'nested' },
      ];
      const file = (id: number, folder_id: number) => ({
        id,
        folder_id,
        encrypted_name: 'file' + id,
        encrypted_fdk: 'fdk',
        is_hidden: false,
        size_bytes: 2,
        external_storage_id: null,
        storage_provider: 'local' as const,
      });
      const all = [file(11, 9), file(12, 10), file(13, 10)];
      let finish!: (page: TreeResponse) => void;
      fetch
        .mockResolvedValueOnce({
          folderScope: 0,
          folders: folders.slice(0, 1),
          files: all.slice(0, 1),
          revision: 'initial',
          has_more: false,
        })
        .mockResolvedValueOnce({
          folderScope: 9,
          folders,
          files: all.slice(0, 2),
          revision: 'sub',
          has_more: false,
        })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        );
      await driveState.loadTree({ ready: vi.fn() });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(driveState.catalogComplete?.value).toBe(false);
      expect(driveState.entries.value.map((e) => e.id)).toEqual([9, 11]);
      await driveState.navigateTo(9);
      expect(fetch.mock.calls[1]?.[0]?.folderScope).toBe(9);
      expect(driveState.currentEntries.value.map((e) => e.id).sort()).toEqual([-9999, 10, 11]);
      driveState.setSearchQuery('file1');
      driveState.setSearchQuery('file13');
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(fetch.mock.calls[2]?.[0]?.folderScope).toBeUndefined();
      expect(driveState.catalogProgress?.value).toContain('parciais');
      finish({ revision: 'full', folders, files: all, has_more: false });
      expect(await driveState.ensureFullCatalog?.()).toBe(true);
      expect(driveState.currentEntries.value.map((e) => e.id)).toEqual([13]);
      expect(driveState.catalogProgress?.value).toBeNull();
    });

    it('cancels a slow folder open on Back even when the previous window is still on screen', async () => {
      const fetch = vi.mocked(driveApiMock.fetchTree);
      const folders = [{ id: 7, parent_id: null, encrypted_name: 'top' }];
      const root = { folderScope: 0, folders, revision: 'root', files: [], has_more: false };
      let finish!: (page: TreeResponse) => void;
      fetch
        .mockResolvedValueOnce(root)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        )
        .mockResolvedValueOnce(root);
      await driveState.loadTree({ ready: vi.fn() });
      const navigating = driveState.navigateTo(7);
      const signal = fetch.mock.calls.at(-1)?.[0]?.signal;
      await driveState.goBack();
      expect(signal?.aborted).toBe(true);
      finish({
        ...root,
        folderScope: 7,
        folders: [...folders, { id: 8, parent_id: 7, encrypted_name: 'late' }],
      });
      await navigating;
      expect(driveState.currentFolderId.value).toBeNull();
      expect(driveState.entries.value.map((e) => e.id)).toEqual([7]);
      expect(driveState.catalogProgress?.value).toBeNull();
    });

    it('paginates a folder-only window and abandons its continuation on lock', async () => {
      await unlockVault();
      vi.spyOn(vaultSession, 'decryptMetadataName').mockImplementation(async (name) => name);
      const fetch = vi.mocked(driveApiMock.fetchTree);
      const first = {
        folderScope: 0,
        revision: 'r',
        folders: [{ id: 19, parent_id: null, encrypted_name: 'a' }],
        files: [],
        scopeCursor: { files: 0, folders: 19 },
        has_more: true,
      };
      let finish!: (page: TreeResponse) => void;
      const next = new Promise<TreeResponse>((resolve) => {
        finish = resolve;
      });
      fetch.mockResolvedValueOnce(first).mockImplementationOnce(() => next);
      const loading = driveState.loadTree({ ready: vi.fn() });
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      expect(fetch.mock.calls[1]![0]).toMatchObject({
        afterId: 0,
        afterFolderId: 19,
        folderScope: 0,
      });
      expect(driveState.catalogProgress?.value).toContain('Seleção limitada');
      vaultSession.lockVault();
      expect(fetch.mock.calls[1]![0]?.signal?.aborted).toBe(true);
      finish({
        folderScope: 0,
        folders: [{ id: 20, parent_id: null, encrypted_name: 'late' }],
        files: [],
        has_more: false,
      });
      await loading;
      expect(driveState.entries.value.map((e) => [e.id, e.decryptedName])).toEqual([[19, null]]);
      expect(driveState.catalogProgress?.value).toBeNull();
    });

    it('does not retry a missing deep link or drop a valid folder when a new scope fails', async () => {
      const fetch = vi.mocked(driveApiMock.fetchTree);
      fetch
        .mockResolvedValueOnce({
          folderScope: 42,
          folderMissing: true,
          folders: [],
          files: [],
          has_more: false,
        })
        .mockResolvedValueOnce({
          folderScope: 0,
          revision: 'root',
          folders: [{ id: 8, parent_id: null, encrypted_name: 'top' }],
          files: [],
          has_more: false,
        })
        .mockRejectedValueOnce(Error('offline'));
      await driveState.loadTree({ folderId: 42, ready: vi.fn() });
      expect(await driveState.resolveFolder?.(42)).toBe(false);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(await driveState.resolveFolder?.(9)).toBe(false);
      expect(driveState.error.value).toBe('offline');
      expect(driveState.entries.value.map((e) => e.id)).toEqual([8]);
    });

    it('commits a 501-change refresh only after the last page and keeps unaffected entries', async () => {
      const fetch = vi.mocked(driveApiMock.fetchTree);
      const folder = (id: number) => ({ id, parent_id: null, encrypted_name: 'folder' + id });
      fetch.mockResolvedValueOnce({
        revision: 'start',
        folders: [folder(1), folder(502)],
        files: [],
        has_more: false,
      });
      await driveState.loadTree();
      const previous = driveState.entries.value;
      let release!: (page: TreeResponse) => void;
      const pending = new Promise<TreeResponse>((resolve) => {
        release = resolve;
      });
      const ids = Array.from({ length: 500 }, (_, i) => i + 1);
      fetch
        .mockResolvedValueOnce({
          revision: 'head',
          delta: { files: [], folders: ids },
          folders: ids.slice(1).map(folder),
          files: [],
          has_more: true,
          deltaCursor: '1.500',
        })
        .mockReturnValueOnce(pending);
      const refresh = driveState.loadTree({ silent: true });
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
      expect(fetch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          since: 'start',
          until: 'head',
          afterChange: '1.500',
        }),
      );
      expect(driveState.entries.value).toBe(previous);
      release({
        revision: 'head',
        delta: { files: [], folders: [501] },
        folders: [folder(501)],
        files: [],
        has_more: false,
      });
      await refresh;
      expect(driveState.entries.value).toHaveLength(501);
      expect(driveState.entries.value[0]).toBe(previous[1]);
      expect(driveState.entries.value.at(-1)?.id).toBe(501);
      fetch.mockResolvedValueOnce({
        revision: 'next',
        delta: { files: [], folders: [] },
        folders: [],
        files: [],
        has_more: false,
      });
      await driveState.loadTree();
      expect(fetch).toHaveBeenLastCalledWith(expect.objectContaining({ since: 'head' }));
    });

    it.each(['restart', 'stalled', 'new-revision', 'aborted', 'offline'])(
      'discards partially applied changes on %s',
      async (problem) => {
        const fetch = vi.mocked(driveApiMock.fetchTree);
        const folder = (id: number) => ({ id, parent_id: null, encrypted_name: 'f' + id });
        fetch.mockResolvedValueOnce({
          revision: 'start',
          folderScope: 0,
          folders: [folder(1)],
          files: [],
          has_more: false,
        });
        await driveState.loadTree({ folderId: 0 });
        const view = driveState.entries.value;
        fetch
          .mockResolvedValueOnce({
            folderScope: 0,
            revision: 'head',
            delta: { files: [1], folders: [] },
            deltaCursor: '0.1',
            files: [],
            folders: [],
            has_more: true,
          })
          .mockImplementationOnce(async (options) => {
            if (problem === 'restart')
              return {
                revision: 'full',
                folderScope: 0,
                folders: [folder(99)],
                files: [],
                has_more: false,
              };
            if (problem === 'aborted') driveState.clearDecryptedPresentationData();
            if (problem === 'offline') throw Error('offline');
            return {
              revision: problem === 'new-revision' ? 'later' : 'head',
              folderScope: options?.folderScope,
              delta: { files: [problem === 'stalled' ? 1 : 2], folders: [2] },
              files: [],
              folders: [folder(2)],
              has_more: false,
            };
          });
        await driveState.loadTree({ silent: true });
        expect(fetch).toHaveBeenLastCalledWith(
          expect.objectContaining({
            since: 'start',
            until: 'head',
            afterChange: '0.1',
            folderScope: 0,
          }),
        );
        expect(driveState.entries.value.map((entry) => entry.id)).toEqual(
          problem === 'restart' ? [99] : [1],
        );
        if (problem === 'aborted' || problem === 'restart')
          expect(driveState.error.value).toBeNull();
        else {
          expect(driveState.entries.value).toBe(view);
          expect(driveState.error.value).toMatch(/offline|INVALID_TREE_RESPONSE/);
          fetch.mockResolvedValueOnce({
            revision: 'next',
            folderScope: 0,
            delta: { files: [], folders: [] },
            files: [],
            folders: [],
            has_more: false,
          });
          await driveState.loadTree({ silent: true });
          expect(fetch).toHaveBeenLastCalledWith(expect.objectContaining({ since: 'start' }));
        }
      },
    );

    it('reduces a 10k refresh from twenty pages to one, applies tombstones and isolates accounts', async () => {
      const fetch = vi.mocked(driveApiMock.fetchTree);
      const file = (id: number) => ({
        id,
        folder_id: null,
        encrypted_name: 'cipher' + id,
        encrypted_fdk: 'wrapped',
        size_bytes: 123,
        external_storage_id: null,
        is_hidden: false,
        storage_provider: 'local' as const,
      });
      fetch.mockImplementation(async (opts = {}) => ({
        revision: 'initial',
        folders: [{ id: 1, parent_id: null, encrypted_name: 'folder' }],
        files: Array.from({ length: 500 }, (_, i) => file((opts.afterId ?? 0) + i + 1)),
        has_more: (opts.afterId ?? 0) < 9500,
      }));
      await driveState.loadTree();
      expect(fetch).toHaveBeenCalledTimes(20);
      const view = driveState.entries.value;
      expect(view.length).toBe(10001);
      fetch.mockClear().mockResolvedValue({
        revision: 'next',
        delta: { folders: [], files: [] },
        folders: [],
        files: [],
        has_more: false,
      });
      await driveState.loadTree({ silent: true });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(expect.objectContaining({ since: 'initial' }));
      expect(driveState.entries.value).toBe(view);
      fetch.mockResolvedValue({
        revision: 'edited',
        delta: { folders: [1], files: [1, 2, 10001] },
        folders: [],
        files: [{ ...file(2), encrypted_name: 'changed' }, file(10001)],
        has_more: false,
      });
      await driveState.loadTree();
      expect(fetch).toHaveBeenLastCalledWith(expect.objectContaining({ since: 'next' }));
      expect(driveState.entries.value.length).toBe(10000);
      expect(driveState.entries.value[0]).toMatchObject({ id: 2, encryptedName: 'changed' });
      expect(driveState.entries.value.at(-1)?.id).toBe(10001);
      expect(driveState.entries.value[1]).toBe(view[3]);
      expect(driveState.entries.value.at(-2)).toBe(view.at(-1));
      currentSessionIdentity = { userId: 'other', jti: 'other' };
      fetch.mockResolvedValue({ folders: [], files: [], has_more: false });
      await driveState.loadTree();
      expect(fetch.mock.calls.at(-1)?.[0]?.since).toBeUndefined();
      expect(driveState.entries.value).toEqual([]);
    });

    it('keeps only untouched views across a typed delta, a rename, a move and an icon edit', async () => {
      await unlockVault();
      const encrypt = (name: string) => vaultSession.encryptMetadataName(name);
      const folder = {
        id: 3,
        parent_id: null,
        encrypted_name: await encrypt('Docs'),
        encrypted_icon: await encrypt('book'),
      };
      const file = {
        id: 3,
        folder_id: null,
        encrypted_name: await encrypt('one'),
        size_bytes: 7,
        encrypted_fdk: 'v',
        external_storage_id: null,
        is_hidden: false,
        storage_provider: 'local' as const,
      };
      const untouched = { ...file, id: 4, encrypted_name: await encrypt('two') };
      const fetch = vi.mocked(driveApiMock.fetchTree);
      fetch.mockResolvedValueOnce({
        revision: 'before',
        folders: [folder],
        files: [file, untouched],
        has_more: false,
      });
      await driveState.loadTree();
      const [oldFolder, oldFile, kept] = driveState.entries.value;
      expect(oldFolder?.folderIcon).toBe('book');
      expect(oldFile?.decryptedName).toBe('one');
      fetch.mockResolvedValueOnce({
        revision: 'next',
        delta: { folders: [3, 4], files: [3] },
        folders: [
          { ...folder, encrypted_icon: await encrypt('star') },
          { ...folder, id: 4, encrypted_name: await encrypt('Image') },
        ],
        files: [
          {
            ...file,
            encrypted_name: await encrypt('three'),
            folder_id: 3,
            size_bytes: 9,
            has_active_public_share: true,
          },
        ],
        has_more: false,
      });
      await driveState.loadTree();
      const updated = driveState.entries.value;
      expect(updated[0]).not.toBe(oldFolder);
      expect(updated[0]?.folderIcon).toBe('star');
      expect(updated[1]?.kind).toBe('folder');
      expect(updated[2]).not.toBe(oldFile);
      expect(updated[2]).toMatchObject({
        parentId: 3,
        sizeBytes: 9,
        hasActivePublicShare: true,
        decryptedName: null,
      });
      expect(updated[3]).toBe(kept);
      await driveState.navigateTo(3);
      expect(updated[2]?.decryptedName).toBe('three');
      await driveState.navigateTo(null);
      driveState.setSearchQuery('four');
      fetch.mockResolvedValueOnce({
        revision: 'renamed',
        delta: { folders: [], files: [3] },
        folders: [],
        files: [{ ...file, encrypted_name: await encrypt('four'), folder_id: 3 }],
        has_more: false,
      });
      await driveState.loadTree();
      expect(driveState.currentEntries.value.map((e) => e.decryptedName)).toEqual(['four']);
      await driveState.navigateTo(3);
      driveState.toggleSelection('file', 3);
      fetch.mockResolvedValueOnce({
        revision: 'deleted',
        delta: { folders: [3], files: [3] },
        folders: [],
        files: [],
        has_more: false,
      });
      await driveState.loadTree();
      expect(driveState.currentFolderId.value).toBeNull();
      expect(driveState.selectedKeys.value.size).toBe(0);
      expect(driveState.entries.value[1]).toBe(kept);
      vaultSession.lockVault();
      expect(driveState.entries.value[1]).not.toBe(kept);
      expect(driveState.entries.value.every((e) => !e.decryptedName && !e.folderIcon)).toBe(true);
    });

    it('clears a previous view immediately if the session changes while the next request fails', async () => {
      await unlockVault();
      const encrypted_name = await vaultSession.encryptMetadataName('Private');
      const fetch = vi.mocked(driveApiMock.fetchTree);
      fetch.mockResolvedValueOnce({
        revision: 'before',
        folders: [{ id: 1, parent_id: null, encrypted_name }],
        files: [],
        has_more: false,
      });
      await driveState.loadTree();
      expect(driveState.entries.value[0]?.decryptedName).toBe('Private');
      currentSessionIdentity = { userId: 'user-1', jti: 'different' };
      fetch.mockRejectedValueOnce(new Error('offline'));
      await driveState.loadTree();
      expect(fetch.mock.calls.at(-1)?.[0]?.since).toBeUndefined();
      expect(driveState.entries.value).toEqual([]);
    });

    it('publishes a completed upload by id and preserves it through an older tree load', async () => {
      await unlockVault();
      let finishTree!: (tree: TreeResponse) => void;
      vi.mocked(driveApiMock.fetchTree).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishTree = resolve;
          }),
      );
      const staleTree = driveState.loadTree();
      const uploaded: DriveEntry = {
        kind: 'file',
        id: 24,
        parentId: null,
        encryptedName: 'enc',
        decryptedName: 'enviado.bin',
        sizeBytes: 24,
      };
      driveState.publishUploadedFiles([uploaded, uploaded]);
      expect(driveApiMock.fetchTree).toHaveBeenCalledTimes(1);
      expect(driveApiMock.fetchTree).toHaveBeenCalledWith(
        expect.objectContaining({ fileLimit: 500 }),
      );
      expect(driveState.entries.value).toMatchObject([{ id: 24, decryptedName: 'enviado.bin' }]);
      finishTree({ folders: [], files: [], has_more: false });
      await staleTree;
      expect(driveState.entries.value).toMatchObject([{ id: 24, decryptedName: 'enviado.bin' }]);
    });
    it('loads empty tree when backend returns no folders and no files', async () => {
      await unlockVault();
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [],
        files: [],
        has_more: false,
      });

      await driveState.loadTree();

      expect(driveState.entries.value).toEqual([]);
      expect(driveState.currentEntries.value).toEqual([]);
      expect(driveState.isLoading.value).toBe(false);
    });

    it('loads and decrypts folders and files with proper kind and parentId', async () => {
      await unlockVault();
      const encFolder = await vaultSession.encryptMetadataName('Projetos');
      const encFile = await vaultSession.encryptMetadataName('relatorio.pdf');

      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [{ id: 10, parent_id: null, encrypted_name: encFolder }],
        files: [
          {
            id: 20,
            folder_id: null,
            encrypted_name: encFile,
            size_bytes: 1024,
            encrypted_fdk: 'fdk-1',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
            mime_type: 'application/pdf',
          },
        ],
        has_more: false,
      });

      await driveState.loadTree();

      expect(driveState.entries.value).toHaveLength(2);
      const folderEntry = driveState.entries.value.find((e) => e.kind === 'folder');
      const fileEntry = driveState.entries.value.find((e) => e.kind === 'file');

      expect(folderEntry?.decryptedName).toBe('Projetos');
      expect(folderEntry?.parentId).toBeNull();
      expect(fileEntry?.decryptedName).toBe('relatorio.pdf');
      expect(fileEntry?.sizeBytes).toBe(1024);
      expect(fileEntry?.mimeType).toBe('application/pdf');
    });

    it('filters out is_hidden files from currentEntries', async () => {
      await unlockVault();
      const encVisible = await vaultSession.encryptMetadataName('visible.txt');
      const encHidden = await vaultSession.encryptMetadataName('hidden.txt');

      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 1,
            folder_id: null,
            encrypted_name: encVisible,
            size_bytes: 100,
            encrypted_fdk: 'fdk1',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
          {
            id: 2,
            folder_id: null,
            encrypted_name: encHidden,
            size_bytes: 200,
            encrypted_fdk: 'fdk2',
            is_hidden: true,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });

      await driveState.loadTree();

      expect(driveState.entries.value).toHaveLength(2);
      expect(driveState.currentEntries.value).toHaveLength(1);
      expect(driveState.currentEntries.value[0]?.id).toBe(1);
    });

    it('paginates files until has_more=false and breaks if an empty page has has_more=true', async () => {
      await unlockVault();
      const enc1 = await vaultSession.encryptMetadataName('f1.txt');
      const enc2 = await vaultSession.encryptMetadataName('f2.txt');

      let callCount = 0;
      vi.mocked(driveApiMock.fetchTree).mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          return {
            folders: [],
            files: [
              {
                id: 1,
                folder_id: null,
                encrypted_name: enc1,
                size_bytes: 10,
                encrypted_fdk: 'fdk',
                is_hidden: false,
                storage_provider: 'local',
                external_storage_id: null,
              },
            ],
            has_more: true,
          };
        } else if (callCount === 2) {
          return {
            folders: [],
            files: [
              {
                id: 2,
                folder_id: null,
                encrypted_name: enc2,
                size_bytes: 20,
                encrypted_fdk: 'fdk',
                is_hidden: false,
                storage_provider: 'local',
                external_storage_id: null,
              },
            ],
            has_more: true,
          };
        } else {
          // Third call returns 0 files with has_more=true -> triggers error
          return {
            folders: [],
            files: [],
            has_more: true,
          };
        }
      });

      await driveState.loadTree();

      expect(callCount).toBe(3);
      expect(driveState.error.value).toMatch(/empty files page/i);
    });

    it('handles numeric ID collision between a file and a folder safely with compound keys', async () => {
      await unlockVault();
      const encFolder = await vaultSession.encryptMetadataName('Folder Same ID');
      const encFile = await vaultSession.encryptMetadataName('File Same ID');

      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [{ id: 55, parent_id: null, encrypted_name: encFolder }],
        files: [
          {
            id: 55,
            folder_id: null,
            encrypted_name: encFile,
            size_bytes: 100,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });

      await driveState.loadTree();

      expect(driveState.entries.value).toHaveLength(2);
      expect(driveState.entries.value.some((e) => e.kind === 'folder' && e.id === 55)).toBe(true);
      expect(driveState.entries.value.some((e) => e.kind === 'file' && e.id === 55)).toBe(true);
    });

    it('marks unreadable/tampered ciphertext as [Erro] Nome ilegivel', async () => {
      await unlockVault();
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [{ id: 1, parent_id: null, encrypted_name: 'tampered-base64-ciphertext' }],
        files: [],
        has_more: false,
      });

      await driveState.loadTree();

      expect(driveState.entries.value[0]?.decryptedName).toBe('[Erro] Nome ilegivel');
    });
  });

  describe('navigation and breadcrumbs', () => {
    beforeEach(async () => {
      await unlockVault();
      const encRootFolder = await vaultSession.encryptMetadataName('Documentos');
      const encSubFolder = await vaultSession.encryptMetadataName('Projetos');
      const encSubSubFolder = await vaultSession.encryptMetadataName('SaveBox');
      const encRootFile = await vaultSession.encryptMetadataName('root-file.txt');
      const encSubFile = await vaultSession.encryptMetadataName('sub-file.txt');

      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [
          { id: 10, parent_id: null, encrypted_name: encRootFolder },
          { id: 20, parent_id: 10, encrypted_name: encSubFolder },
          { id: 30, parent_id: 20, encrypted_name: encSubSubFolder },
        ],
        files: [
          {
            id: 101,
            folder_id: null,
            encrypted_name: encRootFile,
            size_bytes: 50,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
          {
            id: 102,
            folder_id: 10,
            encrypted_name: encSubFile,
            size_bytes: 100,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });

      await driveState.loadTree();
    });

    it('navigates to existing folder and computes breadcrumbs correctly', async () => {
      expect(driveState.currentFolderId.value).toBeNull();
      expect(driveState.currentPath.value).toEqual([{ id: null, name: 'Meu Drive' }]);
      expect(driveState.currentEntries.value.map((e) => e.decryptedName)).toContain('Documentos');
      expect(driveState.currentEntries.value.map((e) => e.decryptedName)).toContain(
        'root-file.txt',
      );

      await driveState.navigateTo(10);

      expect(driveState.currentFolderId.value).toBe(10);
      expect(driveState.canGoBack.value).toBe(true);
      expect(driveState.canGoUp.value).toBe(true);
      expect(driveState.canGoForward.value).toBe(false);

      expect(driveState.currentPath.value).toEqual([
        { id: null, name: 'Meu Drive' },
        { id: 10, name: 'Documentos' },
      ]);
      expect(driveState.currentEntries.value.map((e) => e.decryptedName)).toEqual([
        '..',
        'Projetos',
        'sub-file.txt',
      ]);

      await driveState.navigateTo(20);
      expect(driveState.currentPath.value).toEqual([
        { id: null, name: 'Meu Drive' },
        { id: 10, name: 'Documentos' },
        { id: 20, name: 'Projetos' },
      ]);
    });

    it('ignores navigateTo with invalid or non-existent folder id', () => {
      driveState.navigateTo(9999);
      expect(driveState.currentFolderId.value).toBeNull();
    });

    it('navigates up using navigateUp()', () => {
      driveState.navigateTo(10);
      driveState.navigateTo(20);
      expect(driveState.currentFolderId.value).toBe(20);

      driveState.navigateUp();
      expect(driveState.currentFolderId.value).toBe(10);

      driveState.navigateUp();
      expect(driveState.currentFolderId.value).toBeNull();

      driveState.navigateUp(); // already root, no-op
      expect(driveState.currentFolderId.value).toBeNull();
    });

    it('handles goBack() and goForward() history correctly', () => {
      driveState.navigateTo(10);
      driveState.navigateTo(20);

      driveState.goBack();
      expect(driveState.currentFolderId.value).toBe(10);
      expect(driveState.canGoForward.value).toBe(true);

      driveState.goBack();
      expect(driveState.currentFolderId.value).toBeNull();
      expect(driveState.canGoBack.value).toBe(false);

      driveState.goForward();
      expect(driveState.currentFolderId.value).toBe(10);

      driveState.goForward();
      expect(driveState.currentFolderId.value).toBe(20);
      expect(driveState.canGoForward.value).toBe(false);
    });

    it('detects cycles in folder parent relationships without infinite looping in currentPath', () => {
      // Artificially create a cycle: folder 10 -> 20 -> 10
      const folder10 = driveState.entries.value.find((e) => e.id === 10);
      if (folder10) {
        folder10.parentId = 20; // cycle: 20 parent is 10, 10 parent is 20
      }

      driveState.navigateTo(20);
      const path = driveState.currentPath.value;
      // Should terminate safely
      expect(path.length).toBeGreaterThanOrEqual(1);
      expect(path[0]?.id).toBeNull();
    });

    it('resets currentFolderId to null if the active folder no longer exists after refresh', async () => {
      driveState.navigateTo(10);
      expect(driveState.currentFolderId.value).toBe(10);

      // Backend returns empty list (e.g. folder 10 was deleted)
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [],
        files: [],
        has_more: false,
      });

      await driveState.loadTree();
      expect(driveState.currentFolderId.value).toBeNull();
    });
  });

  describe('createFolder', () => {
    beforeEach(async () => {
      await unlockVault();
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [],
        files: [],
        has_more: false,
      });
      await driveState.loadTree();
    });

    it('validates folder name rejecting empty or slash characters', async () => {
      await expect(driveState.createFolder('')).rejects.toThrow(/vazio/i);
      await expect(driveState.createFolder('Pasta/Sub')).rejects.toThrow(/inválid|invalid/i);
      await expect(driveState.createFolder('Pasta\\Sub')).rejects.toThrow(/inválid|invalid/i);
      await expect(driveState.createFolder('.')).rejects.toThrow('não pode ser');
      await expect(driveState.createFolder(' .. ')).rejects.toThrow('não pode ser');
      await expect(driveState.createFolder('a'.repeat(264))).rejects.toThrow('255 caracteres');
      expect(driveApiMock.createFolder).not.toHaveBeenCalled();
    });

    it('rejects a case variant of an existing folder in the same directory', async () => {
      vi.mocked(driveApiMock.createFolder).mockResolvedValue({ id: 88 });
      await driveState.createFolder('qa3-pasta');
      await expect(driveState.createFolder('QA3-PASTA')).rejects.toThrow('maiúsculas e minúsculas');
      expect(driveApiMock.createFolder).toHaveBeenCalledTimes(1);
    });

    it('trims new names and rejects exact duplicates across files and folders', async () => {
      vi.mocked(driveApiMock.createFolder).mockResolvedValue({ id: 88 });
      const existing: DriveEntry = {
        id: 89,
        kind: 'file',
        encryptedName: 'enc',
        decryptedName: 'Relatório',
        parentId: null,
        sizeBytes: 1,
      };
      driveState.entries.value = [existing];

      await expect(driveState.createFolder(' Relatório ')).rejects.toThrow('Já existe');
      await driveState.createFolder(' Minha pasta ');
      const folder = driveState.entries.value.find((entry) => entry.id === 88)!;
      expect(folder.decryptedName).toBe('Minha pasta');
      expect(await vaultSession.decryptMetadataName(folder.encryptedName)).toBe('Minha pasta');
      await expect(driveState.renameEntry(existing, ' minha pasta ')).rejects.toThrow('Já existe');
      await expect(driveState.assertNameAvailable('RELATÓRIO', null)).rejects.toThrow('Já existe');
      await expect(driveState.assertNameAvailable('RELATÓRIO', 88)).resolves.toBeUndefined();
      expect(driveApiMock.createFolder).toHaveBeenCalledTimes(1);
      expect(driveApiMock.updateFile).not.toHaveBeenCalled();
    });

    it('rejects a file rename beyond the name limit before writing', async () => {
      await expect(
        driveState.renameEntry(
          {
            id: 13,
            kind: 'file',
            encryptedName: 'enc',
            decryptedName: null,
            parentId: null,
            sizeBytes: 1,
          },
          'a'.repeat(264) + '.mp4',
        ),
      ).rejects.toThrow('255 caracteres');
      expect(driveApiMock.updateFile).not.toHaveBeenCalled();
    });

    it('encrypts name, hashes name, calls driveApi.createFolder, and adds new folder to state', async () => {
      vi.mocked(driveApiMock.createFolder).mockResolvedValue({ id: 88, message: 'Pasta criada' });

      const newId = await driveState.createFolder('Minha Nova Pasta');

      expect(newId).toBe(88);
      expect(driveApiMock.createFolder).toHaveBeenCalledWith(
        expect.objectContaining({
          parentId: null,
          encryptedName: expect.any(String),
          nameHash: expect.any(String),
        }),
      );

      const added = driveState.entries.value.find((e) => e.id === 88 && e.kind === 'folder');
      expect(added).toBeDefined();
      expect(added?.decryptedName).toBe('Minha Nova Pasta');
    });

    it('propagates ApiError on 409 conflict', async () => {
      vi.mocked(driveApiMock.createFolder).mockRejectedValue(new ApiError(409, 'Pasta ja existe'));

      await expect(driveState.createFolder('Duplicada')).rejects.toThrow(ApiError);
    });
  });

  describe('Critical A19M Regression & Presentation Data Invalidation', () => {
    it('wipes decrypted names immediately on lockVault and prevents in-flight decrypt from repopulating', async () => {
      await unlockVault();
      const enc1 = await vaultSession.encryptMetadataName('SecretFile.pdf');
      const enc2 = await vaultSession.encryptMetadataName('Financial.xlsx');

      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 1,
            folder_id: null,
            encrypted_name: enc1,
            size_bytes: 100,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
          {
            id: 2,
            folder_id: null,
            encrypted_name: enc2,
            size_bytes: 200,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });

      // Start loadTree
      const loadPromise = driveState.loadTree();

      // Lock vault while loadTree or decrypt is processing
      vaultSession.lockVault();
      expect(vaultSession.isUnlocked.value).toBe(false);

      await loadPromise;

      // Verify ZERO decrypted names remain in presentation state
      for (const entry of driveState.entries.value) {
        expect(entry.decryptedName).toBeNull();
      }

      // Unlock again and reload -> names should now be decrypted
      await unlockVault();
      await driveState.loadTree();

      expect(driveState.entries.value[0]?.decryptedName).toBe('SecretFile.pdf');
      expect(driveState.entries.value[1]?.decryptedName).toBe('Financial.xlsx');
    });

    it('calling authState.lock() zeroes vault key, sets isUnlocked to false, and wipes decrypted names without listener collision', async () => {
      await unlockVault();
      const enc = await vaultSession.encryptMetadataName('Confidential.docx');

      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 1,
            folder_id: null,
            encrypted_name: enc,
            size_bytes: 50,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });

      await driveState.loadTree();
      expect(driveState.entries.value[0]?.decryptedName).toBe('Confidential.docx');
      expect(vaultSession.isUnlocked.value).toBe(true);

      // Call authState.lock()
      authState.lock();

      // Verify that vaultSession was actually locked and isUnlocked changed to false
      expect(vaultSession.isUnlocked.value).toBe(false);
      expect(driveState.entries.value[0]?.decryptedName).toBeNull();
    });

    it('wipes decrypted presentation data synchronously when session is invalidated (logout)', async () => {
      await unlockVault();
      const enc = await vaultSession.encryptMetadataName('Confidential.docx');

      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 1,
            folder_id: null,
            encrypted_name: enc,
            size_bytes: 50,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });

      await driveState.loadTree();
      expect(driveState.entries.value[0]?.decryptedName).toBe('Confidential.docx');

      // Trigger session invalidation (logout)
      sessionInvalidatedCallbacks.forEach((cb) => cb());

      // Decrypted names must be wiped synchronously
      for (const entry of driveState.entries.value) {
        expect(entry.decryptedName).toBeNull();
      }
    });

    it('discards late GET response from an older generation or expired session', async () => {
      await unlockVault();

      let resolveSlowGet: (val: any) => void = () => {};
      const slowPromise = new Promise((res) => {
        resolveSlowGet = res;
      });

      vi.mocked(driveApiMock.fetchTree).mockReturnValueOnce(slowPromise as any);

      const slowLoad = driveState.loadTree();

      // Clear presentation or start a new loadTree
      driveState.clearDecryptedPresentationData();

      // Now slow GET finally resolves
      resolveSlowGet({
        folders: [{ id: 999, parent_id: null, encrypted_name: 'enc-slow' }],
        files: [],
        has_more: false,
      });

      await slowLoad;

      // State must not have been repopulated by stale generation
      expect(driveState.entries.value.find((e) => e.id === 999)).toBeUndefined();
    });

    it('cancels and discards late in-flight createFolder if locked or logged out while request is pending', async () => {
      await unlockVault();

      let resolveSlowPost: (val: any) => void = () => {};
      let capturedSignal: AbortSignal | undefined;
      const slowPostPromise = new Promise((res) => {
        resolveSlowPost = res;
      });

      vi.mocked(driveApiMock.createFolder).mockImplementation(async (request) => {
        capturedSignal = request.signal;
        return (await slowPostPromise) as any;
      });

      const createPromise = driveState.createFolder('Secret Project');
      // Wait for crypto operations (encryptMetadataName, hashName) to reach driveApi.createFolder
      for (let i = 0; i < 20 && !capturedSignal; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // Request is in flight; signal was passed
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(false);

      // User locks vault or logs out while POST is in-flight
      authState.lock();

      // The in-flight request signal should be aborted
      expect(capturedSignal?.aborted).toBe(true);

      // Now server responds with created folder
      resolveSlowPost({
        id: 42,
        parent_id: null,
        encrypted_name: 'enc-secret-project',
      });

      // The createFolder promise should reject or be discarded, NOT inserted into entries with decryptedName
      await expect(createPromise).rejects.toThrow();

      // Verify folder 42 is not in driveState.entries
      expect(driveState.entries.value.find((e) => e.id === 42)).toBeUndefined();
    });

    it('decrypts only current folder entries and breadcrumb ancestors on demand, wiping cache on lock', async () => {
      await unlockVault();

      const encRoot = await vaultSession.encryptMetadataName('Folder Root');
      const encSub = await vaultSession.encryptMetadataName('Folder Sub');
      const encDeep = await vaultSession.encryptMetadataName('Deep Secret');
      const encOther = await vaultSession.encryptMetadataName('Unrelated Other');

      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [
          { id: 10, parent_id: null, encrypted_name: encRoot },
          { id: 20, parent_id: 10, encrypted_name: encSub },
          { id: 30, parent_id: 20, encrypted_name: encDeep },
          { id: 99, parent_id: null, encrypted_name: encOther },
        ],
        files: [],
        has_more: false,
      });

      const decryptSpy = vi.spyOn(vaultSession, 'decryptMetadataName');

      await driveState.loadTree();

      // At root (currentFolderId = null), only root folders (id 10 and 99) need decryption
      // Deep folders (20 and 30) should NOT be decrypted yet!
      const callsFor30 = decryptSpy.mock.calls.filter((c) => c[0] === encDeep);
      expect(callsFor30.length).toBe(0);

      // Now navigate to subfolder 20
      await driveState.navigateTo(20);

      // Breadcrumb path is Root (10) -> Sub (20). Current entries contains Deep Secret (30).
      // Deep secret should now be decrypted on demand
      const deepEntry = driveState.currentEntries.value.find((e) => e.id === 30);
      expect(deepEntry?.decryptedName).toBe('Deep Secret');

      // Now lock vault
      authState.lock();

      // In-memory decrypted cache and entries must be wiped
      expect(driveState.entries.value.every((e) => e.decryptedName === null)).toBe(true);
    });

    it('A19M-DRIVE-003 allows a fresh loadTree to publish after the lock boundary', async () => {
      await unlockVault();
      const enc1 = await vaultSession.encryptMetadataName('OldFile.txt');
      vi.mocked(driveApiMock.fetchTree).mockResolvedValueOnce({
        folders: [],
        files: [
          {
            id: 1,
            folder_id: null,
            encrypted_name: enc1,
            size_bytes: 100,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });

      await driveState.loadTree();
      expect(driveState.entries.value[0]?.decryptedName).toBe('OldFile.txt');

      // Lock vault
      authState.lock();
      expect(driveState.entries.value[0]?.decryptedName).toBeNull();

      // Unlock again in new cryptographic session
      await unlockVault();
      const enc2 = await vaultSession.encryptMetadataName('NewFile.txt');
      vi.mocked(driveApiMock.fetchTree).mockResolvedValueOnce({
        folders: [],
        files: [
          {
            id: 2,
            folder_id: null,
            encrypted_name: enc2,
            size_bytes: 200,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });

      await driveState.loadTree();
      expect(driveState.entries.value).toHaveLength(1);
      expect(driveState.entries.value[0]?.id).toBe(2);
      expect(driveState.entries.value[0]?.decryptedName).toBe('NewFile.txt');
    });

    it('clears loading state and records error when tree request fails', async () => {
      vi.mocked(driveApiMock.fetchTree).mockRejectedValue(new Error('Network offline'));

      await driveState.loadTree();

      expect(driveState.isLoading.value).toBe(false);
      expect(driveState.error.value).toBe('Network offline');
      expect(driveState.entries.value).toHaveLength(0);
    });

    it('discards late GET loadTree results when jti rotates for the same user during in-flight request', async () => {
      await unlockVault();
      let resolveGet: (val: any) => void = () => {};
      const controlledGet = new Promise((res) => {
        resolveGet = res;
      });
      vi.mocked(driveApiMock.fetchTree).mockReturnValue(controlledGet as any);

      const loadPromise = driveState.loadTree();

      // Same user, different jti (e.g. refreshed/rotated session)
      currentSessionIdentity = { userId: 'user-1', jti: 'jti-rotated-99' };

      resolveGet({
        folders: [{ id: 10, parent_id: null, encrypted_name: 'enc-f' }],
        files: [
          {
            id: 20,
            folder_id: null,
            encrypted_name: 'enc-file',
            size_bytes: 100,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });

      await loadPromise;
      expect(driveState.entries.value).toHaveLength(0);
    });

    it('discards late POST createFolder results when jti rotates for the same user during in-flight request', async () => {
      await unlockVault();

      vi.mocked(driveApiMock.createFolder).mockImplementation(async () => {
        // While POST is in-flight, token/jti is refreshed for same user
        currentSessionIdentity = { userId: 'user-1', jti: 'jti-rotated-100' };
        return { id: 88, message: 'Created' };
      });

      await expect(driveState.createFolder('Nova Pasta')).rejects.toThrow(
        'VAULT_OPERATION_CANCELLED',
      );

      expect(driveState.entries.value.some((e) => e.id === 88)).toBe(false);
    });

    it('rapid navigation between folders cancels and discards pending decryptions of previous folder', async () => {
      await unlockVault();
      const encFolderA = await vaultSession.encryptMetadataName('Folder A');
      const encFolderB = await vaultSession.encryptMetadataName('Folder B');
      const encFileA = await vaultSession.encryptMetadataName('File A in 10');
      const encFileB = await vaultSession.encryptMetadataName('File B in 20');

      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [
          { id: 10, parent_id: null, encrypted_name: encFolderA },
          { id: 20, parent_id: null, encrypted_name: encFolderB },
        ],
        files: [
          {
            id: 101,
            folder_id: 10,
            encrypted_name: encFileA,
            size_bytes: 50,
            encrypted_fdk: 'fdk1',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
          {
            id: 201,
            folder_id: 20,
            encrypted_name: encFileB,
            size_bytes: 60,
            encrypted_fdk: 'fdk2',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });

      await driveState.loadTree();

      // Intercept decrypt to delay File A decrypt
      let resolveSlowA: (val: string) => void = () => {};
      const slowPromiseA = new Promise<string>((res) => {
        resolveSlowA = res;
      });

      const originalDecrypt = vaultSession.decryptMetadataName.bind(vaultSession);
      vi.spyOn(vaultSession, 'decryptMetadataName').mockImplementation(async (encName) => {
        if (encName === encFileA) {
          return slowPromiseA;
        }
        return originalDecrypt(encName);
      });

      // User navigates to Folder 10 (triggers slow decrypt of File A)
      const navAPromise = driveState.navigateTo(10);

      // Rapidly user navigates to Folder 20 before File A finishes decrypting
      const navBPromise = driveState.navigateTo(20);

      // Now release Folder A's decrypt
      resolveSlowA('File A in 10');

      await Promise.all([navAPromise, navBPromise]);

      expect(driveState.currentFolderId.value).toBe(20);
      expect(driveState.currentEntries.value).toHaveLength(2);
      expect(driveState.currentEntries.value[0]?.decryptedName).toBe('..');
      expect(driveState.currentEntries.value[1]?.id).toBe(201);
      expect(driveState.currentEntries.value[1]?.decryptedName).toBe('File B in 20');
    });

    it('enforces a strict global limit of 6 concurrent decryptions across rapid overlapping navigations', async () => {
      await unlockVault();

      // Create 10 files in folder 10 and 10 files in folder 20
      const encFolder10Files: string[] = [];
      for (let i = 0; i < 10; i++) {
        encFolder10Files.push(await vaultSession.encryptMetadataName(`Folder10-File-${i}.txt`));
      }
      const encFolder20Files: string[] = [];
      for (let i = 0; i < 10; i++) {
        encFolder20Files.push(await vaultSession.encryptMetadataName(`Folder20-File-${i}.txt`));
      }

      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [
          { id: 10, parent_id: null, encrypted_name: 'enc-f10' },
          { id: 20, parent_id: null, encrypted_name: 'enc-f20' },
        ],
        files: [
          ...encFolder10Files.map((enc, idx) => ({
            id: 100 + idx,
            folder_id: 10,
            encrypted_name: enc,
            size_bytes: 10,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          })),
          ...encFolder20Files.map((enc, idx) => ({
            id: 200 + idx,
            folder_id: 20,
            encrypted_name: enc,
            size_bytes: 10,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          })),
        ],
        has_more: false,
      });

      await driveState.loadTree();

      let inFlight = 0;
      let maxInFlight = 0;
      const originalDecrypt = vaultSession.decryptMetadataName.bind(vaultSession);

      type Resolver = () => void;
      const pendingResolvers: Resolver[] = [];

      vi.spyOn(vaultSession, 'decryptMetadataName').mockImplementation(async (encName) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);

        await new Promise<void>((resolve) => {
          pendingResolvers.push(resolve);
        });

        const res = await originalDecrypt(encName);
        inFlight--;
        return res;
      });

      // 1. Start navigation to folder 10 (needs 10 decryptions, should fill 6 slots)
      const nav10 = driveState.navigateTo(10);
      await Promise.resolve();

      expect(maxInFlight).toBe(6);
      expect(inFlight).toBe(6);

      // 2. Rapidly start navigation to folder 20 while folder 10 has 6 decryptions in flight
      const nav20 = driveState.navigateTo(20);
      await Promise.resolve();

      // Overlapping navigation MUST NOT exceed 6 global concurrent operations!
      expect(maxInFlight).toBeLessThanOrEqual(6);
      expect(inFlight).toBeLessThanOrEqual(6);

      // 3. Deterministically drain pending resolvers via microtasks
      while (pendingResolvers.length > 0) {
        const batch = pendingResolvers.splice(0, pendingResolvers.length);
        for (const resolve of batch) {
          resolve();
        }
        // Flush microtask ticks so released slots trigger waiting workers
        for (let t = 0; t < 10; t++) {
          await Promise.resolve();
        }
      }

      await Promise.all([nav10, nav20]);

      // Max concurrent decrypts throughout the entire test must strictly stay <= 6
      expect(maxInFlight).toBeLessThanOrEqual(6);
      expect(inFlight).toBe(0);
      expect(driveState.currentFolderId.value).toBe(20);
      const current20 = driveState.currentEntries.value.filter((entry) => entry.id !== -9999);
      expect(current20).toHaveLength(10);
      // Folder 10 items must not have published stale decrypted names
      const folder10Entries = driveState.entries.value.filter((e) => e.parentId === 10);
      expect(folder10Entries.every((e) => e.decryptedName === null)).toBe(true);
      // Latest navigation completes correctly and presents decrypted names
      for (const entry of current20) {
        expect(entry.decryptedName).toMatch(/^Folder20-File-\d+\.txt$/);
      }
    });

    it('cancels waiting decrypt queue on lock/logout without hanging promises and allows fresh session to decrypt normally', async () => {
      await unlockVault();

      const encFolder10Files: string[] = [];
      for (let i = 0; i < 10; i++) {
        encFolder10Files.push(await vaultSession.encryptMetadataName(`LockTest-File-${i}.txt`));
      }
      const encFolder20Files: string[] = [];
      for (let i = 0; i < 8; i++) {
        encFolder20Files.push(await vaultSession.encryptMetadataName(`LockTest20-File-${i}.txt`));
      }

      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [
          { id: 10, parent_id: null, encrypted_name: 'enc-f10' },
          { id: 20, parent_id: null, encrypted_name: 'enc-f20' },
        ],
        files: [
          ...encFolder10Files.map((enc, idx) => ({
            id: 100 + idx,
            folder_id: 10,
            encrypted_name: enc,
            size_bytes: 10,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          })),
          ...encFolder20Files.map((enc, idx) => ({
            id: 200 + idx,
            folder_id: 20,
            encrypted_name: enc,
            size_bytes: 10,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          })),
        ],
        has_more: false,
      });

      await driveState.loadTree();

      let inFlight = 0;
      let maxInFlight = 0;
      const originalDecrypt = vaultSession.decryptMetadataName.bind(vaultSession);
      const pendingResolvers: Array<() => void> = [];

      const spy = vi
        .spyOn(vaultSession, 'decryptMetadataName')
        .mockImplementation(async (encName) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise<void>((resolve) => {
            pendingResolvers.push(resolve);
          });
          inFlight--;
          if (!vaultSession.isUnlocked.value) {
            throw new Error('VAULT_LOCKED');
          }
          return originalDecrypt(encName);
        });

      // 1. Navigate to folder 10 -> 6 active decrypts, others waiting in queue
      const nav10 = driveState.navigateTo(10);
      await Promise.resolve();
      expect(inFlight).toBe(6);

      // 2. Overlapping navigation to folder 20 -> 6 workers waiting in decryptWaitQueue
      const nav20 = driveState.navigateTo(20);
      await Promise.resolve();
      expect(maxInFlight).toBeLessThanOrEqual(6);

      // 3. Lock vault while 6 are in flight and 6 are waiting in queue!
      vaultSession.lockVault();

      // Release the 6 in-flight operations
      while (pendingResolvers.length > 0) {
        const resolve = pendingResolvers.shift();
        resolve?.();
      }

      // CRITICAL: Both navigation promises MUST settle without hanging!
      let settled = false;
      const allNavs = Promise.all([nav10, nav20]).then(() => {
        settled = true;
      });
      for (let t = 0; t < 20; t++) {
        await Promise.resolve();
      }
      expect(settled).toBe(true);
      await allNavs;

      // No stale decrypted names published
      expect(driveState.entries.value.every((e) => e.decryptedName === null)).toBe(true);

      // 4. Restore normal decrypt and unlock in a new session -> must decrypt normally without blocked slots
      spy.mockRestore();
      await unlockVault();
      await driveState.navigateTo(10);
      const current10 = driveState.currentEntries.value.filter((entry) => entry.id !== -9999);
      expect(current10).toHaveLength(10);
      for (const entry of current10) {
        expect(entry.decryptedName).toMatch(/^LockTest-File-\d+\.txt$/);
      }
    });

    it('reuses decrypted name cache across navigations in same session, wipes cache on lock, and does not reuse stale cache after re-unlock', async () => {
      await unlockVault();
      const encSub = await vaultSession.encryptMetadataName('SubFolder');
      const encSubFile = await vaultSession.encryptMetadataName('SubFile.txt');

      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [{ id: 10, parent_id: null, encrypted_name: encSub }],
        files: [
          {
            id: 101,
            folder_id: 10,
            encrypted_name: encSubFile,
            size_bytes: 10,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });

      let decryptCallCount = 0;
      const originalDecrypt = vaultSession.decryptMetadataName.bind(vaultSession);
      vi.spyOn(vaultSession, 'decryptMetadataName').mockImplementation(async (encName) => {
        decryptCallCount++;
        return originalDecrypt(encName);
      });

      await driveState.loadTree();
      // In root: folder 10 decrypted (count = 1)
      expect(decryptCallCount).toBe(1);

      // Navigate to folder 10
      await driveState.navigateTo(10);
      // File 101 decrypted (count = 2)
      expect(decryptCallCount).toBe(2);

      // Navigate back to root
      await driveState.navigateTo(null);
      expect(decryptCallCount).toBe(2);

      // Navigate to folder 10 again: cache MUST be reused (count stays 2)
      await driveState.navigateTo(10);
      expect(decryptCallCount).toBe(2);
      expect(
        driveState.currentEntries.value.find((entry) => entry.id !== -9999)?.decryptedName,
      ).toBe('SubFile.txt');

      // Navigate back to root first
      await driveState.navigateTo(null);

      // Lock vault: wipes memory and cache
      vaultSession.lockVault();
      expect(driveState.entries.value.every((e) => e.decryptedName === null)).toBe(true);

      // Unlock vault again in a new session
      await unlockVault();

      // Navigate to folder 10: MUST decrypt again, previous session cache cannot be reused!
      await driveState.navigateTo(10);
      expect(decryptCallCount).toBe(4); // folder + subfile re-decrypted
      expect(
        driveState.currentEntries.value.find((entry) => entry.id !== -9999)?.decryptedName,
      ).toBe('SubFile.txt');
    });
  });

  describe('R3b file operations', () => {
    async function loadMutationTree() {
      await unlockVault();
      const encRoot = await vaultSession.encryptMetadataName('Documentos');
      const encChild = await vaultSession.encryptMetadataName('Projetos');
      const encFile = await vaultSession.encryptMetadataName('original.txt');
      const encNested = await vaultSession.encryptMetadataName('nested.txt');
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [
          { id: 10, parent_id: null, encrypted_name: encRoot },
          { id: 20, parent_id: 10, encrypted_name: encChild },
        ],
        files: [
          {
            id: 30,
            folder_id: null,
            encrypted_name: encFile,
            size_bytes: 10,
            encrypted_fdk: 'fdk-30',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
          {
            id: 31,
            folder_id: 20,
            encrypted_name: encNested,
            size_bytes: 20,
            encrypted_fdk: 'fdk-31',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });
      await driveState.loadTree();
      return {
        folder: driveState.entries.value.find((e) => e.kind === 'folder' && e.id === 10)!,
        child: driveState.entries.value.find((e) => e.kind === 'folder' && e.id === 20)!,
        file: driveState.entries.value.find((e) => e.kind === 'file' && e.id === 30)!,
        nested: driveState.entries.value.find((e) => e.kind === 'file' && e.id === 31)!,
      };
    }

    it('sends the renamed file name ciphered with both the vault key and the existing public key', async () => {
      const { file } = await loadMutationTree();
      const publicKey = new Uint8Array(32).fill(17);
      const key = btoa(String.fromCharCode(...publicKey));
      const encryptedFdk = await vaultSession.encryptMetadataName(`${key}.${key}`);
      await driveState.renameEntry(
        { ...file, encryptedFdk, hasActivePublicShare: true },
        'ação😀.txt',
      );

      const [, payload] = vi.mocked(driveApiMock.updateFile).mock.lastCall!;
      expect(await vaultSession.decryptMetadataName(payload.encryptedName!)).toBe('ação😀.txt');
      expect(await decryptName(payload.encryptedNameFdk!, publicKey)).toBe('ação😀.txt');
    });

    it('matches an unaccented query against decrypted filenames and preserves literal emoji', async () => {
      const { file } = await loadMutationTree();
      await driveState.renameEntry(file, 'Ação😀.txt');

      for (const query of ['acao', 'AÇÃO', '😀']) {
        driveState.setSearchQuery(query);
        expect(driveState.currentEntries.value.map((entry) => entry.id)).toEqual([file.id]);
      }
    });

    it('renames files and folders with encrypted metadata and updates the view', async () => {
      const { folder, file } = await loadMutationTree();
      vi.mocked(driveApiMock.updateFile).mockResolvedValue(undefined);
      vi.mocked(driveApiMock.updateFolder).mockResolvedValue(undefined);

      await driveState.renameEntry(file, 'renamed.txt');
      await driveState.renameEntry(folder, 'Documentos novos');

      const renamedFile = driveState.entries.value.find((e) => e.kind === 'file' && e.id === 30)!;
      const renamedFolder = driveState.entries.value.find(
        (e) => e.kind === 'folder' && e.id === 10,
      )!;
      expect(renamedFile.decryptedName).toBe('renamed.txt');
      expect(renamedFolder.decryptedName).toBe('Documentos novos');
      expect(renamedFile.encryptedName).not.toBe('original.txt');
      expect(driveApiMock.updateFile).toHaveBeenCalledWith(
        30,
        expect.objectContaining({
          encryptedName: expect.any(String),
          nameHash: expect.any(String),
        }),
      );
      expect(driveApiMock.updateFolder).toHaveBeenCalledWith(
        10,
        expect.objectContaining({
          encryptedName: expect.any(String),
          nameHash: expect.any(String),
        }),
      );
      expect(await vaultSession.decryptMetadataName(renamedFile.encryptedName)).toBe('renamed.txt');
    });

    it('updates folder properties (name and encrypted icon) via updateFolderProperties', async () => {
      const { folder } = await loadMutationTree();
      vi.mocked(driveApiMock.updateFolder).mockResolvedValue({
        updated_at: '2026-12-02T12:00:00Z',
      });

      await driveState.updateFolderProperties?.(folder, 'Projetos', 'folder-code:teal');

      const updated = driveState.entries.value.find((e) => e.kind === 'folder' && e.id === 10)!;
      expect(updated.decryptedName).toBe('Projetos');
      expect(updated.folderIcon).toBe('folder-code:teal');
      expect(updated.encryptedIcon).toBeTruthy();
      expect(await vaultSession.decryptMetadataName(updated.encryptedIcon!)).toBe(
        'folder-code:teal',
      );
      expect(driveApiMock.updateFolder).toHaveBeenCalledWith(
        10,
        expect.objectContaining({
          encryptedName: expect.any(String),
          nameHash: expect.any(String),
          encryptedIcon: updated.encryptedIcon,
        }),
      );

      vi.mocked(driveApiMock.updateFolder).mockClear();
      await driveState.updateFolderProperties?.(updated, 'Projetos', null);
      const cleared = driveState.entries.value.find((e) => e.kind === 'folder' && e.id === 10)!;
      expect(cleared.folderIcon).toBeNull();
      expect(cleared.encryptedIcon).toBeNull();
      expect(driveApiMock.updateFolder).toHaveBeenCalledWith(
        10,
        expect.objectContaining({ encryptedIcon: null }),
      );
    });

    it('rejects invalid rename names before calling the API', async () => {
      const { file } = await loadMutationTree();
      await expect(driveState.renameEntry(file, '   ')).rejects.toThrow(/vazio/i);
      await expect(driveState.renameEntry(file, 'a/b.txt')).rejects.toThrow(/inválidos/i);
      expect(driveApiMock.updateFile).not.toHaveBeenCalled();
    });

    it('moves files and rejects moving a folder into its own descendant', async () => {
      const { folder, child, file } = await loadMutationTree();
      vi.mocked(driveApiMock.updateFile).mockResolvedValue(undefined);
      vi.mocked(driveApiMock.updateFolder).mockResolvedValue(undefined);

      await driveState.moveEntries([file], 20);
      expect(driveApiMock.updateFile).toHaveBeenCalledWith(
        30,
        expect.objectContaining({ folderId: 20 }),
      );
      expect(driveState.entries.value.find((e) => e.kind === 'file' && e.id === 30)?.parentId).toBe(
        20,
      );

      await expect(driveState.moveEntries([folder], child.id)).rejects.toThrow(
        /dentro de si mesma/i,
      );
      expect(driveApiMock.updateFolder).not.toHaveBeenCalledWith(10, expect.anything());
    });

    it('checks every move name before writing and catches case-only destination collisions', async () => {
      const { child, file } = await loadMutationTree();
      const collision: DriveEntry = {
        ...file,
        id: 999,
        kind: 'folder',
        decryptedName: file.decryptedName!.toUpperCase(),
        parentId: child.id,
      };
      driveState.entries.value = [...driveState.entries.value, collision];
      const first = { ...file, id: 998, decryptedName: 'first.mp4' };

      await expect(driveState.moveEntries([first, file], child.id)).rejects.toThrow('Já existe');
      expect(driveApiMock.updateFile).not.toHaveBeenCalled();
      expect(driveApiMock.updateFolder).not.toHaveBeenCalled();
      expect(driveState.entries.value.find((entry) => entry.id === collision.id)).toEqual(
        collision,
      );
    });

    it('trashes selected files and folders and removes descendants locally', async () => {
      const { folder, file, nested } = await loadMutationTree();
      vi.mocked(driveApiMock.batchTrashFiles).mockResolvedValue(undefined);
      vi.mocked(driveApiMock.batchTrashFolders).mockResolvedValue(undefined);

      await driveState.trashSelectedEntries([folder, file]);

      expect(driveApiMock.batchTrashFiles).toHaveBeenCalledWith([30], expect.any(AbortSignal));
      expect(driveApiMock.batchTrashFolders).toHaveBeenCalledWith([10], expect.any(AbortSignal));
      expect(driveState.entries.value.some((e) => e.id === 10 || e.id === 31 || e.id === 30)).toBe(
        false,
      );
      expect(nested).toBeTruthy();
      expect(driveState.selectedKeys.value.size).toBe(0);
    });

    it('loads trash, decrypts names and exposes only trash roots', async () => {
      await unlockVault();
      const encRoot = await vaultSession.encryptMetadataName('Lixeira raiz');
      const encChild = await vaultSession.encryptMetadataName('Lixeira filha');
      const encFile = await vaultSession.encryptMetadataName('arquivo.txt');
      vi.mocked(driveApiMock.fetchTrash).mockResolvedValue({
        folders: [
          { id: 10, parent_id: null, encrypted_name: encRoot },
          { id: 20, parent_id: 10, encrypted_name: encChild },
        ],
        files: [
          {
            id: 30,
            folder_id: 20,
            encrypted_name: encFile,
            size_bytes: 12,
            encrypted_fdk: 'fdk',
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
      });

      await driveState.setViewMode('trash');

      expect(driveState.viewMode.value).toBe('trash');
      expect(driveState.trashEntries.value).toHaveLength(3);
      expect(
        driveState.trashEntries.value.filter((e) => e.decryptedName !== null).map((e) => e.id),
      ).toEqual([10]);
      expect(driveState.visibleTrashEntries.value.map((e) => e.id)).toEqual([10]);

      await driveState.navigateTo(10);
      expect(driveState.visibleTrashEntries.value.map((e) => e.id)).toEqual([20]);
      expect(driveState.visibleTrashEntries.value[0]?.decryptedName).toBeTruthy();
      await driveState.navigateTo(20);
      expect(driveState.visibleTrashEntries.value.map((e) => e.id)).toEqual([30]);
      expect(driveState.currentPath.value.map(({ name }) => name)).toEqual([
        'Lixeira',
        'Lixeira raiz',
        'Lixeira filha',
      ]);
      await driveState.navigateUp();
      expect(driveState.visibleTrashEntries.value.map((e) => e.id)).toEqual([20]);
      driveState.resetToRoot();
      expect(driveState.visibleTrashEntries.value.map((e) => e.id)).toEqual([10]);
    });

    it('restores and permanently deletes trash entries, and empties the trash', async () => {
      await unlockVault();
      const enc = await vaultSession.encryptMetadataName('arquivo.txt');
      vi.mocked(driveApiMock.fetchTrash).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 40,
            folder_id: null,
            encrypted_name: enc,
            size_bytes: 5,
            encrypted_fdk: 'fdk',
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
      });
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [],
        files: [],
        has_more: false,
      });
      vi.mocked(driveApiMock.restoreFile).mockResolvedValue(undefined);
      vi.mocked(driveApiMock.batchPermanentDeleteFiles).mockResolvedValue(undefined);
      vi.mocked(driveApiMock.emptyTrash).mockResolvedValue(undefined);
      await driveState.loadTrash();
      const entry = driveState.trashEntries.value[0]!;

      await driveState.restoreEntry(entry);
      expect(driveApiMock.restoreFile).toHaveBeenCalledWith(40, expect.any(AbortSignal));
      expect(driveState.trashEntries.value).toHaveLength(0);

      await driveState.loadTrash();
      await driveState.permanentDeleteEntries([driveState.trashEntries.value[0]!]);
      expect(driveApiMock.batchPermanentDeleteFiles).toHaveBeenCalledWith(
        [40],
        expect.any(AbortSignal),
      );
      expect(driveState.trashEntries.value).toHaveLength(0);

      await driveState.loadTrash();
      await driveState.emptyTrash();
      expect(driveApiMock.emptyTrash).toHaveBeenCalled();
      expect(driveState.trashEntries.value).toHaveLength(0);
    });

    it('filters drive entries recursively across subfolders and maps created_at to modifiedAt', async () => {
      await unlockVault();
      const encDocs = await vaultSession.encryptMetadataName('Documentos');
      const encProjects = await vaultSession.encryptMetadataName('Projetos');
      const encFile = await vaultSession.encryptMetadataName('planilha.xlsx');
      const encNested = await vaultSession.encryptMetadataName('subarquivo.txt');
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [
          { id: 10, parent_id: null, encrypted_name: encDocs, created_at: '2026-11-27T12:00:00Z' },
          { id: 20, parent_id: null, encrypted_name: encProjects },
        ],
        files: [
          {
            id: 30,
            folder_id: null,
            encrypted_name: encFile,
            size_bytes: 10,
            encrypted_fdk: 'fdk-30',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
            created_at: '2026-11-27T12:00:00Z',
          },
          {
            id: 40,
            folder_id: 10,
            encrypted_name: encNested,
            size_bytes: 20,
            encrypted_fdk: 'fdk-40',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });

      await driveState.loadTree();
      expect(driveState.entries.value.find((entry) => entry.id === 30)?.modifiedAt).toBeDefined();

      driveState.setSearchQuery('doc');
      expect(driveState.currentEntries.value.map((entry) => entry.decryptedName)).toEqual([
        'Documentos',
      ]);

      driveState.setSearchQuery('plan');
      expect(driveState.currentEntries.value.map((entry) => entry.decryptedName)).toEqual([
        'planilha.xlsx',
      ]);

      driveState.setSearchQuery('subarquivo');
      await vi.waitFor(() =>
        expect(driveState.currentEntries.value.map((entry) => entry.decryptedName)).toEqual([
          'subarquivo.txt',
        ]),
      );

      driveState.setSearchQuery('');
      expect(driveState.currentEntries.value).toHaveLength(3);
    });

    it('keeps trash and restore available while locked and blocks rename and move', async () => {
      await unlockVault();
      const encTrash = await vaultSession.encryptMetadataName('lixeira.txt');
      const encTree = await vaultSession.encryptMetadataName('ativo.txt');
      vi.mocked(driveApiMock.fetchTrash).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 50,
            folder_id: null,
            encrypted_name: encTrash,
            size_bytes: 3,
            encrypted_fdk: 'fdk-50',
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
      });
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 60,
            folder_id: null,
            encrypted_name: encTree,
            size_bytes: 4,
            encrypted_fdk: 'fdk-60',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });
      vi.mocked(driveApiMock.restoreFile).mockResolvedValue(undefined);

      await driveState.loadTrash();
      const trashEntry = driveState.trashEntries.value[0]!;
      expect(trashEntry.decryptedName).toBe('lixeira.txt');

      vaultSession.lockVault();
      expect(driveState.trashEntries.value[0]?.decryptedName).toBeNull();

      await driveState.restoreEntry(trashEntry);
      expect(driveApiMock.restoreFile).toHaveBeenCalledWith(50, expect.any(AbortSignal));
      expect(driveState.trashEntries.value).toHaveLength(0);

      await driveState.loadTree();
      const treeFile = driveState.entries.value.find((entry) => entry.id === 60)!;
      await expect(driveState.renameEntry(treeFile, 'novo.txt')).rejects.toThrow('VAULT_LOCKED');
      await expect(driveState.moveEntries([treeFile], null)).rejects.toThrow('VAULT_LOCKED');
      expect(driveApiMock.updateFile).not.toHaveBeenCalled();
    });
  });

  describe('storage targets', () => {
    it('loads targets and deduplicates them by key', async () => {
      vi.mocked(driveApiMock.fetchStorageTargets).mockResolvedValue([
        {
          key: 'local',
          provider: 'local',
          label: 'Local',
          external_storage_id: null,
          used_bytes: 1024,
          max_bytes: 2048,
          available_bytes: 1024,
          nanika_used_bytes: 512,
          status: 'ready',
        },
        {
          key: 'local',
          provider: 'local',
          label: 'Local atualizado',
          external_storage_id: null,
          used_bytes: 1536,
          max_bytes: 2048,
          available_bytes: 512,
          nanika_used_bytes: 768,
          status: 'ready',
        },
      ]);

      await driveState.loadStorageTargets();

      expect(driveApiMock.fetchStorageTargets).toHaveBeenCalledTimes(1);
      expect(driveState.storageTargets.value).toHaveLength(1);
      expect(driveState.storageTargets.value[0]).toMatchObject({
        key: 'local',
        provider: 'local',
        label: 'Local atualizado',
        usedBytes: 1536,
        maxBytes: 2048,
        nanikaUsedBytes: 768,
      });
    });

    it('keeps the last known targets when the endpoint fails', async () => {
      vi.mocked(driveApiMock.fetchStorageTargets).mockResolvedValueOnce([
        {
          key: 'google:7',
          provider: 'google_drive',
          label: 'conta@teste.com',
          external_storage_id: 7,
          account_email: 'conta@teste.com',
          account_picture: 'https://example.com/avatar.png',
          used_bytes: null,
          max_bytes: null,
          available_bytes: null,
          nanika_used_bytes: 0,
          status: 'unavailable',
        },
      ]);

      await driveState.loadStorageTargets();
      expect(driveState.storageTargets.value).toHaveLength(1);

      vi.mocked(driveApiMock.fetchStorageTargets).mockRejectedValueOnce(new Error('offline'));
      await driveState.loadStorageTargets();

      expect(driveState.storageTargets.value).toHaveLength(1);
      expect(driveState.storageTargets.value[0]).toMatchObject({
        key: 'google:7',
        externalStorageId: 7,
        accountEmail: 'conta@teste.com',
        accountPicture: 'https://example.com/avatar.png',
        usedBytes: null,
        status: 'unavailable',
      });
    });
  });

  describe('pinned folders', () => {
    it('refreshes shortcuts after a folder is permanently deleted', async () => {
      await unlockVault();
      driveState.pinnedFolderIds.value = [10, 11];
      vi.mocked(driveApiMock.fetchPinnedFolders).mockResolvedValue([
        { folder_id: 11, position: 0 },
      ]);
      vi.mocked(driveApiMock.hardDeleteFolder).mockResolvedValue(undefined);
      await driveState.permanentDeleteEntry({
        id: 10,
        kind: 'folder',
        parentId: null,
        encryptedName: 'ciphertext',
        decryptedName: 'Pasta',
        sizeBytes: 0,
      });
      expect(driveState.pinnedFolderIds.value).toEqual([11]);
    });
    it('loads pinned folder ids sorted by position', async () => {
      vi.mocked(driveApiMock.fetchPinnedFolders).mockResolvedValue([
        { folder_id: 20, position: 2 },
        { folder_id: 10, position: 0 },
        { folder_id: 15, position: 1 },
      ]);

      await driveState.loadPinnedFolders();

      expect(driveApiMock.fetchPinnedFolders).toHaveBeenCalledTimes(1);
      expect(driveState.pinnedFolderIds.value).toEqual([10, 15, 20]);
      expect(driveState.pinnedFoldersLoading.value).toBe(false);
      expect(driveState.pinnedFoldersError.value).toBeNull();
    });

    it('keeps the last known pins and exposes an error when loading fails', async () => {
      vi.mocked(driveApiMock.fetchPinnedFolders).mockResolvedValueOnce([
        { folder_id: 10, position: 0 },
      ]);

      await driveState.loadPinnedFolders();
      expect(driveState.pinnedFolderIds.value).toEqual([10]);

      vi.mocked(driveApiMock.fetchPinnedFolders).mockRejectedValueOnce(new Error('offline'));
      await driveState.loadPinnedFolders();

      expect(driveState.pinnedFolderIds.value).toEqual([10]);
      expect(driveState.pinnedFoldersLoading.value).toBe(false);
      expect(driveState.pinnedFoldersError.value).toBe(
        'Não foi possível carregar as pastas fixadas.',
      );

      vi.mocked(driveApiMock.fetchPinnedFolders).mockResolvedValueOnce([
        { folder_id: 10, position: 0 },
        { folder_id: 11, position: 1 },
      ]);
      await driveState.loadPinnedFolders();

      expect(driveState.pinnedFolderIds.value).toEqual([10, 11]);
      expect(driveState.pinnedFoldersError.value).toBeNull();
    });

    it('pins an unpinned folder and unpins a pinned folder', async () => {
      await driveState.togglePinnedFolder(10);

      expect(driveApiMock.pinFolder).toHaveBeenCalledWith(10);
      expect(driveState.pinnedFolderIds.value).toEqual([10]);

      await driveState.togglePinnedFolder(10);

      expect(driveApiMock.unpinFolder).toHaveBeenCalledWith(10);
      expect(driveState.pinnedFolderIds.value).toEqual([]);
    });

    it('keeps the current pins and exposes an error when toggling fails', async () => {
      vi.mocked(driveApiMock.pinFolder).mockRejectedValueOnce(new Error('offline'));

      await driveState.togglePinnedFolder(12);

      expect(driveState.pinnedFolderIds.value).toEqual([]);
      expect(driveState.pinnedFoldersError.value).toBe(
        'Não foi possível atualizar as pastas fixadas.',
      );
    });
  });

  describe('view state, sorting, search and selection', () => {
    async function loadViewFixture(): Promise<void> {
      await unlockVault();
      const encFolder = await vaultSession.encryptMetadataName('Alpha Folder');
      const encLarge = await vaultSession.encryptMetadataName('zeta.bin');
      const encSmall = await vaultSession.encryptMetadataName('beta.txt');
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [{ id: 10, parent_id: null, encrypted_name: encFolder }],
        files: [
          {
            id: 20,
            folder_id: null,
            encrypted_name: encLarge,
            size_bytes: 500,
            encrypted_fdk: 'fdk-20',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
          {
            id: 21,
            folder_id: null,
            encrypted_name: encSmall,
            size_bytes: 100,
            encrypted_fdk: 'fdk-21',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });
      await driveState.loadTree();
    }

    it('restores the preferred view and sort on a new Drive instance', () => {
      driveState.setDisplayMode('list');
      driveState.setSort('name', 'desc');

      const reloaded = createDriveState({
        driveApi: driveApiMock,
        vaultSession,
        authSession: mockAuthSession as any,
      });
      expect(reloaded.displayMode.value).toBe('list');
      expect(reloaded.sortColumn.value).toBe('name');
      expect(reloaded.sortDirection.value).toBe('desc');
    });

    it('toggles display mode, details pane and search query', async () => {
      await loadViewFixture();

      expect(driveState.displayMode.value).toBe('grid');
      driveState.setDisplayMode('list');
      expect(driveState.displayMode.value).toBe('list');

      expect(driveState.detailsPaneOpen.value).toBe(false);
      driveState.toggleDetailsPane();
      expect(driveState.detailsPaneOpen.value).toBe(true);
      driveState.toggleDetailsPane();
      expect(driveState.detailsPaneOpen.value).toBe(false);

      driveState.setSearchQuery('BETA');
      expect(driveState.searchQuery.value).toBe('BETA');
      expect(driveState.currentEntries.value.map((entry) => entry.id)).toEqual([21]);

      driveState.setSearchQuery('   ');
      expect(driveState.currentEntries.value).toHaveLength(3);
    });

    it('clears stale selection on search and shows the folder contents when opening a result', async () => {
      await loadViewFixture();
      driveState.toggleSelection('file', 20);
      driveState.setSearchQuery('Alpha Folder');
      expect(driveState.selectedEntries.value).toEqual([]);
      expect(driveState.currentEntries.value.map((entry) => entry.id)).toEqual([10]);
      await driveState.navigateTo(10);
      expect(driveState.searchQuery.value).toBe('');
      expect(driveState.currentEntries.value.map((entry) => entry.id)).toEqual([-9999]);
    });

    it('sorts by name and size with explicit or toggled directions', async () => {
      await loadViewFixture();

      driveState.setSort('size');
      expect(driveState.sortColumn.value).toBe('size');
      expect(driveState.sortDirection.value).toBe('asc');
      expect(driveState.currentEntries.value.map((entry) => entry.id)).toEqual([10, 21, 20]);

      driveState.setSort('size');
      expect(driveState.sortDirection.value).toBe('desc');
      expect(driveState.currentEntries.value.map((entry) => entry.id)).toEqual([20, 21, 10]);

      driveState.setSort('name', 'desc');
      expect(driveState.sortColumn.value).toBe('name');
      expect(driveState.sortDirection.value).toBe('desc');
      expect(driveState.currentEntries.value.map((entry) => entry.decryptedName)).toEqual([
        'zeta.bin',
        'beta.txt',
        'Alpha Folder',
      ]);

      driveState.setSort('name');
      expect(driveState.sortDirection.value).toBe('asc');
    });

    it('toggles selection with compound keys, computes selected entries and clears selection', async () => {
      await loadViewFixture();

      driveState.toggleSelection('folder', 10);
      driveState.toggleSelection('file', 20);
      expect(driveState.selectedKeys.value).toEqual(new Set(['folder-10', 'file-20']));
      expect(driveState.selectedEntries.value.map((entry) => entry.id).sort()).toEqual([10, 20]);

      driveState.toggleSelection('folder', 10);
      expect(driveState.selectedKeys.value).toEqual(new Set(['file-20']));

      driveState.clearSelection();
      expect(driveState.selectedKeys.value.size).toBe(0);
      expect(driveState.selectedEntries.value).toEqual([]);
    });

    it('resets navigation to root and clears history and selection', async () => {
      await loadViewFixture();
      await driveState.navigateTo(10);
      driveState.toggleSelection('folder', 10);
      expect(driveState.canGoBack.value).toBe(true);

      driveState.resetToRoot();

      expect(driveState.currentFolderId.value).toBeNull();
      expect(driveState.canGoBack.value).toBe(false);
      expect(driveState.canGoForward.value).toBe(false);
      expect(driveState.selectedKeys.value.size).toBe(0);
    });

    it('exposes the parent row only inside the drive and ignores no-op navigation', async () => {
      await loadViewFixture();

      await driveState.navigateTo(10);
      expect(driveState.currentEntries.value[0]).toMatchObject({ id: -9999, decryptedName: '..' });
      const beforeIds = driveState.currentEntries.value.map((entry) => entry.id);

      await driveState.navigateTo(10);
      expect(driveState.currentFolderId.value).toBe(10);
      expect(driveState.currentEntries.value.map((entry) => entry.id)).toEqual(beforeIds);

      await driveState.navigateTo(null);
      expect(driveState.currentFolderId.value).toBeNull();
    });

    it('shows a protected breadcrumb fallback when the vault is locked', async () => {
      await loadViewFixture();
      await driveState.navigateTo(10);
      expect(driveState.currentPath.value[1]?.name).toBe('Alpha Folder');

      vaultSession.lockVault();

      expect(driveState.currentPath.value[1]?.name).toBe('Pasta protegida');
    });

    it('breaks breadcrumb traversal when a parent folder is missing', async () => {
      await loadViewFixture();
      const folder = driveState.entries.value.find(
        (entry) => entry.kind === 'folder' && entry.id === 10,
      )!;
      folder.parentId = 9999;

      await driveState.navigateTo(10);

      expect(driveState.currentPath.value).toEqual([
        { id: null, name: 'Meu Drive' },
        { id: 10, name: 'Alpha Folder' },
      ]);
    });

    it('reuses cached decrypted names when presentation names are cleared', async () => {
      await loadViewFixture();
      const rootFile = driveState.entries.value.find(
        (entry) => entry.kind === 'file' && entry.id === 20,
      )!;
      expect(rootFile.decryptedName).toBe('zeta.bin');

      rootFile.decryptedName = null;
      await driveState.navigateTo(10);
      await driveState.navigateTo(null);

      expect(
        driveState.entries.value.find((entry) => entry.kind === 'file' && entry.id === 20)
          ?.decryptedName,
      ).toBe('zeta.bin');
    });

    it('handles empty back/forward history and self-parent folder navigation', async () => {
      await driveState.goBack();
      await driveState.goForward();
      expect(driveState.currentFolderId.value).toBeNull();

      await loadViewFixture();
      const folder = driveState.entries.value.find(
        (entry) => entry.kind === 'folder' && entry.id === 10,
      )!;
      folder.parentId = 10;
      await driveState.navigateTo(10);

      await driveState.navigateUp();

      expect(driveState.currentFolderId.value).toBe(10);
    });
  });

  describe('trash view behaviours', () => {
    async function loadTrashFixture(): Promise<void> {
      await unlockVault();
      const encRoot = await vaultSession.encryptMetadataName('Trash Root');
      const encChild = await vaultSession.encryptMetadataName('Trash Child');
      const encFile = await vaultSession.encryptMetadataName('trash-file.txt');
      vi.mocked(driveApiMock.fetchTrash).mockResolvedValue({
        folders: [
          { id: 10, parent_id: null, encrypted_name: encRoot },
          { id: 20, parent_id: 10, encrypted_name: encChild },
        ],
        files: [
          {
            id: 30,
            folder_id: 20,
            encrypted_name: encFile,
            size_bytes: 12,
            encrypted_fdk: 'fdk-30',
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
      });
      await driveState.loadTrash();
    }

    it('filters hidden and searched trash entries and selects entries from trash', async () => {
      await loadTrashFixture();
      await driveState.setViewMode('trash');
      await driveState.navigateTo(10);

      driveState.setSearchQuery('child');
      expect(driveState.visibleTrashEntries.value.map((entry) => entry.id)).toEqual([20]);

      driveState.setSearchQuery('');
      const fileEntry = driveState.trashEntries.value.find(
        (entry) => entry.kind === 'file' && entry.id === 30,
      )!;
      fileEntry.isHidden = true;
      await driveState.navigateTo(20);
      expect(driveState.visibleTrashEntries.value).toEqual([]);

      fileEntry.isHidden = false;
      driveState.toggleSelection('file', 30);
      expect(driveState.selectedEntries.value.map((entry) => entry.id)).toEqual([30]);
    });

    it('lists an independently trashed child at the root and keeps it after restoring the parent', async () => {
      await loadTrashFixture();
      const original = await driveApiMock.fetchTrash();
      const [parent, child] = original.folders;
      vi.mocked(driveApiMock.fetchTrash).mockResolvedValue({
        ...original,
        folders: [parent!, { ...child!, is_trash_root: true }],
      });
      await driveState.setViewMode('trash');
      expect(driveState.visibleTrashEntries.value.map((entry) => entry.id).sort()).toEqual([
        10, 20,
      ]);

      vi.mocked(driveApiMock.fetchTrash).mockResolvedValue({
        ...original,
        folders: [{ ...child!, is_trash_root: true }],
      });
      await driveState.restoreEntry(
        driveState.trashEntries.value.find((entry) => entry.id === 10)!,
      );

      expect(driveApiMock.restoreFolder).toHaveBeenCalledWith(10, expect.any(AbortSignal));
      expect(driveState.visibleTrashEntries.value.map((entry) => entry.id)).toEqual([20]);
    });

    it('detaches a separately trashed child when permanently deleting its parent', async () => {
      await loadTrashFixture();
      const original = await driveApiMock.fetchTrash();
      const [parent, child] = original.folders;
      vi.mocked(driveApiMock.fetchTrash).mockResolvedValue({
        ...original,
        folders: [parent!, { ...child!, is_trash_root: true }],
      });
      await driveState.setViewMode('trash');
      const parentEntry = driveState.trashEntries.value.find((entry) => entry.id === 10)!;
      await driveState.permanentDeleteEntry(parentEntry);
      expect(
        driveState.visibleTrashEntries.value.map(({ id, parentId }) => [id, parentId]),
      ).toEqual([[20, null]]);
      expect(driveState.trashEntries.value.some((entry) => entry.id === 30)).toBe(true);
    });

    it('walks trash history with goBack/goForward and ignores switching to the same mode', async () => {
      await loadTrashFixture();
      await driveState.setViewMode('trash');
      vi.mocked(driveApiMock.fetchTrash).mockClear();

      await driveState.setViewMode('trash');
      expect(driveApiMock.fetchTrash).not.toHaveBeenCalled();

      await driveState.navigateTo(10);
      await driveState.goBack();
      expect(driveState.currentFolderId.value).toBeNull();
      expect(driveState.canGoForward.value).toBe(true);

      await driveState.goForward();
      expect(driveState.currentFolderId.value).toBe(10);
    });

    it('reloads the drive tree when switching back from trash', async () => {
      await loadTrashFixture();
      await driveState.setViewMode('trash');
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [],
        files: [],
        has_more: false,
      });

      await driveState.setViewMode('drive');

      expect(driveState.viewMode.value).toBe('drive');
      expect(driveState.currentFolderId.value).toBeNull();
    });

    it('returns to the drive without decrypting while the vault is locked', async () => {
      await loadTrashFixture();
      await driveState.setViewMode('trash');
      vaultSession.lockVault();

      await driveState.setViewMode('drive');

      expect(driveState.viewMode.value).toBe('drive');
      expect(driveState.entries.value).toEqual([]);
    });

    it('publishes the trash preview before the next page and deduplicates preview IDs', async () => {
      await unlockVault();
      const folder = (id: number) => ({
        id,
        parent_id: id === 5 ? 9 : null,
        encrypted_name: 'enc' + id,
      });
      driveState.currentFolderId.value = 9;
      const decrypt = vi
        .spyOn(vaultSession, 'decryptMetadataName')
        .mockImplementation(async (name) => name);
      const fetch = vi.mocked(driveApiMock.fetchTrash);
      fetch
        .mockResolvedValueOnce({
          files: [],
          folders: [folder(1), folder(5)],
          next: { file: 0, folder: 1 },
        })
        .mockImplementationOnce(async () => {
          expect(driveState.isLoading.value).toBe(false);
          expect(driveState.trashEntries.value.map((item) => item.id)).toEqual([1, 5]);
          return { files: [], folders: [folder(5), folder(9)] };
        });
      await driveState.loadTrash();
      expect(driveState.error.value).toBeNull();
      expect(fetch).toHaveBeenNthCalledWith(1, expect.any(AbortSignal), { preview: 9 });
      expect(fetch).toHaveBeenNthCalledWith(2, expect.any(AbortSignal), {
        cursor: { file: 0, folder: 1 },
      });
      expect(decrypt.mock.calls[0]?.[0]).toBe('enc5');
      expect(decrypt.mock.calls.map((call) => call[0])).toEqual(['enc5', 'enc9']);
      expect(driveState.trashEntries.value.map((item) => item.id)).toEqual([1, 5, 9]);
    });

    it('prevents an unfinished trash page from repopulating an emptied trash', async () => {
      const fetch = vi.mocked(driveApiMock.fetchTrash);
      let finish!: (data: { folders: []; files: [] }) => void;
      const folder = { id: 1, parent_id: null, encrypted_name: 'enc' };
      fetch
        .mockResolvedValueOnce({ files: [], folders: [folder], next: { file: 0, folder: 1 } })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        );
      const pending = driveState.loadTrash();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      expect(driveState.trashEntries.value.length).toBe(1);
      await driveState.emptyTrash();
      finish({ folders: [], files: [] });
      await pending;
      expect(driveState.trashEntries.value).toEqual([]);
    });

    it('records trash load errors and clears stale folders', async () => {
      await loadTrashFixture();
      await driveState.setViewMode('trash');
      await driveState.navigateTo(10);
      expect(driveState.currentFolderId.value).toBe(10);

      vi.mocked(driveApiMock.fetchTrash).mockResolvedValueOnce({
        folders: [],
        files: [],
      });
      await driveState.loadTrash();
      expect(driveState.currentFolderId.value).toBeNull();

      vi.mocked(driveApiMock.fetchTrash).mockRejectedValueOnce(new Error('trash down'));
      await driveState.loadTrash();
      expect(driveState.error.value).toBe('trash down');
    });

    it('keeps undecryptable trash names null without failing the load', async () => {
      await loadTrashFixture();
      vi.mocked(driveApiMock.fetchTrash).mockResolvedValueOnce({
        folders: [],
        files: [
          {
            id: 40,
            folder_id: null,
            encrypted_name: 'broken-ciphertext',
            size_bytes: 1,
            encrypted_fdk: 'fdk',
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
      });
      vi.spyOn(vaultSession, 'decryptMetadataName').mockRejectedValueOnce(new Error('bad cipher'));

      await driveState.loadTrash();

      expect(driveState.error.value).toBeNull();
      expect(driveState.trashEntries.value[0]?.decryptedName).toBeNull();
    });

    it('leaves trash names undecrypted when the vault is locked', async () => {
      await unlockVault();
      vi.mocked(driveApiMock.fetchTrash).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 41,
            folder_id: null,
            encrypted_name: 'encrypted-name',
            size_bytes: 1,
            encrypted_fdk: 'fdk',
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
      });
      vaultSession.lockVault();

      await driveState.loadTrash();

      expect(driveState.trashEntries.value[0]?.decryptedName).toBeNull();
    });

    it('discards a trash response that resolves after session rotation', async () => {
      await unlockVault();
      let resolveTrash: (value: unknown) => void = () => {};
      const pending = new Promise((resolve) => {
        resolveTrash = resolve;
      });
      vi.mocked(driveApiMock.fetchTrash).mockReturnValueOnce(pending as never);

      const loadPromise = driveState.loadTrash();
      currentSessionIdentity = { userId: 'user-1', jti: 'jti-rotated' };
      resolveTrash({
        folders: [],
        files: [
          {
            id: 42,
            folder_id: null,
            encrypted_name: 'enc',
            size_bytes: 1,
            encrypted_fdk: 'fdk',
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
      });
      await loadPromise;

      expect(driveState.trashEntries.value).toEqual([]);
      expect(driveState.isLoading.value).toBe(false);
    });

    it('clears decrypted trash presentation data on lock', async () => {
      await loadTrashFixture();
      expect(driveState.trashEntries.value[0]?.decryptedName).not.toBeNull();

      vaultSession.lockVault();

      expect(driveState.trashEntries.value.every((entry) => entry.decryptedName === null)).toBe(
        true,
      );
      expect(driveState.selectedKeys.value.size).toBe(0);
    });
  });

  describe('load tree and trash concurrency branches', () => {
    it('aborts the previous tree request when a new load starts', async () => {
      await unlockVault();
      let firstSignal: AbortSignal | undefined;
      let resolveFirst: (value: unknown) => void = () => {};
      const firstPage = new Promise((resolve) => {
        resolveFirst = resolve;
      });
      vi.mocked(driveApiMock.fetchTree)
        .mockImplementationOnce((async (options: FetchTreeOptions) => {
          firstSignal = options.signal;
          return firstPage;
        }) as never)
        .mockResolvedValueOnce({
          folders: [],
          files: [],
          has_more: false,
        });

      const firstLoad = driveState.loadTree();
      await driveState.loadTree();

      expect(firstSignal?.aborted).toBe(true);
      resolveFirst({
        folders: [{ id: 999, parent_id: null, encrypted_name: 'stale' }],
        files: [],
        has_more: false,
      });
      await firstLoad;

      expect(driveState.entries.value.some((entry) => entry.id === 999)).toBe(false);
    });

    it('aborts the previous trash request when a new load starts', async () => {
      await unlockVault();
      let firstSignal: AbortSignal | undefined;
      let resolveFirst: (value: unknown) => void = () => {};
      const firstPage = new Promise((resolve) => {
        resolveFirst = resolve;
      });
      vi.mocked(driveApiMock.fetchTrash)
        .mockImplementationOnce((async (signal?: AbortSignal) => {
          firstSignal = signal;
          return firstPage;
        }) as never)
        .mockResolvedValueOnce({ folders: [], files: [] });

      const firstLoad = driveState.loadTrash();
      await driveState.loadTrash();

      expect(firstSignal?.aborted).toBe(true);
      resolveFirst({ folders: [], files: [] });
      await firstLoad;
      expect(driveState.isLoading.value).toBe(false);
    });

    it('opens a preview, then publishes all 10,000 siblings with a single folder listing', async () => {
      const files = Array.from({ length: 10000 }, (_, i) => ({
        id: i + 1,
        folder_id: null,
        encrypted_name: 'cipher' + i,
        encrypted_fdk: 'fdk',
        size_bytes: 7,
        is_hidden: false,
        storage_provider: 'local' as const,
        external_storage_id: null,
      }));
      const ready = vi.fn(async () => {
        expect(driveState.currentEntries.value).toHaveLength(100);
      });
      vi.mocked(driveApiMock.fetchTree).mockImplementation(
        async ({ afterId = 0, fileLimit = 500, includeFolders = true } = {}) => {
          expect(includeFolders).toBe(afterId === 0);
          return {
            folders: [],
            files: files.slice(afterId, afterId + fileLimit),
            has_more: afterId + fileLimit < files.length,
          };
        },
      );
      await driveState.loadTree({ ready });
      expect(ready).toHaveBeenCalledOnce();
      expect(driveState.error.value).toBeNull();
      expect(driveState.currentEntries.value).toHaveLength(files.length);
      expect(driveApiMock.fetchTree).toHaveBeenCalledTimes(21);
      expect(new Set(driveState.entries.value.map((entry) => entry.id)).size).toBe(files.length);
    });

    it('rejects duplicate file ids across pagination and requests pages without folders', async () => {
      await unlockVault();
      const duplicate = {
        id: 1,
        folder_id: null,
        encrypted_name: 'enc',
        size_bytes: 1,
        encrypted_fdk: 'fdk',
        is_hidden: false,
        storage_provider: 'local' as const,
        external_storage_id: null,
      };
      vi.mocked(driveApiMock.fetchTree)
        .mockResolvedValueOnce({ folders: [], files: [duplicate], has_more: true })
        .mockResolvedValueOnce({ folders: [], files: [duplicate], has_more: false });

      await driveState.loadTree();

      expect(driveState.error.value).toMatch(/Duplicate file id 1 detected in pagination/i);
      expect(driveApiMock.fetchTree).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ includeFolders: false, afterId: 1 }),
      );
    });

    it('ignores tree errors that arrive after session rotation', async () => {
      await unlockVault();
      vi.mocked(driveApiMock.fetchTree).mockImplementationOnce(async () => {
        currentSessionIdentity = { userId: 'user-1', jti: 'jti-rotated' };
        throw new Error('late failure');
      });

      await driveState.loadTree();

      expect(driveState.error.value).toBeNull();
      expect(driveState.isLoading.value).toBe(false);
    });

    it('clears the loading flag when presentation data is cleared mid-load', async () => {
      await unlockVault();
      vi.mocked(driveApiMock.fetchTree).mockReturnValueOnce(
        new Promise(() => {
          // never resolves
        }) as never,
      );

      void driveState.loadTree();
      await vi.waitFor(() => expect(driveState.isLoading.value).toBe(true));
      driveState.clearDecryptedPresentationData();

      expect(driveState.isLoading.value).toBe(false);
    });

    it('discards a resolved trash response after presentation data is cleared', async () => {
      await unlockVault();
      let resolveTrash: (value: unknown) => void = () => {};
      const pending = new Promise((resolve) => {
        resolveTrash = resolve;
      });
      vi.mocked(driveApiMock.fetchTrash).mockReturnValueOnce(pending as never);

      const loadPromise = driveState.loadTrash();
      driveState.clearDecryptedPresentationData();
      resolveTrash({
        folders: [{ id: 10, parent_id: null, encrypted_name: 'stale' }],
        files: [],
      });
      await loadPromise;

      expect(driveState.trashEntries.value).toEqual([]);
    });

    it('does not decrypt a tree while the vault is locked', async () => {
      const decryptSpy = vi.spyOn(vaultSession, 'decryptMetadataName');
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [{ id: 10, parent_id: null, encrypted_name: 'enc' }],
        files: [],
        has_more: false,
      });

      await driveState.loadTree();

      expect(driveState.entries.value).toHaveLength(1);
      expect(driveState.entries.value[0]?.decryptedName).toBeNull();
      expect(decryptSpy).not.toHaveBeenCalled();
    });

    it('discards pagination pages that resolve after session rotation', async () => {
      await unlockVault();
      const firstFile = {
        id: 1,
        folder_id: null,
        encrypted_name: 'enc',
        size_bytes: 1,
        encrypted_fdk: 'fdk',
        is_hidden: false,
        storage_provider: 'local' as const,
        external_storage_id: null,
      };
      vi.mocked(driveApiMock.fetchTree)
        .mockResolvedValueOnce({ folders: [], files: [firstFile], has_more: true })
        .mockImplementationOnce(async () => {
          currentSessionIdentity = { userId: 'user-1', jti: 'jti-rotated' };
          return { folders: [], files: [], has_more: false };
        });

      await driveState.loadTree();

      expect(driveState.entries.value).toEqual([]);
      expect(driveState.error.value).toBeNull();
    });

    it('ignores trash errors that arrive after session rotation', async () => {
      await unlockVault();
      vi.mocked(driveApiMock.fetchTrash).mockImplementationOnce(async () => {
        currentSessionIdentity = { userId: 'user-1', jti: 'jti-rotated' };
        throw new Error('late trash failure');
      });

      await driveState.loadTrash();

      expect(driveState.error.value).toBeNull();
      expect(driveState.isLoading.value).toBe(false);
    });

    it('keeps folder names null when trash folder decryption fails', async () => {
      await unlockVault();
      vi.mocked(driveApiMock.fetchTrash).mockResolvedValue({
        folders: [{ id: 10, parent_id: null, encrypted_name: 'bad-folder' }],
        files: [],
      });
      vi.spyOn(vaultSession, 'decryptMetadataName').mockRejectedValueOnce(new Error('bad cipher'));

      await driveState.loadTrash();

      expect(driveState.error.value).toBeNull();
      expect(driveState.trashEntries.value[0]).toMatchObject({
        id: 10,
        kind: 'folder',
        decryptedName: null,
      });
    });

    it('discards trash results when identity rotates during folder decryption', async () => {
      await unlockVault();
      vi.mocked(driveApiMock.fetchTrash).mockResolvedValue({
        folders: [{ id: 10, parent_id: null, encrypted_name: 'folder-enc' }],
        files: [],
      });
      vi.spyOn(vaultSession, 'decryptMetadataName').mockImplementationOnce(async () => {
        currentSessionIdentity = { userId: 'user-1', jti: 'jti-rotated' };
        return 'Folder';
      });

      await driveState.loadTrash();

      expect(driveState.trashEntries.value).toEqual([]);
    });

    it('discards trash results when identity rotates during file decryption', async () => {
      await unlockVault();
      vi.mocked(driveApiMock.fetchTrash).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 30,
            folder_id: null,
            encrypted_name: 'file-enc',
            size_bytes: 1,
            encrypted_fdk: 'fdk',
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
      });
      vi.spyOn(vaultSession, 'decryptMetadataName').mockImplementationOnce(async () => {
        currentSessionIdentity = { userId: 'user-1', jti: 'jti-rotated' };
        return 'File';
      });

      await driveState.loadTrash();

      expect(driveState.trashEntries.value).toEqual([]);
    });
  });

  describe('quota, linked accounts and storage provider preferences', () => {
    it('loads quota and defaults optional gdrive fields to zero', async () => {
      vi.mocked(driveApiMock.fetchQuota).mockResolvedValue({
        used_bytes: 5,
        max_bytes: 10,
      });

      await driveState.loadQuota();

      expect(driveState.quota.value).toEqual({
        usedBytes: 5,
        maxBytes: 10,
        usedFiles: 0,
        maxFiles: 0,
        gdriveUsedBytes: 0,
        gdriveMaxBytes: 0,
      });

      vi.mocked(driveApiMock.fetchQuota).mockResolvedValue({
        used_bytes: 6,
        max_bytes: 10,
        gdrive_used_bytes: 2,
        gdrive_max_bytes: 4,
      });
      await driveState.loadQuota();

      expect(driveState.quota.value.gdriveUsedBytes).toBe(2);
      expect(driveState.quota.value.gdriveMaxBytes).toBe(4);
    });

    it('keeps the last quota when loading fails', async () => {
      vi.mocked(driveApiMock.fetchQuota).mockResolvedValue({ used_bytes: 7, max_bytes: 9 });
      await driveState.loadQuota();

      vi.mocked(driveApiMock.fetchQuota).mockRejectedValue(new Error('offline'));
      await driveState.loadQuota();

      expect(driveState.quota.value.usedBytes).toBe(7);
      expect(driveState.quota.value.maxBytes).toBe(9);
    });

    it('maps linked Google accounts and clears them on failure', async () => {
      vi.mocked(driveApiMock.getLinkedGoogleAccounts).mockResolvedValue([
        {
          id: 1,
          account_email: 'a@test.com',
          account_picture: 'https://pic/a.png',
          root_folder_id: 'root-a',
          status: 'unlinking',
        },
        { id: 2, account_email: 'b@test.com' },
      ]);

      await driveState.loadLinkedAccounts();

      expect(driveState.linkedAccounts.value).toEqual([
        {
          id: 1,
          accountEmail: 'a@test.com',
          accountPicture: 'https://pic/a.png',
          rootFolderId: 'root-a',
          status: 'unlinking',
        },
        {
          id: 2,
          accountEmail: 'b@test.com',
          accountPicture: undefined,
          rootFolderId: undefined,
          status: 'ready',
        },
      ]);

      vi.mocked(driveApiMock.getLinkedGoogleAccounts).mockRejectedValue(new Error('offline'));
      await driveState.loadLinkedAccounts();
      expect(driveState.linkedAccounts.value).toEqual([]);
    });

    it('unlinks an account and reloads accounts, tree and quota', async () => {
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [],
        files: [],
        has_more: false,
      });

      await driveState.unlinkGoogleAccount(7, true);

      expect(driveApiMock.unlinkGoogleAccount).toHaveBeenCalledWith(7, true);
      expect(apiClientMock.get).not.toHaveBeenCalled();
      expect(driveApiMock.getLinkedGoogleAccounts).toHaveBeenCalled();
      expect(driveApiMock.fetchTree).toHaveBeenCalled();
      expect(driveApiMock.fetchQuota).toHaveBeenCalled();
    });

    it('redirects to the Google authorization URL after generating state', async () => {
      vi.mocked(driveApiMock.generateGoogleState).mockResolvedValue({ state: 'oauth-state' });
      const config = vi
        .spyOn(appConfig, 'loadGoogleClientId')
        .mockResolvedValue('instance-drive-client-id');
      const assignSpy = vi.fn();
      vi.stubGlobal('window', {
        location: { origin: 'https://app.test', assign: assignSpy },
      });

      try {
        await driveState.linkGoogleDrive();
      } finally {
        vi.unstubAllGlobals();
        config.mockRestore();
      }

      expect(driveApiMock.generateGoogleState).toHaveBeenCalledOnce();
      expect(assignSpy).toHaveBeenCalledOnce();
      const target = String(assignSpy.mock.calls[0]?.[0]);
      expect(target).toContain('https://accounts.google.com/o/oauth2/v2/auth');
      expect(target).toContain('state=oauth-state');
      expect(target).toContain('client_id=instance-drive-client-id');
      expect(target).toContain('redirect_uri=https%3A%2F%2Fapp.test%2Fauth%2Fcallback');
    });

    it('leaves Google Drive linking disabled when the instance has no client ID', async () => {
      const config = vi.spyOn(appConfig, 'loadGoogleClientId').mockResolvedValue(null);
      try {
        await expect(driveState.linkGoogleDrive()).rejects.toThrow(
          'O OAuth do Google está indisponível',
        );
        expect(driveApiMock.generateGoogleState).not.toHaveBeenCalled();
      } finally {
        config.mockRestore();
      }
    });

    it('persists the preferred storage provider and tolerates storage failures', () => {
      localStorage.removeItem('preferred_storage_provider');
      const freshState = createDriveState({
        driveApi: driveApiMock,
        vaultSession,
        authSession: mockAuthSession as never,
        authState,
      });
      expect(freshState.storageProvider.value).toBe('local');

      freshState.setStorageProvider('google_drive');
      expect(localStorage.getItem('preferred_storage_provider')).toBe('google_drive');

      const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('quota exceeded');
      });
      expect(() => freshState.setStorageProvider('local')).not.toThrow();
      expect(freshState.storageProvider.value).toBe('local');
      setItemSpy.mockRestore();

      localStorage.setItem('preferred_storage_provider', 'google_drive');
      const restoredState = createDriveState({
        driveApi: driveApiMock,
        vaultSession,
        authSession: mockAuthSession as never,
        authState,
      });
      expect(restoredState.storageProvider.value).toBe('google_drive');

      localStorage.removeItem('preferred_storage_provider');
    });
  });

  describe('trash retention and trash mutations', () => {
    async function loadTrashWithTree(): Promise<void> {
      await unlockVault();
      const encRoot = await vaultSession.encryptMetadataName('Trash Root');
      const encChild = await vaultSession.encryptMetadataName('Trash Child');
      const encFile = await vaultSession.encryptMetadataName('trash.txt');
      vi.mocked(driveApiMock.fetchTrash).mockResolvedValue({
        folders: [
          { id: 10, parent_id: null, encrypted_name: encRoot },
          { id: 20, parent_id: 10, encrypted_name: encChild },
        ],
        files: [
          {
            id: 30,
            folder_id: 20,
            encrypted_name: encFile,
            size_bytes: 1,
            encrypted_fdk: 'fdk',
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
      });
      await driveState.loadTrash();
    }

    it('loads and updates trash retention and keeps the previous value on failure', async () => {
      vi.mocked(driveApiMock.getTrashRetention).mockResolvedValue({ days: 7 });
      await driveState.loadTrashRetention();
      expect(driveState.trashRetentionDays.value).toBe(7);

      vi.mocked(driveApiMock.getTrashRetention).mockRejectedValue(new Error('offline'));
      await driveState.loadTrashRetention();
      expect(driveState.trashRetentionDays.value).toBe(7);

      vi.mocked(driveApiMock.setTrashRetention).mockResolvedValue({ days: 14 });
      await driveState.setTrashRetention(14);
      expect(driveState.trashRetentionDays.value).toBe(14);
      expect(driveApiMock.setTrashRetention).toHaveBeenCalledWith(14);
    });

    it('propagates failures when updating trash retention', async () => {
      vi.mocked(driveApiMock.setTrashRetention).mockRejectedValue(new Error('denied'));
      await expect(driveState.setTrashRetention(1)).rejects.toThrow('denied');
    });

    it('permanently deletes single files and folders from trash', async () => {
      await loadTrashWithTree();
      vi.mocked(driveApiMock.hardDeleteFolder).mockResolvedValue(undefined);
      vi.mocked(driveApiMock.hardDeleteFile).mockResolvedValue(undefined);

      const folder = driveState.trashEntries.value.find(
        (entry) => entry.kind === 'folder' && entry.id === 10,
      )!;
      const file = driveState.trashEntries.value.find(
        (entry) => entry.kind === 'file' && entry.id === 30,
      )!;

      await driveState.permanentDeleteEntry(file);
      expect(driveApiMock.hardDeleteFile).toHaveBeenCalledWith(30, expect.any(AbortSignal));

      await driveState.permanentDeleteEntry(folder);
      expect(driveApiMock.hardDeleteFolder).toHaveBeenCalledWith(10, expect.any(AbortSignal));
      expect(driveState.trashEntries.value).toEqual([]);
    });

    it('batch permanently deletes files and folders and ignores empty selections', async () => {
      await loadTrashWithTree();
      vi.mocked(driveApiMock.batchPermanentDeleteFiles).mockResolvedValue(undefined);
      vi.mocked(driveApiMock.batchPermanentDeleteFolders).mockResolvedValue(undefined);

      await driveState.permanentDeleteEntries([]);
      expect(driveApiMock.batchPermanentDeleteFiles).not.toHaveBeenCalled();

      const file = driveState.trashEntries.value.find((entry) => entry.kind === 'file')!;
      const folder = driveState.trashEntries.value.find(
        (entry) => entry.kind === 'folder' && entry.id === 10,
      )!;

      await driveState.permanentDeleteEntries([file, folder]);

      expect(driveApiMock.batchPermanentDeleteFiles).toHaveBeenCalledWith(
        [30],
        expect.any(AbortSignal),
      );
      expect(driveApiMock.batchPermanentDeleteFolders).toHaveBeenCalledWith(
        [10],
        expect.any(AbortSignal),
      );
      expect(driveState.trashEntries.value).toEqual([]);
      expect(driveState.selectedKeys.value.size).toBe(0);
    });

    it('restores folders in batch and ignores empty selections', async () => {
      await loadTrashWithTree();
      vi.mocked(driveApiMock.restoreFolder).mockResolvedValue(undefined);
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [],
        files: [],
        has_more: false,
      });

      await driveState.restoreEntries([]);
      expect(driveApiMock.restoreFolder).not.toHaveBeenCalled();

      const folder = driveState.trashEntries.value.find(
        (entry) => entry.kind === 'folder' && entry.id === 10,
      )!;
      await driveState.restoreEntries([folder]);

      expect(driveApiMock.restoreFolder).toHaveBeenCalledWith(10, expect.any(AbortSignal));
      expect(driveState.trashEntries.value).toEqual([]);
      expect(driveApiMock.fetchTree).toHaveBeenCalled();
    });
  });

  describe('drive mutations and operation context', () => {
    async function loadMutationFixture(): Promise<{
      folder: DriveEntry;
      child: DriveEntry;
      file: DriveEntry;
    }> {
      await unlockVault();
      const encRoot = await vaultSession.encryptMetadataName('Root');
      const encChild = await vaultSession.encryptMetadataName('Child');
      const encFile = await vaultSession.encryptMetadataName('file.txt');
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [
          { id: 10, parent_id: null, encrypted_name: encRoot },
          { id: 20, parent_id: 10, encrypted_name: encChild },
        ],
        files: [
          {
            id: 30,
            folder_id: 10,
            encrypted_name: encFile,
            size_bytes: 10,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      });
      await driveState.loadTree();
      return {
        folder: driveState.entries.value.find(
          (entry) => entry.kind === 'folder' && entry.id === 10,
        )!,
        child: driveState.entries.value.find(
          (entry) => entry.kind === 'folder' && entry.id === 20,
        )!,
        file: driveState.entries.value.find((entry) => entry.kind === 'file' && entry.id === 30)!,
      };
    }

    it('trashes a single file and a single folder with descendants removed', async () => {
      const { folder, file } = await loadMutationFixture();
      vi.mocked(driveApiMock.trashFile).mockResolvedValue(undefined);
      vi.mocked(driveApiMock.trashFolder).mockResolvedValue(undefined);

      await driveState.trashEntry(file);
      expect(driveApiMock.trashFile).toHaveBeenCalledWith(30, expect.any(AbortSignal));
      expect(driveState.entries.value.some((entry) => entry.id === 30)).toBe(false);

      await driveState.trashEntry(folder);
      expect(driveApiMock.trashFolder).toHaveBeenCalledWith(10, expect.any(AbortSignal));
      expect(driveState.entries.value).toEqual([]);
      expect(driveState.selectedKeys.value.size).toBe(0);
    });

    it('ignores empty trash selections', async () => {
      await loadMutationFixture();
      await driveState.trashSelectedEntries([]);
      expect(driveApiMock.batchTrashFiles).not.toHaveBeenCalled();
      expect(driveApiMock.batchTrashFolders).not.toHaveBeenCalled();
    });

    it('renames multiple entries in one encrypted transaction', async () => {
      const { folder, file } = await loadMutationFixture();
      vi.mocked(driveApiMock.updateFile).mockResolvedValue(undefined);
      vi.mocked(driveApiMock.updateFolder).mockResolvedValue(undefined);

      await driveState.renameEntries([
        { entry: file!, name: 'renamed.txt' },
        { entry: folder!, name: 'renamed-folder' },
      ]);

      expect(driveApiMock.mutateBatch).toHaveBeenCalledTimes(1);
      const body = vi.mocked(driveApiMock.mutateBatch).mock.calls[0]![0];
      expect(body.action).toBe('rename');
      expect(body.items).toHaveLength(2);
      expect(body.items[0]?.previous_encrypted_name).toBe(file!.encryptedName);
      expect(driveApiMock.updateFile).not.toHaveBeenCalled();
      expect(driveApiMock.updateFolder).not.toHaveBeenCalled();
      expect(
        driveState.entries.value.find((entry) => entry.kind === 'file' && entry.id === 30)
          ?.decryptedName,
      ).toBe('renamed.txt');
      expect(
        driveState.entries.value.find((entry) => entry.kind === 'folder' && entry.id === 10)
          ?.decryptedName,
      ).toBe('renamed-folder');
    });

    it('moves only confirmed batches and reports partial failures', async () => {
      const { file } = await loadMutationFixture();
      const items = Array.from({ length: 101 }, (_, i) => ({
        ...file!,
        id: i + 200,
        parentId: 10,
        decryptedName: 'entry' + i,
      }));
      driveState.entries.value = items;
      vi.mocked(driveApiMock.mutateBatch)
        .mockResolvedValueOnce(items.slice(0, 100).map(() => ({})))
        .mockRejectedValueOnce(new Error('conflito'));
      await expect(driveState.moveEntries(items, null)).rejects.toThrow(
        /100 de 101 itens confirmados.*conflito/,
      );
      expect(driveState.entries.value.filter((entry) => entry.parentId === null)).toHaveLength(100);
      expect(driveState.entries.value[100]?.parentId).toBe(10);
    });

    it('restores folders before files in the same request', async () => {
      const { file, folder } = await loadMutationFixture();
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        files: [],
        folders: [],
        has_more: false,
      });
      await driveState.restoreEntries([file!, folder!]);
      expect(driveApiMock.mutateBatch).toHaveBeenCalledWith(
        {
          action: 'restore',
          items: [
            { kind: 'folder', id: folder!.id },
            { kind: 'file', id: file!.id },
          ],
        },
        expect.any(AbortSignal),
      );
    });

    it('rejects invalid or duplicate names before applying any batch rename', async () => {
      const { folder, file } = await loadMutationFixture();

      await expect(
        driveState.renameEntries([
          { entry: file!, name: 'ok.txt' },
          { entry: folder!, name: 'bad/name' },
        ]),
      ).rejects.toThrow('O nome contém caracteres inválidos');
      expect(driveApiMock.updateFile).not.toHaveBeenCalled();
      expect(driveApiMock.updateFolder).not.toHaveBeenCalled();

      await expect(
        driveState.renameEntries([
          { entry: file!, name: 'Igual.txt' },
          { entry: folder!, name: 'igual.txt' },
        ]),
      ).rejects.toThrow('Nomes duplicados no mesmo lote');
      expect(driveApiMock.updateFile).not.toHaveBeenCalled();
      expect(driveApiMock.updateFolder).not.toHaveBeenCalled();
    });

    it('refuses a batch with an existing sibling before the first rename', async () => {
      const { folder, file } = await loadMutationFixture();
      const rootSibling = { ...folder!, id: 999, decryptedName: 'Nome ocupado' };
      driveState.entries.value = [...driveState.entries.value, rootSibling];
      await expect(
        driveState.renameEntries([
          { entry: file!, name: 'válido.txt' },
          { entry: folder!, name: 'nome ocupado' },
        ]),
      ).rejects.toThrow(/nome/);
      expect(driveApiMock.updateFile).not.toHaveBeenCalled();
      expect(driveApiMock.updateFolder).not.toHaveBeenCalled();
    });

    it('moves a folder to the root and ignores empty move operations', async () => {
      const { child } = await loadMutationFixture();
      vi.mocked(driveApiMock.updateFolder).mockResolvedValue(undefined);

      await driveState.moveEntries([], null);
      expect(driveApiMock.updateFolder).not.toHaveBeenCalled();

      await driveState.moveEntries([child!], null);
      expect(driveApiMock.updateFolder).toHaveBeenCalledWith(
        20,
        expect.objectContaining({ parentId: null }),
      );
      expect(
        driveState.entries.value.find((entry) => entry.kind === 'folder' && entry.id === 20)
          ?.parentId,
      ).toBeNull();
    });

    it('rejects mutations that finish after the session identity changes', async () => {
      const { file } = await loadMutationFixture();
      vi.mocked(driveApiMock.updateFile).mockImplementation(async () => {
        currentSessionIdentity = { userId: 'user-1', jti: 'jti-rotated' };
      });

      await expect(driveState.renameEntry(file!, 'after-rotation.txt')).rejects.toThrow(
        'VAULT_OPERATION_CANCELLED',
      );
    });

    it('aborts in-flight mutations when presentation data is cleared', async () => {
      const { file } = await loadMutationFixture();
      let resolveUpdate: () => void = () => {};
      let capturedSignal: AbortSignal | undefined;
      vi.mocked(driveApiMock.updateFile).mockImplementation(async (_id, request) => {
        capturedSignal = request.signal;
        await new Promise<void>((resolve) => {
          resolveUpdate = resolve;
        });
      });

      const renamePromise = driveState.renameEntry(file!, 'aborted.txt');
      for (let i = 0; i < 20 && !capturedSignal; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(capturedSignal).toBeDefined();

      driveState.clearDecryptedPresentationData();
      expect(capturedSignal?.aborted).toBe(true);

      resolveUpdate();
      await expect(renamePromise).rejects.toThrow('VAULT_OPERATION_CANCELLED');
    });

    it('rejects createFolder when the session changes during name encryption', async () => {
      await unlockVault();
      const originalEncrypt = vaultSession.encryptMetadataName.bind(vaultSession);
      vi.spyOn(vaultSession, 'encryptMetadataName').mockImplementationOnce(async (name) => {
        driveState.clearDecryptedPresentationData();
        return originalEncrypt(name);
      });

      await expect(driveState.createFolder('Cancelled Folder')).rejects.toThrow(
        'VAULT_OPERATION_CANCELLED',
      );
      expect(driveApiMock.createFolder).not.toHaveBeenCalled();
    });

    it('rejects createFolder when the user context disappears during encryption', async () => {
      await unlockVault();
      const originalEncrypt = vaultSession.encryptMetadataName.bind(vaultSession);
      vi.spyOn(vaultSession, 'encryptMetadataName').mockImplementationOnce(async (name) => {
        const encrypted = await originalEncrypt(name);
        currentSessionIdentity = null;
        return encrypted;
      });

      await expect(driveState.createFolder('No Context')).rejects.toThrow(
        'VAULT_OPERATION_CANCELLED',
      );
      expect(driveApiMock.createFolder).not.toHaveBeenCalled();
    });

    it('rejects renames when the session changes during name encryption', async () => {
      const { file } = await loadMutationFixture();
      const originalEncrypt = vaultSession.encryptMetadataName.bind(vaultSession);
      vi.spyOn(vaultSession, 'encryptMetadataName').mockImplementationOnce(async (name) => {
        driveState.clearDecryptedPresentationData();
        return originalEncrypt(name);
      });

      await expect(driveState.renameEntry(file!, 'cancelled.txt')).rejects.toThrow(
        'VAULT_OPERATION_CANCELLED',
      );
      expect(driveApiMock.updateFile).not.toHaveBeenCalled();
    });

    it('rejects operations without a user context', async () => {
      const { file } = await loadMutationFixture();
      currentSessionIdentity = null;

      await expect(driveState.trashEntry(file!)).rejects.toThrow('USER_CONTEXT_MISSING');
      await expect(driveState.permanentDeleteEntry(file!)).rejects.toThrow('USER_CONTEXT_MISSING');
      await expect(driveState.emptyTrash()).rejects.toThrow('USER_CONTEXT_MISSING');
    });

    it('rejects an exact duplicate locally before requesting folder creation', async () => {
      await unlockVault();
      const encExisting = await vaultSession.encryptMetadataName('Existing');
      vi.mocked(driveApiMock.fetchTree).mockResolvedValue({
        folders: [{ id: 88, parent_id: null, encrypted_name: encExisting }],
        files: [],
        has_more: false,
      });
      await driveState.loadTree();
      const before = driveState.entries.value.length;
      vi.mocked(driveApiMock.createFolder).mockResolvedValue({ id: 88, message: 'already exists' });

      await expect(driveState.createFolder('Existing')).rejects.toThrow('Já existe');

      expect(driveApiMock.createFolder).not.toHaveBeenCalled();
      expect(driveState.entries.value).toHaveLength(before);
    });

    it('blocks createFolder while locked or without a session context', async () => {
      await expect(driveState.createFolder('Locked Folder')).rejects.toThrow('VAULT_LOCKED');

      await unlockVault();
      currentSessionIdentity = null;
      await expect(driveState.createFolder('No Session')).rejects.toThrow('USER_CONTEXT_MISSING');

      currentSessionIdentity = { userId: 'user-1', jti: 'jti-1' };
      vi.mocked(driveApiMock.createFolder).mockRejectedValue(new ApiError(409, 'exists'));
      await expect(driveState.createFolder('Conflict')).rejects.toThrow(ApiError);
    });

    it('does not cancel in-flight mutations when loadTree runs concurrently', async () => {
      await unlockVault();
      let resolveTree!: (value: { folders: []; files: []; has_more: boolean }) => void;
      vi.mocked(driveApiMock.fetchTree).mockReturnValueOnce(
        new Promise((resolve) => {
          resolveTree = resolve;
        }),
      );
      let resolveCreate!: (value: { id: number }) => void;
      vi.mocked(driveApiMock.createFolder).mockReturnValueOnce(
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
      );

      const createPromise = driveState.createFolder('Simultanea');
      const loadPromise = driveState.loadTree();

      resolveTree({ folders: [], files: [], has_more: false });
      await loadPromise;

      resolveCreate({ id: 321 });
      await expect(createPromise).resolves.toBe(321);
      expect(driveState.entries.value.some((entry) => entry.decryptedName === 'Simultanea')).toBe(
        true,
      );
    });
  });
});
