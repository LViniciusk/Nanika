import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createDriveApi, type DriveApi } from '@/entities/drive-entry/api/drive-api';
import { type ApiClient, ApiError } from '@/shared/api/api-client';
import { appConfig } from '@/shared/config/app-config';

const uploadApiUrl = 'https://uploads.example.test/backend';

describe('DriveApi', () => {
  let apiClientMock: ApiClient;
  let driveApi: DriveApi;

  beforeEach(() => {
    appConfig.uploadApiUrl = uploadApiUrl;
    apiClientMock = {
      request: vi.fn(),
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      delete: vi.fn(),
    };
    driveApi = createDriveApi({ apiClient: apiClientMock });
  });

  it('requires an exact ordered confirmation of the selection', async () => {
    const signal = new AbortController().signal;
    const items = [
      { kind: 'file' as const, id: 2 },
      { kind: 'folder' as const, id: 2 },
    ];
    const body = { action: 'restore' as const, items };
    vi.mocked(apiClientMock.post)
      .mockResolvedValueOnce({ items: [...items].reverse() })
      .mockResolvedValueOnce({ items });
    await expect(driveApi.mutateBatch(body, signal)).rejects.toThrow(/lote inválida/);
    expect(await driveApi.mutateBatch(body, signal)).toEqual(items);
    expect(apiClientMock.post).toHaveBeenCalledWith('/tree/batch', body, {
      signal,
      withCredentials: true,
    });
  });

  it('rejects repeated trash cursors and requests the visible folder first', async () => {
    vi.mocked(apiClientMock.get).mockResolvedValue({
      files: [],
      folders: [{ id: 3, encrypted_name: 'enc', parent_id: null }],
      next_folder: 3,
      next_file: 0,
    });
    const page = await driveApi.fetchTrash(undefined, { preview: 9 });
    expect(apiClientMock.get).toHaveBeenCalledWith(
      '/trash?page_size=100&preview_folder=9',
      expect.anything(),
    );
    expect(page.next).toEqual({ folder: 3, file: 0 });
    await expect(driveApi.fetchTrash(undefined, { cursor: page.next })).rejects.toThrow(
      'invalid cursor',
    );
  });

  describe('fetchTree', () => {
    it('checks both scoped cursors and rejects unrelated or stalled windows', async () => {
      const data = {
        folder_scope: 5,
        files: [],
        folders: [],
        has_more: true,
        scope_cursor: { files: 12, folders: 23 },
      };
      const request = { folderScope: 5, afterId: 7, afterFolderId: 23 };
      vi.mocked(apiClientMock.get).mockResolvedValueOnce(data);
      expect(await driveApi.fetchTree(request)).toMatchObject({
        folderScope: 5,
        scopeCursor: { files: 12, folders: 23 },
      });
      expect(vi.mocked(apiClientMock.get).mock.calls.at(-1)![0]).toContain(
        'folder_scope=5&after_folder_id=23',
      );
      for (const invalid of [
        { folder_scope: 1 },
        { scope_cursor: { files: 7, folders: 23 } },
        { scope_cursor: { files: 18, folders: 20 } },
        { scope_cursor: null },
        { folder_missing: true },
      ]) {
        vi.mocked(apiClientMock.get).mockResolvedValueOnce({ ...data, ...invalid });
        await expect(driveApi.fetchTree(request)).rejects.toThrow(/INVALID_TREE_RESPONSE/);
      }
    });
    it('keeps folder and change cursors separate and validates the frozen upper bound', async () => {
      const response = {
        folder_scope: 8,
        revision: 'head',
        delta: true,
        delta_cursor: '0.91',
        folders: [],
        files: [],
        changed_files: [3, 91],
        changed_folders: [],
        has_more: true,
      };
      const opts = { since: 'base', folderScope: 8 };
      vi.mocked(apiClientMock.get).mockResolvedValueOnce(response);
      expect(await driveApi.fetchTree(opts)).toMatchObject({ deltaCursor: '0.91', folderScope: 8 });
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({
        ...response,
        changed_files: [93],
        delta_cursor: undefined,
        has_more: false,
      });
      await driveApi.fetchTree({ ...opts, until: 'head', afterChange: '0.91' });
      expect(apiClientMock.get).toHaveBeenLastCalledWith(
        '/tree?since=base&until=head&after_change=0.91&folder_scope=8',
        expect.anything(),
      );
      for (const invalid of [
        { revision: 'changed' },
        { delta_cursor: '1.91' },
        { delta_cursor: undefined },
        { scope_cursor: { files: 3, folders: 5 } },
        { has_more: false },
        { changed_files: [91, 3] },
        { changed_files: [] },
        {
          changed_files: Array.from({ length: 500 }, (_, i) => i + 1),
          changed_folders: [1],
          delta_cursor: '1.1',
        },
        {
          changed_folders: [2],
          delta_cursor: '1.2',
          folders: [{ id: 3, parent_id: null, encrypted_name: 'other' }],
        },
      ]) {
        vi.mocked(apiClientMock.get).mockResolvedValueOnce({ ...response, ...invalid });
        await expect(
          driveApi.fetchTree({ ...opts, until: 'head', afterChange: '0.2' }),
        ).rejects.toThrow(/INVALID_TREE_RESPONSE/);
      }
    });

    it('validates revision responses and URL-encodes cursors', async () => {
      const response = {
        revision: 'next',
        delta: true,
        folders: [],
        files: [],
        changed_folders: [2],
        changed_files: [3],
        has_more: false,
      };
      vi.mocked(apiClientMock.get).mockResolvedValue(response);
      expect(await driveApi.fetchTree({ since: 'abc&d' })).toMatchObject({
        revision: 'next',
        delta: { folders: [2], files: [3] },
      });
      expect(apiClientMock.get).toHaveBeenCalledWith('/tree?since=abc%26d', expect.anything());
      await expect(driveApi.fetchTree()).rejects.toThrow(/invalid delta/);
      for (const changed_files of [[0], [1, 1], [1.5], ['2'], null]) {
        vi.mocked(apiClientMock.get).mockResolvedValue({ ...response, changed_files });
        await expect(driveApi.fetchTree({ since: 'old' })).rejects.toThrow(/changed ids/);
      }
    });

    it('calls GET /tree with withCredentials=true when no options are provided', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [],
        has_more: false,
      });

      const res = await driveApi.fetchTree();

      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/tree',
        expect.objectContaining({ withCredentials: true }),
      );
      expect(res).toEqual({ folders: [], files: [], has_more: false });
    });

    it('builds query parameters for pagination and include_folders correctly', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [],
        has_more: true,
      });

      const controller = new AbortController();
      await driveApi.fetchTree({
        fileLimit: 100,
        afterId: 400,
        includeFolders: false,
        signal: controller.signal,
      });

      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/tree?file_limit=100&after_id=400&include_folders=false',
        expect.objectContaining({
          withCredentials: true,
          signal: controller.signal,
        }),
      );
    });

    it('validates returned folder and file DTOs strictly', async () => {
      const rawResponse = {
        folders: [
          { id: 10, parent_id: null, encrypted_name: 'enc-folder-1' },
          {
            id: 20,
            parent_id: 10,
            encrypted_name: 'enc-folder-2',
            created_at: '2026-11-27T12:00:00Z',
            updated_at: '2026-11-28T12:00:00Z',
          },
        ],
        files: [
          {
            id: 101,
            folder_id: 10,
            encrypted_name: 'enc-file-1',
            size_bytes: 1024,
            encrypted_fdk: 'enc-fdk-1',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
            mime_type: 'image/png',
            created_at: '2026-11-27T13:00:00Z',
            updated_at: '2026-11-28T13:00:00Z',
          },
          {
            id: 102,
            folder_id: null,
            encrypted_name: 'enc-file-2',
            size_bytes: 2048,
            encrypted_fdk: 'enc-fdk-2',
            is_hidden: true,
            storage_provider: 'local',
            external_storage_id: 5,
          },
        ],
        has_more: true,
      };

      vi.mocked(apiClientMock.get).mockResolvedValue(rawResponse);

      const res = await driveApi.fetchTree();

      expect(res.folders).toHaveLength(2);
      expect(res.folders[0]).toEqual({ id: 10, parent_id: null, encrypted_name: 'enc-folder-1' });
      expect(res.folders[1]).toEqual(rawResponse.folders[1]);

      expect(res.files).toHaveLength(2);
      expect(res.files[0]?.id).toBe(101);
      expect(res.files[0]?.size_bytes).toBe(1024);
      expect(res.files[0]?.created_at).toBe('2026-11-27T13:00:00Z');
      expect(res.files[0]?.updated_at).toBe('2026-11-28T13:00:00Z');
      expect(res.files[1]?.id).toBe(102);
      expect(res.files[1]?.size_bytes).toBe(2048);
      expect(res.files[1]?.is_hidden).toBe(true);
      expect(res.files[1]?.external_storage_id).toBe(5);
      expect(res.has_more).toBe(true);
    });

    it('throws error if tree response structure is invalid', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue(null as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/invalid.*response|tree/i);

      vi.mocked(apiClientMock.get).mockResolvedValue({ folders: 'not-an-array' } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/invalid.*response|tree/i);

      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [],
        has_more: 'yes',
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/invalid.*response|tree/i);

      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: 'not-an-array',
        has_more: false,
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/invalid.*response|tree/i);
    });

    it('throws error if any folder or file record in tree is malformed', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [{ id: 1, parent_id: 'bad', encrypted_name: 'f1' }],
        files: [],
        has_more: false,
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/invalid.*response|tree/i);

      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 1,
            folder_id: null,
            encrypted_name: '',
            size_bytes: 10,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/invalid.*response|tree/i);
    });

    it('rejects missing or undefined explicit fields (parent_id, folder_id, external_storage_id)', async () => {
      // Missing parent_id in folder
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [{ id: 1, encrypted_name: 'folder1' }],
        files: [],
        has_more: false,
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/missing folder parent_id/i);

      // Undefined parent_id in folder
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [{ id: 1, encrypted_name: 'folder1', parent_id: undefined }],
        files: [],
        has_more: false,
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/missing folder parent_id/i);

      // Missing folder_id in file
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 10,
            encrypted_name: 'file1',
            size_bytes: 100,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/missing file folder_id/i);

      // Missing external_storage_id in file
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 10,
            folder_id: null,
            encrypted_name: 'file1',
            size_bytes: 100,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
          },
        ],
        has_more: false,
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/missing file external_storage_id/i);
    });

    it('rejects type coercion on IDs, sizes, and restricts storage_provider', async () => {
      // String folder id is rejected without coercion
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [{ id: '10', parent_id: null, encrypted_name: 'folder1' }],
        files: [],
        has_more: false,
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/invalid folder id/i);

      // String file id is rejected
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [
          {
            id: '10',
            folder_id: null,
            encrypted_name: 'file1',
            size_bytes: 100,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/invalid file id/i);

      // String size_bytes is rejected
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 10,
            folder_id: null,
            encrypted_name: 'file1',
            size_bytes: '100',
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/invalid file size_bytes/i);

      // Negative size_bytes is rejected
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 10,
            folder_id: null,
            encrypted_name: 'file1',
            size_bytes: -5,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/invalid file size_bytes/i);

      // Non-integer size_bytes is rejected
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 10,
            folder_id: null,
            encrypted_name: 'file1',
            size_bytes: 12.5,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/invalid file size_bytes/i);

      // Invalid storage_provider (e.g. s3 or custom) is rejected
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 10,
            folder_id: null,
            encrypted_name: 'file1',
            size_bytes: 100,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 's3',
            external_storage_id: null,
          },
        ],
        has_more: false,
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/invalid file storage_provider/i);

      // Valid storage_provider 'google_drive' is accepted
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 10,
            folder_id: null,
            encrypted_name: 'file1',
            size_bytes: 100,
            encrypted_fdk: 'fdk',
            is_hidden: false,
            storage_provider: 'google_drive',
            external_storage_id: 1,
          },
        ],
        has_more: false,
      } as any);
      const gdRes = await driveApi.fetchTree();
      expect(gdRes.files[0]?.storage_provider).toBe('google_drive');
    });

    it('rejects duplicate IDs within folders or files, but preserves identical ID between folder and file', async () => {
      // Duplicate folder IDs
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [
          { id: 1, parent_id: null, encrypted_name: 'f1' },
          { id: 1, parent_id: null, encrypted_name: 'f2' },
        ],
        files: [],
        has_more: false,
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/duplicate folder id 1/i);

      // Duplicate file IDs
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 99,
            folder_id: null,
            encrypted_name: 'file1',
            size_bytes: 10,
            encrypted_fdk: 'fdk1',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
          {
            id: 99,
            folder_id: null,
            encrypted_name: 'file2',
            size_bytes: 20,
            encrypted_fdk: 'fdk2',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      } as any);
      await expect(driveApi.fetchTree()).rejects.toThrow(/duplicate file id 99/i);

      // Same ID between a folder and a file is allowed and preserved
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [{ id: 42, parent_id: null, encrypted_name: 'folder42' }],
        files: [
          {
            id: 42,
            folder_id: null,
            encrypted_name: 'file42',
            size_bytes: 100,
            encrypted_fdk: 'fdk42',
            is_hidden: false,
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
        has_more: false,
      } as any);
      const res = await driveApi.fetchTree();
      expect(res.folders[0]?.id).toBe(42);
      expect(res.files[0]?.id).toBe(42);
    });

    it('propagates ApiError on 401 unauthenticated or 500 error', async () => {
      vi.mocked(apiClientMock.get).mockRejectedValue(new ApiError(401, 'Unauthorized'));

      await expect(driveApi.fetchTree()).rejects.toThrow(ApiError);
    });
  });

  describe('createFolder', () => {
    it('sends POST /folders with valid body, withCredentials=true, and signal', async () => {
      vi.mocked(apiClientMock.post).mockResolvedValue({ id: 42, message: 'Pasta criada' });

      const controller = new AbortController();
      const res = await driveApi.createFolder({
        encryptedName: 'enc-pasta',
        nameHash: 'hash-pasta',
        parentId: 10,
        signal: controller.signal,
      });

      expect(apiClientMock.post).toHaveBeenCalledWith(
        '/folders',
        {
          encrypted_name: 'enc-pasta',
          name_hash: 'hash-pasta',
          parent_id: 10,
        },
        expect.objectContaining({
          withCredentials: true,
          signal: controller.signal,
        }),
      );
      expect(res).toEqual({ id: 42, message: 'Pasta criada' });
    });

    it('handles root folder creation with parentId=null', async () => {
      vi.mocked(apiClientMock.post).mockResolvedValue({ id: 99 });

      const res = await driveApi.createFolder({
        encryptedName: 'enc-raiz',
        nameHash: 'hash-raiz',
        parentId: null,
      });

      expect(apiClientMock.post).toHaveBeenCalledWith(
        '/folders',
        {
          encrypted_name: 'enc-raiz',
          name_hash: 'hash-raiz',
          parent_id: null,
        },
        expect.any(Object),
      );
      expect(res.id).toBe(99);
    });

    it('throws ApiError on 409 conflict', async () => {
      vi.mocked(apiClientMock.post).mockRejectedValue(new ApiError(409, 'Pasta ja existe'));

      await expect(
        driveApi.createFolder({
          encryptedName: 'enc-dup',
          nameHash: 'hash-dup',
          parentId: null,
        }),
      ).rejects.toThrow(ApiError);
    });

    it('throws error if response does not contain a numeric id', async () => {
      vi.mocked(apiClientMock.post).mockResolvedValue({ message: 'Missing id' });

      await expect(
        driveApi.createFolder({
          encryptedName: 'enc-test',
          nameHash: 'hash-test',
          parentId: null,
        }),
      ).rejects.toThrow(/invalid.*response|id/i);
    });
  });

  describe('R3b file mutations', () => {
    it('updates a file name with PUT /files/:id', async () => {
      vi.mocked(apiClientMock.put).mockResolvedValue(undefined);

      await driveApi.updateFile(9, {
        encryptedName: 'enc-new',
        nameHash: 'hash-new',
      });

      expect(apiClientMock.put).toHaveBeenCalledWith(
        '/files/9',
        { encrypted_name: 'enc-new', name_hash: 'hash-new' },
        expect.objectContaining({ withCredentials: true }),
      );
    });

    it('updates a folder parent with PUT /folders/:id', async () => {
      vi.mocked(apiClientMock.put).mockResolvedValue(undefined);

      await driveApi.updateFolder(7, { parentId: null });

      expect(apiClientMock.put).toHaveBeenCalledWith(
        '/folders/7',
        { parent_id: null },
        expect.objectContaining({ withCredentials: true }),
      );
    });

    it('trashes, restores and hard-deletes files and folders', async () => {
      vi.mocked(apiClientMock.delete).mockResolvedValue(undefined);
      vi.mocked(apiClientMock.post).mockResolvedValue(undefined);

      await driveApi.trashFile(1);
      await driveApi.trashFolder(2);
      await driveApi.restoreFile(3);
      await driveApi.restoreFolder(4);
      await driveApi.hardDeleteFile(5);
      await driveApi.hardDeleteFolder(6);
      await driveApi.emptyTrash();

      expect(apiClientMock.delete).toHaveBeenCalledWith('/files/1', expect.any(Object));
      expect(apiClientMock.delete).toHaveBeenCalledWith(
        '/folders/2?protect_uploads=1',
        expect.any(Object),
      );
      expect(apiClientMock.post).toHaveBeenCalledWith('/files/3/restore', {}, expect.any(Object));
      expect(apiClientMock.post).toHaveBeenCalledWith('/folders/4/restore', {}, expect.any(Object));
      expect(apiClientMock.delete).toHaveBeenCalledWith('/trash/files/5', expect.any(Object));
      expect(apiClientMock.delete).toHaveBeenCalledWith('/trash/folders/6', expect.any(Object));
      expect(apiClientMock.delete).toHaveBeenCalledWith('/trash/empty', expect.any(Object));
    });

    it('sends batch DELETE bodies for trash and permanent delete', async () => {
      vi.mocked(apiClientMock.request).mockResolvedValue(undefined);

      await driveApi.batchTrashFiles([1, 2]);
      await driveApi.batchTrashFolders([3]);
      await driveApi.batchPermanentDeleteFiles([4, 5]);
      await driveApi.batchPermanentDeleteFolders([6]);

      expect(apiClientMock.request).toHaveBeenCalledWith(
        '/files/batch-delete',
        expect.objectContaining({ method: 'DELETE', body: { file_ids: [1, 2] } }),
      );
      expect(apiClientMock.request).toHaveBeenCalledWith(
        '/folders/batch-delete?protect_uploads=1',
        expect.objectContaining({ method: 'DELETE', body: { folder_ids: [3] } }),
      );
      expect(apiClientMock.request).toHaveBeenCalledWith(
        '/trash/files/batch-delete',
        expect.objectContaining({ method: 'DELETE', body: { file_ids: [4, 5] } }),
      );
      expect(apiClientMock.request).toHaveBeenCalledWith(
        '/trash/folders/batch-delete',
        expect.objectContaining({ method: 'DELETE', body: { folder_ids: [6] } }),
      );
    });

    it('loads and validates trash entries', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [{ id: 10, parent_id: null, encrypted_name: 'enc-folder', is_trash_root: true }],
        files: [
          {
            id: 20,
            folder_id: null,
            encrypted_name: 'enc-file',
            size_bytes: 12,
            encrypted_fdk: 'fdk',
            storage_provider: 'local',
            external_storage_id: null,
            mime_type: 'text/plain',
            is_trash_root: false,
          },
        ],
      });

      const res = await driveApi.fetchTrash();

      expect(apiClientMock.get).toHaveBeenCalledWith('/trash', expect.any(Object));
      expect(res.folders[0]?.is_trash_root).toBe(true);
      expect(res.files[0]?.is_trash_root).toBe(false);
      expect(res.files[0]?.id).toBe(20);
      expect(res.files[0]?.mime_type).toBe('text/plain');
    });

    it('rejects malformed trash responses', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({ folders: [], files: [{ id: 'bad' }] });
      await expect(driveApi.fetchTrash()).rejects.toThrow(/INVALID_TRASH_RESPONSE/i);
    });
  });

  describe('fetchStorageTargets', () => {
    it('loads storage targets with credentials and normalizes account pictures', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({
        targets: [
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
          {
            key: 'google:8',
            provider: 'google_drive',
            label: 'invalida@teste.com',
            external_storage_id: 8,
            account_picture: 'http://example.com/avatar.png',
            used_bytes: 0,
            max_bytes: 0,
            available_bytes: 0,
            nanika_used_bytes: 0,
            status: 'ready',
          },
        ],
      });

      const res = await driveApi.fetchStorageTargets();

      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/api/storage/targets',
        expect.objectContaining({ withCredentials: true }),
      );
      expect(res).toHaveLength(3);
      expect(res[0]).toMatchObject({ key: 'local', used_bytes: 1024, max_bytes: 2048 });
      expect(res[1]).toMatchObject({
        key: 'google:7',
        external_storage_id: 7,
        account_picture: 'https://example.com/avatar.png',
        used_bytes: null,
      });
      expect(res[2]?.account_picture).toBeUndefined();
    });

    it('rejects malformed storage target responses', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({ targets: [{ key: 'local' }] });
      await expect(driveApi.fetchStorageTargets()).rejects.toThrow(
        /INVALID_STORAGE_TARGETS_RESPONSE/i,
      );

      vi.mocked(apiClientMock.get).mockResolvedValue({ targets: [] });
      await expect(driveApi.fetchStorageTargets()).resolves.toEqual([]);

      vi.mocked(apiClientMock.get).mockResolvedValue({});
      await expect(driveApi.fetchStorageTargets()).rejects.toThrow(
        /INVALID_STORAGE_TARGETS_RESPONSE/i,
      );
    });
  });

  describe('fetchPinnedFolders', () => {
    it('loads pinned folders with credentials', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [
          { folder_id: 10, position: 1 },
          { folder_id: 20, position: 0 },
        ],
      });

      const res = await driveApi.fetchPinnedFolders();

      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/folders/pinned',
        expect.objectContaining({ withCredentials: true }),
      );
      expect(res).toEqual([
        { folder_id: 10, position: 1 },
        { folder_id: 20, position: 0 },
      ]);
    });

    it('rejects malformed pinned folder responses', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({ folders: [{ folder_id: 'bad' }] });
      await expect(driveApi.fetchPinnedFolders()).rejects.toThrow(
        /INVALID_PINNED_FOLDERS_RESPONSE/i,
      );

      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [{ folder_id: 10, position: -1 }],
      });
      await expect(driveApi.fetchPinnedFolders()).rejects.toThrow(
        /INVALID_PINNED_FOLDERS_RESPONSE/i,
      );

      vi.mocked(apiClientMock.get).mockResolvedValue({});
      await expect(driveApi.fetchPinnedFolders()).rejects.toThrow(
        /INVALID_PINNED_FOLDERS_RESPONSE/i,
      );
    });
  });

  describe('pinFolder', () => {
    it('pins and unpins folders with credentials', async () => {
      vi.mocked(apiClientMock.put).mockResolvedValue(undefined);
      vi.mocked(apiClientMock.delete).mockResolvedValue(undefined);

      await driveApi.pinFolder(10);
      await driveApi.unpinFolder(10);

      expect(apiClientMock.put).toHaveBeenCalledWith(
        '/folders/10/pin',
        null,
        expect.objectContaining({ withCredentials: true }),
      );
      expect(apiClientMock.delete).toHaveBeenCalledWith(
        '/folders/10/pin',
        expect.objectContaining({ withCredentials: true }),
      );
    });
  });

  describe('fetchQuota', () => {
    it('loads quota with credentials and signal', async () => {
      const controller = new AbortController();
      vi.mocked(apiClientMock.get).mockResolvedValue({
        used_bytes: 512,
        max_bytes: 1024,
        gdrive_used_bytes: 256,
        gdrive_max_bytes: 2048,
      });

      const res = await driveApi.fetchQuota(controller.signal);

      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/users/me/quota',
        expect.objectContaining({ withCredentials: true, signal: controller.signal }),
      );
      expect(res).toEqual({
        used_bytes: 512,
        max_bytes: 1024,
        gdrive_used_bytes: 256,
        gdrive_max_bytes: 2048,
      });
    });

    it('keeps optional gdrive fields undefined when absent', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({ used_bytes: 0, max_bytes: 0 });

      const res = await driveApi.fetchQuota();

      expect(res.gdrive_used_bytes).toBeUndefined();
      expect(res.gdrive_max_bytes).toBeUndefined();
    });

    it('rejects invalid quota payloads', async () => {
      const invalidPayloads: unknown[] = [
        null,
        { used_bytes: -1, max_bytes: 10 },
        { used_bytes: 1.5, max_bytes: 10 },
        { used_bytes: 1 },
        { used_bytes: 1, max_bytes: 10, gdrive_used_bytes: -1 },
        { used_bytes: 1, max_bytes: 10, gdrive_max_bytes: 'big' },
      ];

      for (const payload of invalidPayloads) {
        vi.mocked(apiClientMock.get).mockResolvedValue(payload as never);
        await expect(driveApi.fetchQuota()).rejects.toThrow(/INVALID_QUOTA_RESPONSE/i);
      }
    });

    it('propagates ApiError from the quota endpoint', async () => {
      vi.mocked(apiClientMock.get).mockRejectedValue(new ApiError(500, 'boom'));
      await expect(driveApi.fetchQuota()).rejects.toThrow(ApiError);
    });
  });

  describe('tree DTO edge cases', () => {
    const folder = (overrides: Record<string, unknown> = {}) => ({
      id: 1,
      parent_id: null,
      encrypted_name: 'enc-folder',
      ...overrides,
    });
    const file = (overrides: Record<string, unknown> = {}) => ({
      id: 2,
      folder_id: null,
      encrypted_name: 'enc-file',
      size_bytes: 10,
      encrypted_fdk: 'fdk',
      is_hidden: false,
      storage_provider: 'local',
      external_storage_id: null,
      ...overrides,
    });

    it('supports include_folders=true and defaults file_offset to 0', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({ folders: [], files: [], has_more: false });

      await driveApi.fetchTree({ fileLimit: 10, includeFolders: true });

      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/tree?file_limit=10&include_folders=true',
        expect.any(Object),
      );
    });

    it('does not add file_offset when fileLimit is absent', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({ folders: [], files: [], has_more: false });

      await driveApi.fetchTree({ includeFolders: false });

      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/tree?include_folders=false',
        expect.any(Object),
      );
    });

    it('rejects malformed folder records', async () => {
      const invalidFolders: unknown[] = [
        null,
        folder({ id: 0 }),
        folder({ encrypted_name: '' }),
        folder({ parent_id: 0 }),
      ];

      for (const invalid of invalidFolders) {
        vi.mocked(apiClientMock.get).mockResolvedValue({
          folders: [invalid],
          files: [],
          has_more: false,
        } as never);
        await expect(driveApi.fetchTree()).rejects.toThrow(/INVALID_TREE_RESPONSE/i);
      }
    });

    it('rejects malformed file records', async () => {
      const invalidFiles: unknown[] = [
        null,
        file({ folder_id: 0 }),
        file({ is_hidden: 'false' }),
        file({ encrypted_fdk: '' }),
        file({ external_storage_id: 0 }),
      ];

      for (const invalid of invalidFiles) {
        vi.mocked(apiClientMock.get).mockResolvedValue({
          folders: [],
          files: [invalid],
          has_more: false,
        } as never);
        await expect(driveApi.fetchTree()).rejects.toThrow(/INVALID_TREE_RESPONSE/i);
      }
    });
  });

  describe('update mutations', () => {
    it('sends only the provided file fields, including folder_id and signal', async () => {
      vi.mocked(apiClientMock.put).mockResolvedValue(undefined);
      const controller = new AbortController();

      await driveApi.updateFile(9, { folderId: 5 });
      await driveApi.updateFile(10, {});

      expect(apiClientMock.put).toHaveBeenNthCalledWith(
        1,
        '/files/9',
        { folder_id: 5 },
        expect.objectContaining({ withCredentials: true }),
      );
      expect(apiClientMock.put).toHaveBeenNthCalledWith(
        2,
        '/files/10',
        {},
        expect.objectContaining({ withCredentials: true }),
      );

      await driveApi.updateFile(11, {
        encryptedName: 'enc',
        folderId: null,
        signal: controller.signal,
      });
      expect(apiClientMock.put).toHaveBeenNthCalledWith(
        3,
        '/files/11',
        { encrypted_name: 'enc', folder_id: null },
        expect.objectContaining({ withCredentials: true, signal: controller.signal }),
      );
    });

    it('sends only the provided folder fields, including parent_id and signal', async () => {
      vi.mocked(apiClientMock.put).mockResolvedValue(undefined);
      const controller = new AbortController();

      await driveApi.updateFolder(7, {});
      await driveApi.updateFolder(8, { encryptedName: 'enc', nameHash: 'hash' });
      await driveApi.updateFolder(9, { parentId: null, signal: controller.signal });

      expect(apiClientMock.put).toHaveBeenNthCalledWith(
        1,
        '/folders/7',
        {},
        expect.objectContaining({ withCredentials: true }),
      );
      expect(apiClientMock.put).toHaveBeenNthCalledWith(
        2,
        '/folders/8',
        { encrypted_name: 'enc', name_hash: 'hash' },
        expect.objectContaining({ withCredentials: true }),
      );
      expect(apiClientMock.put).toHaveBeenNthCalledWith(
        3,
        '/folders/9',
        { parent_id: null },
        expect.objectContaining({ withCredentials: true, signal: controller.signal }),
      );
    });

    it('propagates ApiError from update endpoints', async () => {
      vi.mocked(apiClientMock.put).mockRejectedValue(new ApiError(403, 'forbidden'));
      await expect(driveApi.updateFile(9, { folderId: 5 })).rejects.toThrow(ApiError);
      await expect(driveApi.updateFolder(9, { parentId: 5 })).rejects.toThrow(ApiError);
    });
  });

  describe('trash and batch operations', () => {
    it('skips batch requests for empty id lists', async () => {
      await driveApi.batchTrashFiles([]);
      await driveApi.batchTrashFolders([]);
      await driveApi.batchPermanentDeleteFiles([]);
      await driveApi.batchPermanentDeleteFolders([]);

      expect(apiClientMock.request).not.toHaveBeenCalled();
    });

    it('passes credentials and signal to batch requests', async () => {
      vi.mocked(apiClientMock.request).mockResolvedValue(undefined);
      const controller = new AbortController();

      await driveApi.batchTrashFiles([1], controller.signal);
      await driveApi.batchTrashFolders([2], controller.signal);
      await driveApi.batchPermanentDeleteFiles([3], controller.signal);
      await driveApi.batchPermanentDeleteFolders([4], controller.signal);

      expect(apiClientMock.request).toHaveBeenCalledWith(
        '/files/batch-delete',
        expect.objectContaining({
          method: 'DELETE',
          body: { file_ids: [1] },
          withCredentials: true,
          signal: controller.signal,
        }),
      );
      expect(apiClientMock.request).toHaveBeenCalledWith(
        '/folders/batch-delete?protect_uploads=1',
        expect.objectContaining({ body: { folder_ids: [2] }, signal: controller.signal }),
      );
      expect(apiClientMock.request).toHaveBeenCalledWith(
        '/trash/files/batch-delete',
        expect.objectContaining({ body: { file_ids: [3] }, signal: controller.signal }),
      );
      expect(apiClientMock.request).toHaveBeenCalledWith(
        '/trash/folders/batch-delete',
        expect.objectContaining({ body: { folder_ids: [4] }, signal: controller.signal }),
      );
    });

    it('rejects malformed trash response containers', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue(null as never);
      await expect(driveApi.fetchTrash()).rejects.toThrow(/INVALID_TRASH_RESPONSE/i);

      vi.mocked(apiClientMock.get).mockResolvedValue({ folders: [], files: 'nope' } as never);
      await expect(driveApi.fetchTrash()).rejects.toThrow(/INVALID_TRASH_RESPONSE/i);

      vi.mocked(apiClientMock.get).mockResolvedValue(null as never);
      await expect(driveApi.fetchTrash(new AbortController().signal)).rejects.toThrow(
        /INVALID_TRASH_RESPONSE/i,
      );
    });

    it('rejects malformed trash file records', async () => {
      const baseTrashFile = {
        id: 20,
        folder_id: null,
        encrypted_name: 'enc-file',
        size_bytes: 12,
        encrypted_fdk: 'fdk',
        storage_provider: 'local',
        external_storage_id: null,
      };
      const invalidFiles: unknown[] = [
        null,
        { ...baseTrashFile, id: 0 },
        { ...baseTrashFile, encrypted_name: '' },
        { ...baseTrashFile, size_bytes: -1 },
        { ...baseTrashFile, folder_id: 0 },
        { ...baseTrashFile, encrypted_fdk: '' },
        { ...baseTrashFile, storage_provider: 's3' },
        { ...baseTrashFile, external_storage_id: 0 },
      ];

      for (const invalid of invalidFiles) {
        vi.mocked(apiClientMock.get).mockResolvedValue({ folders: [], files: [invalid] } as never);
        await expect(driveApi.fetchTrash()).rejects.toThrow(/INVALID_TRASH_RESPONSE/i);
      }
    });

    it('treats undefined folder_id and external_storage_id as missing in trash files', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 20,
            encrypted_name: 'enc-file',
            size_bytes: 12,
            encrypted_fdk: 'fdk',
            storage_provider: 'local',
            external_storage_id: null,
          },
        ],
      } as never);
      await expect(driveApi.fetchTrash()).rejects.toThrow(/Missing file folder_id/i);

      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [
          {
            id: 20,
            folder_id: null,
            encrypted_name: 'enc-file',
            size_bytes: 12,
            encrypted_fdk: 'fdk',
            storage_provider: 'local',
          },
        ],
      } as never);
      await expect(driveApi.fetchTrash()).rejects.toThrow(/Missing file external_storage_id/i);
    });

    it('propagates ApiError from trash mutations', async () => {
      vi.mocked(apiClientMock.delete).mockRejectedValue(new ApiError(404, 'missing'));
      await expect(driveApi.trashFile(1)).rejects.toThrow(ApiError);

      vi.mocked(apiClientMock.post).mockRejectedValue(new ApiError(404, 'missing'));
      await expect(driveApi.restoreFile(1)).rejects.toThrow(ApiError);

      vi.mocked(apiClientMock.request).mockRejectedValue(new ApiError(500, 'boom'));
      await expect(driveApi.batchTrashFiles([1])).rejects.toThrow(ApiError);
      await expect(driveApi.batchPermanentDeleteFolders([1])).rejects.toThrow(ApiError);
    });
  });

  describe('trash retention and Google account endpoints', () => {
    it('loads and updates trash retention', async () => {
      const controller = new AbortController();
      vi.mocked(apiClientMock.get).mockResolvedValue({ days: 7 });
      vi.mocked(apiClientMock.put).mockResolvedValue({ days: 14 });

      await expect(driveApi.getTrashRetention(controller.signal)).resolves.toEqual({ days: 7 });
      await expect(driveApi.setTrashRetention(14)).resolves.toEqual({ days: 14 });

      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/users/me/trash-retention',
        expect.objectContaining({
          withCredentials: true,
          bypassLogout: true,
          signal: controller.signal,
        }),
      );
      expect(apiClientMock.put).toHaveBeenCalledWith(
        '/users/me/trash-retention',
        { days: 14 },
        expect.objectContaining({ withCredentials: true }),
      );
    });

    it('loads linked Google accounts and normalizes pictures', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({
        accounts: [
          {
            id: 1,
            account_email: 'a@test.com',
            account_picture: ' https://example.com/a.png ',
            root_folder_id: 'root',
            status: 'unlinking',
          },
          { id: 2, account_email: 'b@test.com', account_picture: 'http://insecure' },
          { id: 3, account_email: 'c@test.com', account_picture: 42 },
          {
            id: 4,
            account_email: 'd@test.com',
            account_picture: `https://example.com/${'a'.repeat(2100)}`,
          },
        ],
      });
      const controller = new AbortController();

      const res = await driveApi.getLinkedGoogleAccounts(controller.signal);

      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/api/storage/google/accounts',
        expect.objectContaining({
          withCredentials: true,
          bypassLogout: true,
          signal: controller.signal,
        }),
      );
      expect(res[0]).toMatchObject({
        account_picture: 'https://example.com/a.png',
        status: 'unlinking',
      });
      expect(res[1]?.account_picture).toBeUndefined();
      expect(res[2]?.account_picture).toBeUndefined();
      expect(res[3]?.account_picture).toBeUndefined();
    });

    it('defaults linked accounts to an empty list when accounts are absent', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({});
      await expect(driveApi.getLinkedGoogleAccounts()).resolves.toEqual([]);
    });

    it('generates state, links and unlinks Google Drive accounts', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({ state: 'oauth-state' });
      vi.mocked(apiClientMock.post).mockResolvedValue(undefined);
      vi.mocked(apiClientMock.delete).mockResolvedValue(undefined);

      await expect(driveApi.generateGoogleState()).resolves.toEqual({ state: 'oauth-state' });
      await driveApi.linkGoogleDrive('auth-code', 'oauth-state');
      await driveApi.unlinkGoogleAccount(5);
      await driveApi.unlinkGoogleAccount(5, true);

      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/api/storage/google/generate-state',
        expect.objectContaining({ withCredentials: true, bypassLogout: true }),
      );
      expect(apiClientMock.post).toHaveBeenCalledWith(
        '/api/storage/google/link',
        { auth_code: 'auth-code', state: 'oauth-state' },
        expect.objectContaining({ withCredentials: true, bypassLogout: true }),
      );
      expect(apiClientMock.delete).toHaveBeenNthCalledWith(
        1,
        '/api/storage/google/accounts/5',
        expect.objectContaining({ withCredentials: true, bypassLogout: true }),
      );
      expect(apiClientMock.delete).toHaveBeenNthCalledWith(
        2,
        '/api/storage/google/accounts/5?force=true',
        expect.objectContaining({ withCredentials: true, bypassLogout: true }),
      );
    });

    it('handles external download and upload session endpoints', async () => {
      const credentials = {
        storage_provider: 'google_drive',
        external_file_id: 'ext-1',
        access_token: 'access',
      };
      vi.mocked(apiClientMock.get).mockResolvedValue(credentials);
      vi.mocked(apiClientMock.post)
        .mockResolvedValueOnce({
          status: 'pending',
          session_uri: 'https://upload',
          access_token: 't',
        })
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined);

      await expect(driveApi.getExternalDownloadCredentials(7)).resolves.toEqual(credentials);
      await driveApi.getExternalDownloadCredentials(7, undefined, true);
      expect(apiClientMock.get).toHaveBeenLastCalledWith(
        '/files/7/download?refresh=true',
        expect.objectContaining({ withCredentials: true }),
      );
      await expect(driveApi.createExternalUploadSession(7)).resolves.toEqual({
        status: 'pending',
        session_uri: 'https://upload',
        access_token: 't',
      });
      await driveApi.finalizeExternalUpload(7, 'ext-file-9');
      await driveApi.cancelExternalUpload(7);

      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/files/7/download',
        expect.objectContaining({ withCredentials: true, bypassLogout: true }),
      );
      expect(apiClientMock.post).toHaveBeenNthCalledWith(
        1,
        '/files/7/external-upload-session',
        {},
        expect.objectContaining({ withCredentials: true, bypassLogout: true }),
      );
      expect(apiClientMock.post).toHaveBeenNthCalledWith(
        2,
        '/files/7/finalize-external',
        { external_file_id: 'ext-file-9' },
        expect.objectContaining({ withCredentials: true, bypassLogout: true }),
      );
      expect(apiClientMock.post).toHaveBeenNthCalledWith(
        3,
        '/files/7/external-upload-cancel',
        {},
        expect.objectContaining({ withCredentials: true, bypassLogout: true }),
      );
    });
  });

  describe('storage target validation branches', () => {
    const validTarget = {
      key: 'local',
      provider: 'local',
      label: 'Local',
      external_storage_id: null,
      used_bytes: null,
      max_bytes: null,
      available_bytes: null,
      nanika_used_bytes: 0,
      status: 'ready',
    };

    it('rejects invalid target fields', async () => {
      const invalidTargets: unknown[] = [
        null,
        { ...validTarget, key: '' },
        { ...validTarget, provider: 's3' },
        { ...validTarget, label: 42 },
        { ...validTarget, external_storage_id: 0 },
        { ...validTarget, used_bytes: -1 },
        { ...validTarget, max_bytes: 'x' },
        { ...validTarget, available_bytes: -5 },
        { ...validTarget, nanika_used_bytes: -1 },
        { ...validTarget, status: 'broken' },
      ];

      for (const invalid of invalidTargets) {
        vi.mocked(apiClientMock.get).mockResolvedValue({ targets: [invalid] } as never);
        await expect(driveApi.fetchStorageTargets()).rejects.toThrow(
          /INVALID_STORAGE_TARGETS_RESPONSE/i,
        );
      }
    });

    it('accepts every valid target status', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({
        targets: [
          { ...validTarget, status: 'ready' },
          { ...validTarget, key: 'g1', status: 'unavailable' },
          { ...validTarget, key: 'g2', status: 'unlinking' },
        ],
      });

      const res = await driveApi.fetchStorageTargets();

      expect(res.map((target) => target.status)).toEqual(['ready', 'unavailable', 'unlinking']);
    });
  });

  describe('pinned folder validation branches', () => {
    it('rejects non-object records and missing positions', async () => {
      const invalidLists: unknown[][] = [[null], [{ folder_id: 10 }]];

      for (const folders of invalidLists) {
        vi.mocked(apiClientMock.get).mockResolvedValue({ folders } as never);
        await expect(driveApi.fetchPinnedFolders()).rejects.toThrow(
          /INVALID_PINNED_FOLDERS_RESPONSE/i,
        );
      }
    });

    it('passes the abort signal through', async () => {
      const controller = new AbortController();
      vi.mocked(apiClientMock.get).mockResolvedValue({ folders: [] });

      await driveApi.fetchPinnedFolders(controller.signal);

      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/folders/pinned',
        expect.objectContaining({ withCredentials: true, signal: controller.signal }),
      );
    });
  });

  describe('createFolder response validation', () => {
    it('rejects non-positive or non-integer ids', async () => {
      const invalidIds: unknown[] = [0, -1, 1.5, '10'];

      for (const id of invalidIds) {
        vi.mocked(apiClientMock.post).mockResolvedValue({ id });
        await expect(
          driveApi.createFolder({ encryptedName: 'enc', nameHash: 'hash', parentId: null }),
        ).rejects.toThrow(/missing created folder id/i);
      }
    });

    it('ignores non-string messages and passes the abort signal', async () => {
      const controller = new AbortController();
      vi.mocked(apiClientMock.post).mockResolvedValue({ id: 5, message: 42 });

      const res = await driveApi.createFolder({
        encryptedName: 'enc',
        nameHash: 'hash',
        parentId: 2,
        signal: controller.signal,
      });

      expect(res).toEqual({ id: 5, message: undefined });
      expect(apiClientMock.post).toHaveBeenCalledWith(
        '/folders',
        { encrypted_name: 'enc', name_hash: 'hash', parent_id: 2 },
        expect.objectContaining({ withCredentials: true, signal: controller.signal }),
      );
    });
  });

  describe('storage tree and storage moves', () => {
    const moveJob = { id: 1, file_id: 2, status: 'running' } as never;

    it('builds storage tree params for local storage without optional ids', async () => {
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [],
        has_more: false,
      });

      await driveApi.fetchStorageTree('local', null, null, 50, 0);

      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/api/storage/tree?provider=local&file_limit=50&file_offset=0',
        expect.objectContaining({ withCredentials: true, bypassLogout: true }),
      );
    });

    it('builds storage tree params with external storage and folder ids', async () => {
      const controller = new AbortController();
      vi.mocked(apiClientMock.get).mockResolvedValue({
        folders: [],
        files: [],
        has_more: false,
      });

      await driveApi.fetchStorageTree('google_drive', 7, 12, 100, 200, controller.signal);

      expect(apiClientMock.get).toHaveBeenCalledWith(
        '/api/storage/tree?provider=google_drive&file_limit=100&file_offset=200&external_storage_id=7&folder_id=12',
        expect.objectContaining({
          withCredentials: true,
          bypassLogout: true,
          signal: controller.signal,
        }),
      );
    });

    it('starts a storage move with optional target external storage id', async () => {
      vi.mocked(apiClientMock.post).mockResolvedValue(moveJob);

      await driveApi.startStorageMove(2, { provider: 'local', externalStorageId: null });
      await driveApi.startStorageMove(2, { provider: 'google_drive', externalStorageId: 7 });

      expect(apiClientMock.post).toHaveBeenNthCalledWith(
        1,
        '/files/2/storage-moves',
        { target_provider: 'local' },
        expect.objectContaining({ withCredentials: true }),
      );
      expect(apiClientMock.post).toHaveBeenNthCalledWith(
        2,
        '/files/2/storage-moves',
        { target_provider: 'google_drive', target_external_storage_id: 7 },
        expect.objectContaining({ withCredentials: true }),
      );
    });

    it('fetches active and single storage moves', async () => {
      vi.mocked(apiClientMock.get)
        .mockResolvedValueOnce({ moves: [moveJob] })
        .mockResolvedValueOnce(moveJob);
      const controller = new AbortController();

      await expect(driveApi.getActiveStorageMoves(controller.signal)).resolves.toEqual({
        moves: [moveJob],
      });
      await expect(driveApi.getStorageMove(3, controller.signal)).resolves.toEqual(moveJob);

      expect(apiClientMock.get).toHaveBeenNthCalledWith(
        1,
        '/storage-moves/active',
        expect.objectContaining({
          withCredentials: true,
          bypassLogout: true,
          signal: controller.signal,
        }),
      );
      expect(apiClientMock.get).toHaveBeenNthCalledWith(
        2,
        '/storage-moves/3',
        expect.objectContaining({ withCredentials: true, signal: controller.signal }),
      );
    });

    it('pauses, resumes, cancels, clears and completes moves', async () => {
      vi.mocked(apiClientMock.post).mockResolvedValue(moveJob);
      vi.mocked(apiClientMock.delete).mockResolvedValue(undefined);
      vi.mocked(apiClientMock.request).mockResolvedValue(moveJob);

      await driveApi.pauseStorageMove(1);
      await driveApi.resumeStorageMove(1);
      await driveApi.cancelStorageMove(1);
      await driveApi.cancelStorageMove(1, [{ item_id: 2, target_external_file_id: 'ext' }]);
      await driveApi.clearStorageMove(1);
      await driveApi.completeStorageMove(1);

      expect(apiClientMock.post).toHaveBeenCalledWith(
        '/storage-moves/1/pause',
        {},
        expect.objectContaining({ withCredentials: true }),
      );
      expect(apiClientMock.post).toHaveBeenCalledWith(
        '/storage-moves/1/resume',
        {},
        expect.objectContaining({ withCredentials: true }),
      );
      expect(apiClientMock.request).toHaveBeenNthCalledWith(
        1,
        '/storage-moves/1',
        expect.objectContaining({ method: 'DELETE', withCredentials: true }),
      );
      expect(vi.mocked(apiClientMock.request).mock.calls[0]?.[1]?.body).toBeUndefined();
      expect(apiClientMock.request).toHaveBeenNthCalledWith(
        2,
        '/storage-moves/1',
        expect.objectContaining({
          method: 'DELETE',
          body: { items: [{ item_id: 2, target_external_file_id: 'ext' }] },
        }),
      );
      expect(apiClientMock.delete).toHaveBeenCalledWith(
        '/storage-moves/1/clear',
        expect.objectContaining({ withCredentials: true }),
      );
      expect(apiClientMock.post).toHaveBeenCalledWith(
        '/storage-moves/1/complete',
        {},
        expect.objectContaining({ withCredentials: true }),
      );
    });

    it('reports failures with and without item details', async () => {
      vi.mocked(apiClientMock.post).mockResolvedValue(moveJob);

      await driveApi.reportStorageMoveFailure(1, 'NETWORK', 'download', true);
      await driveApi.reportStorageMoveFailure(1, 'NETWORK', 'upload', false, [
        { item_id: 2, target_external_file_id: 'ext' },
      ]);

      expect(apiClientMock.post).toHaveBeenNthCalledWith(
        1,
        '/storage-moves/1/failure',
        { error_code: 'NETWORK', stage: 'download', retryable: true },
        expect.objectContaining({ withCredentials: true }),
      );
      expect(apiClientMock.post).toHaveBeenNthCalledWith(
        2,
        '/storage-moves/1/failure',
        {
          error_code: 'NETWORK',
          stage: 'upload',
          retryable: false,
          items: [{ item_id: 2, target_external_file_id: 'ext' }],
        },
        expect.objectContaining({ withCredentials: true }),
      );
    });

    it('reports progress and reads move sources/chunks', async () => {
      vi.mocked(apiClientMock.post).mockResolvedValue(moveJob);
      vi.mocked(apiClientMock.get)
        .mockResolvedValueOnce({
          provider: 'google_drive',
          external_file_id: 'ext',
          external_storage_id: 7,
          access_token: 'token',
          size_bytes: 100,
        })
        .mockResolvedValueOnce({ uploaded_chunks: [0, 1] });

      await driveApi.reportStorageMoveProgress(1, 2, 512);
      await expect(driveApi.getStorageMoveSource(1, 2)).resolves.toMatchObject({
        provider: 'google_drive',
        external_file_id: 'ext',
      });
      await expect(driveApi.getStorageMoveUploadedChunks(1, 2)).resolves.toEqual({
        uploaded_chunks: [0, 1],
      });

      expect(apiClientMock.post).toHaveBeenCalledWith(
        '/storage-moves/1/progress',
        { item_id: 2, transferred_bytes: 512 },
        expect.objectContaining({ withCredentials: true }),
      );
      expect(apiClientMock.get).toHaveBeenNthCalledWith(
        1,
        '/storage-moves/1/items/2/source',
        expect.objectContaining({ withCredentials: true }),
      );
      expect(apiClientMock.get).toHaveBeenNthCalledWith(
        2,
        '/storage-moves/1/items/2/uploaded-chunks',
        expect.objectContaining({ withCredentials: true }),
      );
    });

    it('marks target uploads, reconciles and creates Google sessions', async () => {
      vi.mocked(apiClientMock.post)
        .mockResolvedValueOnce(moveJob)
        .mockResolvedValueOnce(moveJob)
        .mockResolvedValueOnce({ session_uri: 'https://session', access_token: 'token' });

      await driveApi.markStorageMoveTargetUploaded(1, 2);
      await driveApi.markStorageMoveTargetUploaded(1, 2, 'ext-target');
      await driveApi.reconcileStorageMove(1);
      await driveApi.createStorageMoveGoogleSession(1, 2);

      expect(apiClientMock.post).toHaveBeenNthCalledWith(
        1,
        '/storage-moves/1/items/2/target-uploaded',
        {},
        expect.objectContaining({ withCredentials: true }),
      );
      expect(apiClientMock.post).toHaveBeenNthCalledWith(
        2,
        '/storage-moves/1/items/2/target-uploaded',
        { target_external_file_id: 'ext-target' },
        expect.objectContaining({ withCredentials: true }),
      );
      expect(apiClientMock.post).toHaveBeenNthCalledWith(
        3,
        '/storage-moves/1/reconcile',
        {},
        expect.objectContaining({ withCredentials: true }),
      );
      expect(apiClientMock.post).toHaveBeenNthCalledWith(
        4,
        '/storage-moves/1/items/2/google-session',
        {},
        expect.objectContaining({ withCredentials: true }),
      );
    });

    it('clears a stale move idempotently while keeping other cleanup errors', async () => {
      vi.mocked(apiClientMock.delete).mockRejectedValueOnce(
        new ApiError(404, { error_code: 'STORAGE_MOVE_NOT_FOUND' }),
      );
      await expect(driveApi.clearStorageMove(1)).resolves.toBeUndefined();
      const pending = new ApiError(409, { error_code: 'STORAGE_MOVE_CLEANUP_PENDING' });
      vi.mocked(apiClientMock.delete).mockRejectedValueOnce(pending);
      await expect(driveApi.clearStorageMove(1)).rejects.toBe(pending);
    });

    it('propagates ApiError from storage move endpoints', async () => {
      vi.mocked(apiClientMock.get).mockRejectedValue(new ApiError(503, 'offline'));
      await expect(driveApi.getActiveStorageMoves()).rejects.toThrow(ApiError);

      vi.mocked(apiClientMock.post).mockRejectedValue(new ApiError(409, 'conflict'));
      await expect(driveApi.pauseStorageMove(1)).rejects.toThrow(ApiError);
    });
  });

  describe('binary storage move transfers', () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
      vi.unstubAllGlobals();
      globalThis.fetch = originalFetch;
    });

    it('downloads a source range with auth header and credentials', async () => {
      const driveApiWithToken = createDriveApi({
        apiClient: apiClientMock,
        authSession: { getToken: () => 'jwt-token' } as never,
      });
      const blob = new Blob(['range']);
      const fetchMock = vi
        .fn()
        .mockResolvedValue({ ok: true, blob: vi.fn().mockResolvedValue(blob) });
      vi.stubGlobal('fetch', fetchMock);
      const controller = new AbortController();

      const res = await driveApiWithToken.downloadStorageMoveSourceRange(
        1,
        2,
        10,
        19,
        controller.signal,
      );

      expect(res).toBe(blob);
      expect(fetchMock).toHaveBeenCalledWith(`${appConfig.apiUrl}/storage-moves/1/items/2/source`, {
        headers: { Range: 'bytes=10-19', Authorization: 'Bearer jwt-token' },
        credentials: 'include',
        redirect: 'error',
        signal: controller.signal,
      });
    });

    it('omits the auth header when no token is available', async () => {
      const driveApiNoToken = createDriveApi({
        apiClient: apiClientMock,
        authSession: { getToken: () => null } as never,
      });
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, blob: vi.fn() });
      vi.stubGlobal('fetch', fetchMock);

      await driveApiNoToken.downloadStorageMoveSourceRange(1, 2, 0, 5);

      expect(fetchMock).toHaveBeenCalledWith(`${appConfig.apiUrl}/storage-moves/1/items/2/source`, {
        headers: { Range: 'bytes=0-5' },
        credentials: 'include',
        redirect: 'error',
        signal: undefined,
      });
    });

    it('throws on non-ok download responses', async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 416 });
      vi.stubGlobal('fetch', fetchMock);

      await expect(driveApi.downloadStorageMoveSourceRange(1, 2, 0, 9)).rejects.toThrow('HTTP 416');
    });

    it('uploads a chunk to the upload API and parses the JSON response', async () => {
      const driveApiWithToken = createDriveApi({
        apiClient: apiClientMock,
        authSession: { getToken: () => 'jwt-token' } as never,
      });
      const chunk = new Blob(['chunk']);
      const fetchMock = vi
        .fn()
        .mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({ transferred_bytes: 5 }) });
      vi.stubGlobal('fetch', fetchMock);

      const res = await driveApiWithToken.uploadStorageMoveChunk(1, 2, 3, chunk);

      expect(res).toEqual({ transferred_bytes: 5 });
      expect(fetchMock).toHaveBeenCalledWith(`${uploadApiUrl}/storage-moves/1/items/2/chunks/3`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer jwt-token' },
        body: chunk,
        credentials: 'include',
        redirect: 'error',
        signal: undefined,
      });
    });

    it('uploads without an auth header when no token is available', async () => {
      const driveApiNoToken = createDriveApi({
        apiClient: apiClientMock,
        authSession: { getToken: () => null } as never,
      });
      const chunk = new Blob(['chunk']);
      const fetchMock = vi
        .fn()
        .mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({}) });
      vi.stubGlobal('fetch', fetchMock);

      await driveApiNoToken.uploadStorageMoveChunk(1, 2, 0, chunk);

      expect(fetchMock).toHaveBeenCalledWith(`${uploadApiUrl}/storage-moves/1/items/2/chunks/0`, {
        method: 'PUT',
        headers: {},
        body: chunk,
        credentials: 'include',
        redirect: 'error',
        signal: undefined,
      });
    });

    it('throws on non-ok chunk upload responses', async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 500 });
      vi.stubGlobal('fetch', fetchMock);

      await expect(driveApi.uploadStorageMoveChunk(1, 2, 0, new Blob(['x']))).rejects.toThrow(
        'HTTP 500',
      );
    });
  });
});
