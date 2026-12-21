import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPubshareState } from './pubshare-state';
import type { PubshareConfig, PubshareItem } from '@/entities/pubshare/api/pubshare-api';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';

const api = vi.hoisted(() => ({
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
}));

vi.mock('@/entities/pubshare/api/pubshare-api', () => api);

const DISPLAY_MODE_KEY = 'nanika.pubshare.view-mode';

function makeItem(overrides: Partial<PubshareItem> = {}): PubshareItem {
  return {
    id: 1,
    public_id: 'public-1',
    parent_id: null,
    is_folder: false,
    name: 'arquivo.txt',
    mime_type: 'text/plain',
    size_bytes: 1536,
    status: 'ready',
    total_chunks: 1,
    uploaded_chunks: 1,
    has_thumbnail: false,
    created_at: '2026-11-15 16:00:00',
    updated_at: '2026-11-15 16:05:00',
    ...overrides,
  };
}

const config: PubshareConfig = {
  enabled: true,
  capacity_bytes: 10 * 1024 * 1024,
  used_bytes: 2 * 1024 * 1024,
  available_bytes: 8 * 1024 * 1024,
  max_file_bytes: 4 * 1024 * 1024,
  chunk_size: 4 * 1024 * 1024,
  retention_days: 7,
  is_admin: false,
};

const folder = makeItem({
  id: 1,
  public_id: 'folder-docs',
  is_folder: true,
  name: 'Docs',
  mime_type: 'inode/directory',
  size_bytes: 0,
  has_thumbnail: true,
});
const rootFile = makeItem({
  id: 2,
  public_id: 'file-a',
  name: 'a.txt',
  has_thumbnail: true,
});
const childFolder = makeItem({
  id: 3,
  public_id: 'folder-sub',
  parent_id: 1,
  is_folder: true,
  name: 'Sub',
  mime_type: 'inode/directory',
  size_bytes: 0,
});
const childFile = makeItem({ id: 4, public_id: 'file-b', parent_id: 1, name: 'b.txt' });
const zetaFile = makeItem({ id: 5, public_id: 'file-z', name: 'Zeta.txt' });

describe('createPubshareState', () => {
  beforeEach(() => {
    localStorage.clear();
    for (const fn of Object.values(api)) fn.mockReset();
    api.getConfig.mockResolvedValue(config);
    api.getTree.mockResolvedValue({ items: [folder, rootFile, childFolder, childFile, zetaFile] });
    api.getItem.mockResolvedValue(rootFile);
    api.createFolder.mockResolvedValue(makeItem({ id: 99, is_folder: true }));
    api.updateItem.mockResolvedValue({ ...rootFile, name: 'renomeado.txt' });
    api.deleteItem.mockResolvedValue({ deleted: true });
    api.downloadRange.mockResolvedValue(new Blob(['chunk']));
    api.contentUrl.mockImplementation((id: number) => `/content/${id}`);
    api.thumbnailUrl.mockImplementation((id: number) => `/thumbnail/${id}`);
    api.downloadUrl.mockImplementation((id: number) => `/download/${id}`);
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:test-url'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('display mode', () => {
    it('defaults to grid when no preference is stored', () => {
      const state = createPubshareState();
      expect(state.displayMode.value).toBe('grid');
    });

    it('reads the stored list preference', () => {
      localStorage.setItem(DISPLAY_MODE_KEY, 'list');
      expect(createPubshareState().displayMode.value).toBe('list');
    });

    it('reads the stored grid preference', () => {
      localStorage.setItem(DISPLAY_MODE_KEY, 'grid');
      expect(createPubshareState().displayMode.value).toBe('grid');
    });

    it('falls back to grid when localStorage throws', () => {
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('blocked');
      });

      expect(createPubshareState().displayMode.value).toBe('grid');
    });

    it('persists the selected mode and swallows storage failures', () => {
      const state = createPubshareState();

      state.setDisplayMode('list');
      expect(state.displayMode.value).toBe('list');
      expect(localStorage.getItem(DISPLAY_MODE_KEY)).toBe('list');

      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('blocked');
      });
      expect(() => state.setDisplayMode('grid')).not.toThrow();
      expect(state.displayMode.value).toBe('grid');
    });
  });

  describe('reload and tree mapping', () => {
    it('maps folders and files to drive entries and loads config', async () => {
      const state = createPubshareState();
      expect(state.loading.value).toBe(true);

      await expect(state.reload()).resolves.toBe(true);
      await vi.waitFor(() => expect(state.thumbnails.value[2]).toBe('/thumbnail/2'));

      expect(state.loading.value).toBe(false);
      expect(state.error.value).toBeNull();
      expect(state.config.value).toEqual(config);
      expect(state.entries.value).toHaveLength(5);

      const mappedFolder = state.entries.value[0]!;
      expect(mappedFolder).toMatchObject({
        id: 1,
        kind: 'folder',
        encryptedName: 'Docs',
        decryptedName: 'Docs',
        mimeType: 'inode/directory',
        sizeBytes: 0,
        sizeFormatted: '—',
        owner: 'Pubshare',
        storageProvider: 'local',
        parentId: null,
        shareUuid: 'folder-docs',
        pubsharePlaintext: true,
        pubshareUrl: '/content/1',
        pubshareDownloadUrl: '/download/1',
        pubshareThumbnailUrl: '/thumbnail/1',
      });
      expect(mappedFolder.modifiedAt).toContain('15/11/2026');

      const mappedFile = state.entries.value[1]!;
      expect(mappedFile).toMatchObject({
        id: 2,
        kind: 'file',
        sizeFormatted: '1.5 KB',
        mimeType: 'text/plain',
        pubshareUrl: '/content/2',
        pubshareDownloadUrl: '/download/2',
        pubshareThumbnailUrl: '/thumbnail/2',
      });
    });

    it('maps invalid dates to a dash and omits the thumbnail url when absent', async () => {
      api.getTree.mockResolvedValueOnce({
        items: [makeItem({ id: 8, updated_at: 'not-a-date', has_thumbnail: false })],
      });
      const state = createPubshareState();

      await state.reload();

      expect(state.entries.value[0]!.modifiedAt).toBe('—');
      expect(state.entries.value[0]!.pubshareThumbnailUrl).toBeUndefined();
    });

    it('reuses a provided config without requesting it again', async () => {
      const state = createPubshareState();
      const custom = { ...config, is_admin: true, retention_days: 30 };

      await state.reload(custom);

      expect(api.getTree).toHaveBeenCalledTimes(1);
      expect(api.getConfig).not.toHaveBeenCalled();
      expect(state.config.value).toEqual(custom);
    });

    it('reports an error and clears entries when the tree request fails', async () => {
      api.getTree.mockRejectedValueOnce(new Error('rede indisponível'));
      const state = createPubshareState();

      await expect(state.reload()).resolves.toBe(false);
      expect(state.error.value).toBe('rede indisponível');
      expect(state.catalogError.value).toContain('tente novamente');
      expect(state.entries.value).toEqual([]);
      expect(state.loading.value).toBe(false);
      await expect(state.reload()).resolves.toBe(true);
      expect(state.catalogError.value).toBeNull();
    });

    it('uses a friendly fallback for non-error failures', async () => {
      api.getTree.mockRejectedValueOnce('boom');
      const state = createPubshareState();

      await state.reload();

      expect(state.error.value).toBe('Não foi possível carregar o Pubshare.');
    });

    it('reports config failures on reload', async () => {
      api.getConfig.mockRejectedValueOnce(new Error('config falhou'));
      const state = createPubshareState();

      await expect(state.reload()).resolves.toBe(false);
      expect(state.error.value).toBe('config falhou');
    });

    it('loadQuota refreshes the config', async () => {
      const state = createPubshareState();
      const updated = { ...config, used_bytes: 123 };
      api.getConfig.mockResolvedValueOnce(updated);

      await state.loadQuota();

      expect(state.config.value).toEqual(updated);
    });
  });

  describe('current entries, breadcrumbs and search', () => {
    async function loadedState() {
      const state = createPubshareState();
      await state.reload();
      return state;
    }

    it('sorts root entries by name and filters by parent', async () => {
      const state = await loadedState();

      expect(state.currentEntries.value.map((entry) => entry.decryptedName)).toEqual([
        'a.txt',
        'Docs',
        'Zeta.txt',
      ]);
    });

    it('adds a parent ".." entry inside folders with the folder parent id', async () => {
      const state = await loadedState();

      state.navigateTo(1);

      const names = state.currentEntries.value.map((entry) => entry.decryptedName);
      expect(names[0]).toBe('..');
      expect(names).toContain('b.txt');
      expect(names).toContain('Sub');

      const parent = state.currentEntries.value[0]!;
      expect(parent).toMatchObject({ id: -9999, kind: 'folder', parentId: null });
      expect(parent.sizeBytes).toBe(0);
      expect(parent.storageProvider).toBe('local');
    });

    it('builds breadcrumbs from the folder ancestors', async () => {
      const state = await loadedState();

      expect(state.currentPath.value).toEqual([{ id: null, name: 'Pubshare' }]);

      state.navigateTo(3);

      expect(state.currentPath.value).toEqual([
        { id: null, name: 'Pubshare' },
        { id: 1, name: 'Docs' },
        { id: 3, name: 'Sub' },
      ]);
    });

    it('searches case-insensitively in the current folder and clears on navigation', async () => {
      const state = await loadedState();
      state.navigateTo(1);

      state.setSearchQuery('  B.TXT ');
      expect(state.currentEntries.value.map((entry) => entry.id)).toEqual([-9999, 4]);

      state.navigateTo(null);
      expect(state.searchQuery.value).toBe('');
      expect(state.currentEntries.value.map((entry) => entry.id)).toContain(2);
    });

    it('searches inside the current folder with the parent entry still present', async () => {
      const state = await loadedState();
      state.navigateTo(1);

      state.setSearchQuery('sub');

      expect(state.currentEntries.value.map((entry) => entry.id)).toEqual([-9999, 3]);
    });

    it('sorts by size and toggles direction', async () => {
      const state = await loadedState();

      state.setSort('size');
      expect(state.sortColumn.value).toBe('size');
      expect(state.sortDirection.value).toBe('asc');
      expect(state.currentEntries.value.map((entry) => entry.id)).toEqual([1, 2, 5]);

      state.setSort('size');
      expect(state.sortDirection.value).toBe('desc');
      expect(state.currentEntries.value.map((entry) => entry.id)).toEqual([2, 5, 1]);

      state.setSort('name', 'desc');
      expect(state.sortColumn.value).toBe('name');
      expect(state.sortDirection.value).toBe('desc');
    });
  });

  describe('selection', () => {
    it('toggles and clears selected entries', async () => {
      const state = createPubshareState();
      await state.reload();

      state.toggleSelection('file', 2);
      expect(state.selectedKeys.value.has('file-2')).toBe(true);
      expect(state.selectedEntries.value.map((entry) => entry.id)).toEqual([2]);

      state.toggleSelection('file', 2);
      expect(state.selectedEntries.value).toEqual([]);

      state.toggleSelection('folder', 1);
      state.toggleSelection('file', 2);
      expect(state.selectedEntries.value.map((entry) => entry.id)).toEqual([1, 2]);

      state.clearSelection();
      expect(state.selectedKeys.value.size).toBe(0);
      expect(state.selectedEntries.value).toEqual([]);
    });
  });

  describe('navigation', () => {
    it('tracks back/forward history', async () => {
      const state = createPubshareState();
      await state.reload();

      expect(state.canGoBack.value).toBe(false);
      expect(state.canGoForward.value).toBe(false);

      state.navigateTo(1);
      expect(state.currentFolderId.value).toBe(1);
      expect(state.canGoBack.value).toBe(true);
      expect(state.canGoUp.value).toBe(true);

      state.navigateTo(3);
      expect(state.canGoBack.value).toBe(true);

      state.goBack();
      expect(state.currentFolderId.value).toBe(1);
      expect(state.canGoForward.value).toBe(true);

      state.goForward();
      expect(state.currentFolderId.value).toBe(3);

      state.goForward();
      expect(state.currentFolderId.value).toBe(3);

      state.goBack();
      state.navigateTo(3);
      expect(state.currentFolderId.value).toBe(3);
      expect(state.canGoForward.value).toBe(false);
    });

    it('ignores navigation to the current folder', async () => {
      const state = createPubshareState();
      await state.reload();

      state.navigateTo(1);
      state.navigateTo(1);

      state.goBack();
      expect(state.currentFolderId.value).toBeNull();
    });

    it('goes up through the breadcrumb path', async () => {
      const state = createPubshareState();
      await state.reload();
      state.navigateTo(3);

      state.navigateUp();
      expect(state.currentFolderId.value).toBe(1);

      state.navigateUp();
      expect(state.currentFolderId.value).toBeNull();

      state.navigateUp();
      expect(state.currentFolderId.value).toBeNull();
    });

    it('resets history for external folder links', async () => {
      const state = createPubshareState();
      await state.reload();
      state.navigateTo(1);
      state.navigateTo(3);

      state.applyExternalFolder(1);
      expect(state.currentFolderId.value).toBe(1);
      expect(state.canGoBack.value).toBe(false);

      state.applyExternalFolder(1);
      expect(state.currentFolderId.value).toBe(1);
    });
  });

  describe('mutations', () => {
    it('creates a folder in the current folder without reloading', async () => {
      const state = createPubshareState();
      await state.reload();
      state.navigateTo(1);

      await expect(state.createFolder('Nova')).resolves.toBe(99);

      expect(api.createFolder).toHaveBeenCalledWith('Nova', 1);
      expect(api.getTree).toHaveBeenCalledTimes(1);
      expect(state.entries.value.some((e) => e.id === 99)).toBe(true);
    });

    it('renames an entry without reloading', async () => {
      const state = createPubshareState();
      await state.reload();
      const entry = state.entries.value[1]!;

      await state.renameEntry(entry, 'renomeado.txt');

      expect(api.updateItem).toHaveBeenCalledWith(2, { name: 'renomeado.txt' });
      expect(api.getTree).toHaveBeenCalledTimes(1);
      expect(state.entries.value.find((e) => e.id === 2)?.decryptedName).toBe('renomeado.txt');
    });

    it('moves one or many entries and reloads once', async () => {
      const state = createPubshareState();
      await state.reload();
      const entries = state.entries.value.slice(1, 3);

      await state.moveEntries(entries, 1);

      expect(api.updateItem).toHaveBeenCalledTimes(2);
      expect(api.updateItem).toHaveBeenNthCalledWith(1, 2, { parent_id: 1 });
      expect(api.updateItem).toHaveBeenNthCalledWith(2, 3, { parent_id: 1 });
      expect(api.getTree).toHaveBeenCalledTimes(2);
    });

    it('reloads after a partially failed bulk move', async () => {
      const state = createPubshareState();
      await state.reload();
      api.updateItem.mockResolvedValueOnce(rootFile).mockRejectedValueOnce(new Error('falhou'));

      await expect(
        state.moveEntries([state.entries.value[1]!, state.entries.value[2]!], 1),
      ).rejects.toThrow('falhou');

      expect(api.updateItem).toHaveBeenCalledTimes(2);
      expect(api.getTree).toHaveBeenCalledTimes(2);
    });

    it('deletes a single entry without reloading', async () => {
      const state = createPubshareState();
      await state.reload();

      await state.permanentDeleteEntry(state.entries.value[1]!);

      expect(api.deleteItem).toHaveBeenCalledWith(2);
      expect(api.getTree).toHaveBeenCalledTimes(2);
    });

    it('deletes a bulk selection and reloads after a failure', async () => {
      const state = createPubshareState();
      await state.reload();
      api.deleteItem
        .mockResolvedValueOnce({ deleted: true })
        .mockRejectedValueOnce(new Error('falhou'));

      await expect(
        state.permanentDeleteEntries([state.entries.value[1]!, state.entries.value[2]!]),
      ).rejects.toThrow('falhou');

      expect(api.deleteItem).toHaveBeenCalledTimes(2);
      expect(api.deleteItem).toHaveBeenNthCalledWith(1, 2);
      expect(api.deleteItem).toHaveBeenNthCalledWith(2, 3);
      expect(api.getTree).toHaveBeenCalledTimes(2);
    });

    it('propagates createFolder failures', async () => {
      const state = createPubshareState();
      api.createFolder.mockRejectedValueOnce(new Error('já existe'));

      await expect(state.createFolder('Docs')).rejects.toThrow('já existe');
    });

    it('exposes trash aliases that permanently delete', async () => {
      const state = createPubshareState();
      await state.reload();

      await state.trashEntry(state.entries.value[1]!);
      await state.trashSelectedEntries([state.entries.value[2]!]);

      expect(api.deleteItem).toHaveBeenNthCalledWith(1, 2);
      expect(api.deleteItem).toHaveBeenNthCalledWith(2, 3);
    });
  });

  describe('downloadFile', () => {
    it('ignores folders and empty files', async () => {
      const state = createPubshareState();
      await state.reload();

      await state.downloadFile(state.entries.value[0]!);
      await state.downloadFile({
        id: 10,
        kind: 'file',
        encryptedName: 'empty',
        decryptedName: 'empty',
        parentId: null,
        sizeBytes: 0,
      });

      expect(api.downloadRange).not.toHaveBeenCalled();
      expect(state.isDownloading.value).toBe(false);
    });

    it('triggers a native anchor download for small files and chunked Range download for files > 8 MB', async () => {
      const state = createPubshareState();
      const createObjectUrl = vi.mocked(URL.createObjectURL).mockReturnValue('blob:large-pubshare');
      let clickedHref = '';
      let clickedDownload = '';
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
        this: HTMLAnchorElement,
      ) {
        clickedHref = this.getAttribute('href') ?? '';
        clickedDownload = this.download;
      });

      const smallEntry: DriveEntry = {
        id: 19,
        kind: 'file',
        encryptedName: 'pequeno.bin',
        decryptedName: 'pequeno.bin',
        parentId: null,
        sizeBytes: 2 * 1024 * 1024,
        mimeType: 'application/octet-stream',
      };

      await state.downloadFile(smallEntry);
      expect(api.downloadRange).not.toHaveBeenCalled();
      expect(createObjectUrl).not.toHaveBeenCalled();
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(clickedHref).toBe('/download/19');
      expect(clickedDownload).toBe('pequeno.bin');

      api.downloadRange.mockResolvedValue(new Blob(['part']));
      const largeEntry: DriveEntry = {
        id: 20,
        kind: 'file',
        encryptedName: 'enc.bin',
        decryptedName: 'grande.bin',
        parentId: null,
        sizeBytes: 10 * 1024 * 1024,
        mimeType: 'application/octet-stream',
      };

      await state.downloadFile(largeEntry);

      expect(api.downloadRange).toHaveBeenCalledTimes(3);
      expect(createObjectUrl).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(2);
      expect(clickedHref).toBe('blob:large-pubshare');
      expect(clickedDownload).toBe('grande.bin');
      expect(document.querySelector('a[download="grande.bin"]')).toBeNull();
      expect(state.isDownloading.value).toBe(false);
      expect(state.downloadProgress.value).toBe(0);
    });

    it.each([false, true])(
      'streams large files to disk and cleans up on write failure (%s)',
      async (fail) => {
        const state = createPubshareState();
        const writable = {
          write: vi.fn(async (_part: Blob) => {
            if (fail) throw new Error('Disk full');
          }),
          close: vi.fn().mockResolvedValue(undefined),
          abort: vi.fn().mockResolvedValue(undefined),
        };
        vi.stubGlobal('showSaveFilePicker', async () => ({ createWritable: async () => writable }));
        try {
          const blockSize = 4 * 1024 * 1024;
          const parts = Array.from({ length: 33 }, (_, i) => new Blob([String(i)]));
          api.downloadRange.mockImplementation(async (_id, start) => parts[start / blockSize]);
          const result = state.downloadFile({
            id: 23,
            kind: 'file',
            encryptedName: 'enc',
            decryptedName: 'ação-😀.bin',
            parentId: null,
            sizeBytes: parts.length * blockSize,
          });
          if (fail) {
            await expect(result).rejects.toThrow('Disk full');
            expect(writable.abort).toHaveBeenCalledTimes(1);
            expect(writable.close).not.toHaveBeenCalled();
            expect(api.downloadRange.mock.calls.length).toBeLessThanOrEqual(4);
          } else {
            await result;
            expect(writable.write).toHaveBeenCalledTimes(parts.length);
            parts.forEach((part, i) => expect(writable.write.mock.calls[i]?.[0]).toBe(part));
            expect(writable.close).toHaveBeenCalledTimes(1);
            expect(writable.abort).not.toHaveBeenCalled();
          }
          expect(URL.createObjectURL).not.toHaveBeenCalled();
          expect(state.isDownloading.value).toBe(false);
          expect(state.downloadProgress.value).toBe(0);
        } finally {
          vi.unstubAllGlobals();
        }
      },
    );

    it('downloads up to four ranges concurrently and preserves chunk order', async () => {
      const state = createPubshareState();
      let capturedBlob: Blob | null = null;
      const createObjectUrl = vi
        .spyOn(URL, 'createObjectURL')
        .mockImplementation((obj: Blob | MediaSource) => {
          capturedBlob = obj instanceof Blob ? obj : null;
          return 'blob:ordered-pubshare';
        });
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

      let inFlight = 0;
      let peakInFlight = 0;
      const pending: Array<{ index: number; resolve: (blob: Blob) => void }> = [];
      api.downloadRange.mockImplementation((_id, start) => {
        const index = Math.round(start / (4 * 1024 * 1024));
        return new Promise<Blob>((resolve) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          pending.push({
            index,
            resolve: (blob) => {
              inFlight -= 1;
              resolve(blob);
            },
          });
        });
      });

      const entry: DriveEntry = {
        id: 22,
        kind: 'file',
        encryptedName: 'enc',
        decryptedName: 'parallel.bin',
        parentId: null,
        sizeBytes: 20 * 1024 * 1024,
        mimeType: 'application/octet-stream',
      };

      const downloadPromise = state.downloadFile(entry);
      await vi.waitFor(() => expect(pending).toHaveLength(4));
      expect(peakInFlight).toBe(4);

      // Resolve out of order (highest index first) to verify exact Blob ordering.
      while (pending.length > 0 || api.downloadRange.mock.calls.length < 5) {
        pending.sort((a, b) => b.index - a.index);
        const job = pending.shift();
        if (job) {
          job.resolve(new Blob([`[chunk-${job.index}]`]));
        }
        await Promise.resolve();
        await Promise.resolve();
      }
      await downloadPromise;

      expect(api.downloadRange).toHaveBeenCalledTimes(5);
      expect(createObjectUrl).toHaveBeenCalledTimes(1);
      const assembled = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(capturedBlob!);
      });
      expect(assembled).toBe('[chunk-0][chunk-1][chunk-2][chunk-3][chunk-4]');
    });

    it('rejects an unsafe pubshareDownloadUrl without triggering a download', async () => {
      const state = createPubshareState();
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      const entry: DriveEntry = {
        id: 21,
        kind: 'file',
        encryptedName: 'enc',
        decryptedName: 'a.bin',
        parentId: null,
        sizeBytes: 10,
        pubshareDownloadUrl: 'javascript:alert(1)',
      };

      await expect(state.downloadFile(entry)).rejects.toThrow('URL de download inválida');

      expect(clickSpy).not.toHaveBeenCalled();
      expect(api.downloadRange).not.toHaveBeenCalled();
      expect(state.isDownloading.value).toBe(false);
      expect(state.downloadProgress.value).toBe(0);
    });
  });

  describe('thumbnails', () => {
    it('keeps selection through page merges, deduplicates ancestors and cancels a partial view on navigation', async () => {
      const state = createPubshareState();
      let finish!: () => void;
      let stale!: AbortSignal;
      api.getTree.mockImplementationOnce(({ signal, onIntermediatePage }) => {
        stale = signal;
        onIntermediatePage([folder, rootFile], false);
        return new Promise((resolve) => {
          finish = () => resolve({ items: [zetaFile] });
        });
      });
      const pending = state.reload();
      api.getTree.mockImplementationOnce(async ({ folderId, onIntermediatePage }) => {
        expect(folderId).toBe(1);
        onIntermediatePage([folder, childFile], true);
        state.toggleSelection('file', childFile.id);
        return { items: [folder, rootFile] };
      });
      state.navigateTo(1);
      expect(stale.aborted).toBe(true);
      finish();
      expect(await pending).toBe(false);
      await vi.waitFor(() => expect(state.catalogProgress?.value).toBeNull());
      expect(state.entries.value.map((e) => e.id)).toEqual([1, 4, 2]);
      expect(state.selectedEntries.value.map((e) => e.id)).toEqual([4]);
      expect(state.currentPath.value.at(-1)?.name).toBe('Docs');
    });

    it('publishes the first page, cancels obsolete loads and bounds the image cache', async () => {
      const state = createPubshareState();
      let obsolete: AbortSignal | undefined;
      let finish!: () => void;
      api.getTree.mockImplementationOnce(({ signal, onIntermediatePage }) => {
        obsolete = signal;
        onIntermediatePage([makeItem({ id: 101 })]);
        return new Promise((resolve) => {
          finish = () => resolve({ items: [] });
        });
      });
      const first = state.reload();
      expect(state.entries.value.map((e) => e.id)).toEqual([101]);
      expect(state.loading.value).toBe(false);
      expect(state.catalogProgress?.value).toContain('Carregando');
      api.getTree.mockImplementationOnce(async ({ onIntermediatePage }) => {
        onIntermediatePage([makeItem({ id: 102 })]);
        return { items: [makeItem({ id: 103 })] };
      });
      expect(await state.reload()).toBe(true);
      expect(obsolete?.aborted).toBe(true);
      finish();
      expect(await first).toBe(false);
      expect(state.entries.value.map((item) => item.id)).toEqual([102, 103]);
      for (let i = 0; i < 10000; i++) state.setThumbnail(i, 'blob:preview');
      expect(Object.keys(state.thumbnails.value)).toHaveLength(400);
      expect(state.thumbnails.value[0]).toBeUndefined();
      expect(state.thumbnails.value[9999]).toBe('blob:preview');
    });

    it('loads only a small initial window and newly visible thumbnails in a large folder', async () => {
      api.getTree.mockResolvedValue({
        items: Array.from({ length: 10000 }, (_, index) =>
          makeItem({
            id: index + 1,
            has_thumbnail: true,
            parent_id: null,
            name: 'file-' + index + '.jpg',
          }),
        ),
      });
      const state = createPubshareState();
      await state.reload();
      expect(Object.keys(state.thumbnails.value).length).toBeLessThan(100);
      const last = state.currentEntries.value.at(-1)!;
      expect(state.thumbnails.value[last.id]).toBeUndefined();
      state.setThumbnailWindow([last]);
      expect(state.thumbnails.value[last.id]).toBe('/thumbnail/' + last.id);
    });
    it('uses the API thumbnail, then the content url for images and nothing for documents', async () => {
      api.getTree.mockResolvedValueOnce({
        items: [
          makeItem({ id: 1, has_thumbnail: true, mime_type: 'application/pdf' }),
          makeItem({ id: 2, name: 'foto.png', mime_type: 'image/png' }),
          makeItem({ id: 3, name: 'doc.txt', mime_type: 'text/plain' }),
        ],
      });
      const state = createPubshareState();

      await state.reload();
      await vi.waitFor(() => expect(state.thumbnails.value[2]).toBe('/content/2'));

      expect(state.thumbnails.value[1]).toBe('/thumbnail/1');
      expect(state.thumbnails.value[3]).toBeUndefined();
    });

    it('generates video thumbnails from a frame and clears them when pruned', async () => {
      const originalCreateElement = document.createElement.bind(document);
      let video: HTMLVideoElement | null = null;
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: vi.fn() }),
        toDataURL: () => 'data:image/jpeg;base64,video-thumb',
      };
      vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
        if (tag === 'video') {
          video = originalCreateElement('video');
          return video;
        }
        if (tag === 'canvas') return canvas as unknown as HTMLCanvasElement;
        return originalCreateElement(tag);
      });
      const loadSpy = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
      api.getTree.mockResolvedValueOnce({
        items: [makeItem({ id: 4, name: 'clipe.mp4', mime_type: 'video/mp4' })],
      });
      const state = createPubshareState();

      await state.reload();
      await vi.waitFor(() => expect(video).not.toBeNull());

      Object.defineProperty(video!, 'videoWidth', { value: 640, configurable: true });
      Object.defineProperty(video!, 'videoHeight', { value: 360, configurable: true });
      video!.dispatchEvent(new Event('loadeddata'));

      await vi.waitFor(() =>
        expect(state.thumbnails.value[4]).toBe('data:image/jpeg;base64,video-thumb'),
      );
      expect(canvas.width).toBe(480);
      expect(canvas.height).toBe(270);
      expect(loadSpy).toHaveBeenCalled();

      api.getTree.mockResolvedValueOnce({ items: [] });
      await state.reload();
      expect(state.thumbnails.value).toEqual({});
    });

    it('prewarms folder preview media thumbnails inside subfolders before entering them', async () => {
      const originalCreateElement = document.createElement.bind(document);
      let video: HTMLVideoElement | null = null;
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: vi.fn() }),
        toDataURL: () => 'data:image/jpeg;base64,sub-video-thumb',
      };
      vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
        if (tag === 'video') {
          video = originalCreateElement('video');
          return video;
        }
        if (tag === 'canvas') return canvas as unknown as HTMLCanvasElement;
        return originalCreateElement(tag);
      });
      vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});

      api.getTree.mockResolvedValueOnce({
        items: [
          makeItem({ id: 10, is_folder: true, name: 'Fotos', mime_type: 'inode/directory' }),
          makeItem({ id: 11, is_folder: true, name: 'Videos', mime_type: 'inode/directory' }),
          makeItem({ id: 101, parent_id: 10, name: 'praia.png', mime_type: 'image/png' }),
          makeItem({ id: 102, parent_id: 11, name: 'clip.mp4', mime_type: 'video/mp4' }),
        ],
      });
      const state = createPubshareState();

      await state.reload();
      expect(state.thumbnails.value[101]).toBe('/content/101');

      await vi.waitFor(() => expect(video).not.toBeNull());
      Object.defineProperty(video!, 'videoWidth', { value: 640, configurable: true });
      Object.defineProperty(video!, 'videoHeight', { value: 360, configurable: true });
      video!.dispatchEvent(new Event('loadeddata'));

      await vi.waitFor(() =>
        expect(state.thumbnails.value[102]).toBe('data:image/jpeg;base64,sub-video-thumb'),
      );
    });

    it('does not retry a failed video thumbnail in a loop', async () => {
      const originalCreateElement = document.createElement.bind(document);
      let video: HTMLVideoElement | null = null;
      let videoCreations = 0;
      vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
        if (tag === 'video') {
          videoCreations += 1;
          video = originalCreateElement('video');
          return video;
        }
        return originalCreateElement(tag);
      });
      vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
      api.getTree.mockResolvedValueOnce({
        items: [makeItem({ id: 5, name: 'clipe.mp4', mime_type: 'video/mp4' })],
      });
      const state = createPubshareState();

      await state.reload();
      await vi.waitFor(() => expect(video).not.toBeNull());

      video!.dispatchEvent(new Event('error'));
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(videoCreations).toBe(1);
      expect(state.thumbnails.value[5]).toBeUndefined();
    });

    it('filters SVG and unsupported raster MIMEs while allowing extension fallback for thumbnails', async () => {
      api.getTree.mockResolvedValueOnce({
        items: [
          makeItem({ id: 20, name: 'vector.svg', mime_type: 'image/png' }),
          makeItem({ id: 21, name: 'scan.tiff', mime_type: 'image/tiff' }),
          makeItem({ id: 22, name: 'foto.webp', mime_type: 'application/octet-stream' }),
        ],
      });
      const state = createPubshareState();

      await state.reload();
      await vi.waitFor(() => expect(state.thumbnails.value[22]).toBe('/content/22'));

      expect(state.thumbnails.value[20]).toBeUndefined();
      expect(state.thumbnails.value[21]).toBeUndefined();
    });

    it('allows setting a thumbnail manually', () => {
      const state = createPubshareState();

      state.setThumbnail(7, 'blob:thumb');

      expect(state.thumbnails.value[7]).toBe('blob:thumb');
    });
  });

  describe('public ids, preview and preferences', () => {
    it('resolves entries by public id', async () => {
      const state = createPubshareState();

      const entry = await state.getEntryByPublicId('file-a');

      expect(api.getItem).toHaveBeenCalledWith('file-a');
      expect(entry).toMatchObject({ id: 2, kind: 'file', shareUuid: 'file-a' });
    });

    it('returns null when the public id lookup fails', async () => {
      api.getItem.mockRejectedValueOnce(new Error('404'));
      const state = createPubshareState();

      await expect(state.getEntryByPublicId('missing')).resolves.toBeNull();
    });

    it('opens and closes the preview', async () => {
      const state = createPubshareState();
      await state.reload();
      const entry = state.entries.value[1]!;

      expect(state.previewFile.value).toBeNull();
      state.openFile(entry);
      expect(state.previewFile.value).toBe(entry);
      state.closeFile();
      expect(state.previewFile.value).toBeNull();
    });

    it('toggles and explicitly sets the details pane', () => {
      const state = createPubshareState();

      expect(state.detailsPaneOpen.value).toBe(true);
      state.toggleDetailsPane();
      expect(state.detailsPaneOpen.value).toBe(false);
      state.setDetailsPaneOpen(true);
      expect(state.detailsPaneOpen.value).toBe(true);
      state.setDetailsPaneOpen(false);
      expect(state.detailsPaneOpen.value).toBe(false);
    });

    it('derives quota from the loaded config', async () => {
      const state = createPubshareState();

      expect(state.quota.value).toEqual({
        usedBytes: 0,
        maxBytes: 0,
        usedFiles: 0,
        maxFiles: 0,
        gdriveUsedBytes: 0,
        gdriveMaxBytes: 0,
      });

      await state.reload();

      expect(state.quota.value).toEqual({
        usedBytes: config.used_bytes,
        maxBytes: config.capacity_bytes,
        usedFiles: 0,
        maxFiles: 0,
        gdriveUsedBytes: 0,
        gdriveMaxBytes: 0,
      });
    });
  });
});
