import { describe, it, expect, vi, beforeEach } from 'vitest';
import { appConfig } from '@/shared/config/app-config';
import {
  cancelUpload,
  completeUpload,
  contentUrl,
  createFolder,
  deleteItem,
  downloadRange,
  downloadUrl,
  getConfig,
  getItem,
  getTree,
  initUpload,
  thumbnailUrl,
  updateItem,
  updateRetention,
  uploadChunk,
  uploadThumbnail,
} from './pubshare-api';

const { clientMock } = vi.hoisted(() => ({
  clientMock: {
    request: vi.fn(),
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock('@/entities/session/api/auth-session', () => ({
  authSession: { getApiClient: () => clientMock },
}));

const legacyOptions = { withCredentials: true, bypassLogout: true };
const uploadApiUrl = 'https://uploads.example.test/backend';

function jsonResponse(status: number, body: unknown = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    blob: async () => new Blob(['chunk']),
  } as unknown as Response;
}

describe('pubshare-api', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    appConfig.uploadApiUrl = uploadApiUrl;
    clientMock.request.mockReset().mockResolvedValue({});
    clientMock.get.mockReset().mockResolvedValue({});
    clientMock.post.mockReset().mockResolvedValue({});
    clientMock.put.mockReset().mockResolvedValue({});
    clientMock.delete.mockReset().mockResolvedValue({});
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  describe('session-backed endpoints', () => {
    it('loads the public config with credentials and no logout side effects', async () => {
      const config = {
        enabled: true,
        capacity_bytes: 10,
        used_bytes: 2,
        available_bytes: 8,
        max_file_bytes: 4,
        chunk_size: 2,
        retention_days: 0,
        is_admin: false,
      };
      clientMock.get.mockResolvedValueOnce(config);

      await expect(getConfig()).resolves.toBe(config);
      expect(clientMock.get).toHaveBeenCalledWith('/pubshare/config', legacyOptions);
    });

    it('loads the public tree', async () => {
      const tree = { items: [], has_more: false };
      clientMock.get.mockResolvedValueOnce(tree);

      await expect(getTree()).resolves.toEqual({ items: [] });
      expect(clientMock.get).toHaveBeenCalledWith('/pubshare/tree', legacyOptions);
    });

    it('follows the exclusive cursor across gaps', async () => {
      clientMock.get
        .mockResolvedValueOnce({ items: [{ id: 6 }], has_more: true })
        .mockResolvedValueOnce({ items: [{ id: 99 }], has_more: false });
      await expect(getTree()).resolves.toEqual({ items: [{ id: 6 }, { id: 99 }] });
      expect(clientMock.get).toHaveBeenLastCalledWith(
        '/pubshare/tree?after_id=6&limit=500',
        legacyOptions,
      );
    });
    it('streams intermediate pages once and returns the last page', async () => {
      const controller = new AbortController();
      const onIntermediatePage = vi.fn();
      clientMock.get
        .mockResolvedValueOnce({ items: [{ id: 4 }], has_more: true })
        .mockResolvedValueOnce({ items: [{ id: 12 }], has_more: false });
      await expect(getTree({ signal: controller.signal, onIntermediatePage })).resolves.toEqual({
        items: [{ id: 12 }],
      });
      expect(onIntermediatePage).toHaveBeenCalledExactlyOnceWith([{ id: 4 }]);
      expect(clientMock.get).toHaveBeenLastCalledWith('/pubshare/tree?after_id=4&limit=500', {
        ...legacyOptions,
        signal: controller.signal,
      });
    });

    it('pages the visible folder by escaped name before the rest, even when ids decrease', async () => {
      const parent = { id: 50, parent_id: null, is_folder: true, name: 'last' };
      const a = { id: 45, name: 'A + #&%', parent_id: 50 },
        b = { id: 3, name: 'B', parent_id: 50 };
      clientMock.get
        .mockResolvedValueOnce({
          items: [a],
          breadcrumbs: [parent],
          has_more: true,
          has_other_folders: false,
        })
        .mockResolvedValueOnce({
          items: [b],
          breadcrumbs: [],
          has_more: false,
          has_other_folders: true,
        })
        .mockResolvedValueOnce({ items: [parent], has_more: false });
      const onIntermediatePage = vi.fn();
      const signal = new AbortController().signal;
      await expect(getTree({ signal, folderId: 50, onIntermediatePage })).resolves.toEqual({
        items: [parent],
      });
      expect(onIntermediatePage.mock.calls).toEqual([
        [[parent, a], false],
        [[b], true],
      ]);
      expect(clientMock.get.mock.calls.map(([path]) => path)).toEqual([
        '/pubshare/items?parent_id=50&order=name&limit=500',
        '/pubshare/items?parent_id=50&order=name&limit=500&after_name=A%20%2B%20%23%26%25',
        '/pubshare/tree?exclude_parent_id=50',
      ]);
    });

    it('rejects repeats, an unrelated path and empty intermediate folder pages', async () => {
      const item = { id: 1, name: '1', parent_id: null };
      const page = { items: [item], breadcrumbs: [], has_more: true, has_other_folders: false };
      const opts = {
        folderId: null,
        signal: new AbortController().signal,
        onIntermediatePage: vi.fn(),
      };
      clientMock.get.mockResolvedValueOnce(page).mockResolvedValueOnce(page);
      await expect(getTree(opts)).rejects.toThrow('Cursor');
      clientMock.get.mockResolvedValueOnce({
        ...page,
        breadcrumbs: [{ ...item, is_folder: true }],
      });
      await expect(getTree(opts)).rejects.toThrow('Pasta');
      clientMock.get.mockResolvedValueOnce({ ...page, items: [] });
      await expect(getTree(opts)).rejects.toThrow('Página');
    });

    it('stops at the cursor when a replacement catalog supersedes the request', async () => {
      const controller = new AbortController();
      clientMock.get.mockResolvedValueOnce({ items: [{ id: 6 }], has_more: true });
      await expect(
        getTree({ signal: controller.signal, onIntermediatePage: () => controller.abort() }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(clientMock.get).toHaveBeenCalledOnce();
    });

    it('rejects a cursor that would repeat a page', async () => {
      const page = { items: [{ id: 3 }], has_more: true };
      clientMock.get.mockResolvedValueOnce(page).mockResolvedValueOnce(page);
      await expect(getTree()).rejects.toThrow('Cursor');
    });

    it('loads a public item with an encoded public id', async () => {
      clientMock.get.mockResolvedValueOnce({ id: 1 });

      await getItem('folder/a b');

      expect(clientMock.get).toHaveBeenCalledWith('/pubshare/public/folder%2Fa%20b', legacyOptions);
    });

    it('creates folders with the parent id', async () => {
      clientMock.post.mockResolvedValueOnce({ id: 9 });

      await createFolder('Documentos', 4);

      expect(clientMock.post).toHaveBeenCalledWith(
        '/pubshare/folders',
        { name: 'Documentos', parent_id: 4 },
        legacyOptions,
      );
    });

    it('creates folders at the root', async () => {
      await createFolder('Raiz', null);

      expect(clientMock.post).toHaveBeenCalledWith(
        '/pubshare/folders',
        { name: 'Raiz', parent_id: null },
        legacyOptions,
      );
    });

    it('patches item changes', async () => {
      await updateItem(7, { parent_id: null });

      expect(clientMock.request).toHaveBeenCalledWith('/pubshare/items/7', {
        method: 'PATCH',
        body: { parent_id: null },
        ...legacyOptions,
      });
    });

    it('deletes items permanently', async () => {
      await deleteItem(7);

      expect(clientMock.delete).toHaveBeenCalledWith('/pubshare/items/7', legacyOptions);
    });

    it('initializes uploads with metadata', async () => {
      await initUpload('a.txt', 'text/plain', 42, 3);

      expect(clientMock.post).toHaveBeenCalledWith(
        '/pubshare/uploads',
        { name: 'a.txt', mime_type: 'text/plain', size_bytes: 42, parent_id: 3 },
        legacyOptions,
      );
    });

    it('completes an upload with the upload token header', async () => {
      await completeUpload(5, 'token-1');

      expect(clientMock.post).toHaveBeenCalledWith(
        '/pubshare/uploads/5/complete',
        {},
        {
          ...legacyOptions,
          headers: { 'X-Pubshare-Upload-Token': 'token-1' },
        },
      );
    });

    it('cancels an upload with the upload token header', async () => {
      await cancelUpload(5, 'token-1');

      expect(clientMock.delete).toHaveBeenCalledWith('/pubshare/uploads/5', {
        ...legacyOptions,
        headers: { 'X-Pubshare-Upload-Token': 'token-1' },
      });
    });

    it('updates retention settings', async () => {
      await updateRetention(30);

      expect(clientMock.put).toHaveBeenCalledWith(
        '/pubshare/settings',
        { retention_days: 30 },
        legacyOptions,
      );
    });
  });

  describe('fetch-based endpoints', () => {
    it('sends no upload bytes when the origin is missing', async () => {
      appConfig.uploadApiUrl = null;
      fetchMock.mockResolvedValueOnce(Response.json({ client_id: null, upload_origin: null }));

      await expect(uploadChunk(5, 0, new Blob(['abc']), 'token')).rejects.toThrow(
        'origem de upload',
      );
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/backend/api/config', expect.anything());
    });

    it('uploads a chunk with authorization and credentials', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200));

      await uploadChunk(5, 2, new Blob(['abc']), 'token-1');

      expect(fetchMock).toHaveBeenCalledWith(`${uploadApiUrl}/pubshare/uploads/5/chunks/2`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer token-1' },
        body: expect.any(Blob),
        credentials: 'include',
        redirect: 'error',
        signal: undefined,
      });
    });

    it('throws the HTTP status when a chunk upload fails', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(413));

      await expect(uploadChunk(5, 0, new Blob(['abc']), 'token')).rejects.toThrow('HTTP 413');
    });

    it('uploads a thumbnail with its mime type and authorization', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200));
      const thumbnail = new Blob(['thumb']);

      await uploadThumbnail(5, thumbnail, 'image/jpeg', 'token-1');

      expect(fetchMock).toHaveBeenCalledWith(`${uploadApiUrl}/pubshare/uploads/5/thumbnail`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'image/jpeg',
          Authorization: 'Bearer token-1',
        },
        body: thumbnail,
        credentials: 'include',
        redirect: 'error',
        signal: undefined,
      });
    });

    it('throws the HTTP status when a thumbnail upload fails', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(500));

      await expect(uploadThumbnail(5, new Blob(['thumb']), 'image/jpeg', 'token')).rejects.toThrow(
        'HTTP 500',
      );
    });

    it('downloads a byte range and returns the blob', async () => {
      const blob = new Blob([new Uint8Array(100)]);
      fetchMock.mockResolvedValueOnce({
        ...jsonResponse(206),
        headers: new Headers({ 'Content-Length': '100' }),
        blob: async () => blob,
      });

      await expect(downloadRange(5, 0, 99)).resolves.toBe(blob);

      expect(fetchMock).toHaveBeenCalledWith(`${appConfig.apiUrl}/pubshare/items/5/download`, {
        headers: { Range: 'bytes=0-99' },
        credentials: 'include',
        redirect: 'error',
        signal: expect.any(AbortSignal),
      });
    });

    it('throws the HTTP status when a range download fails', async () => {
      const cancel = vi.fn().mockResolvedValue(undefined);
      fetchMock.mockResolvedValueOnce({ ...jsonResponse(404), body: { cancel } });

      await expect(downloadRange(5, 0, 99)).rejects.toThrow('HTTP 404');
      expect(cancel).toHaveBeenCalledOnce();
    });

    it('aborts stalled range requests and frees the deadline timer', async () => {
      vi.useFakeTimers();
      try {
        fetchMock.mockImplementationOnce(
          (_url, { signal }) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason));
            }),
        );
        const check = expect(downloadRange(5, 0, 99)).rejects.toMatchObject({
          name: 'TimeoutError',
        });
        await vi.advanceTimersByTimeAsync(300000);
        await check;
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('public urls', () => {
    it('builds content, thumbnail and download urls', () => {
      expect(contentUrl(12)).toBe(`${appConfig.apiUrl}/pubshare/items/12/content`);
      expect(thumbnailUrl(12)).toBe(`${appConfig.apiUrl}/pubshare/items/12/thumbnail`);
      expect(downloadUrl(12)).toBe(`${appConfig.apiUrl}/pubshare/items/12/download`);
    });
  });
});
