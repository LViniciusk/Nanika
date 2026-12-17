import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';

const { extractMetadataMock, decryptMetadataMock, getTokenMock, unlockedRef } = vi.hoisted(() => ({
  extractMetadataMock: vi.fn(),
  decryptMetadataMock: vi.fn(),
  getTokenMock: vi.fn(),
  unlockedRef: { value: false },
}));

vi.mock('@/shared/crypto/kasumi-metadata', () => ({
  extractKasumiMetadata: extractMetadataMock,
}));

vi.mock('@/entities/vault/model/vault-session', () => ({
  vaultSession: {
    get isUnlocked() {
      return unlockedRef;
    },
    decryptMetadataName: decryptMetadataMock,
  },
}));

vi.mock('@/entities/session/api/auth-session', () => ({
  authSession: {
    getToken: getTokenMock,
    getApiClient: vi.fn(() => ({
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      request: vi.fn(),
      delete: vi.fn(),
    })),
  },
}));

import { driveApi } from '@/entities/drive-entry/api/drive-api';
import { privateGoogleSource, readPrivateGooglePrefix } from './private-google-media';
import {
  cancelBackgroundThumbnails,
  clearThumbnails,
  getThumbnailCacheStats,
  isThumbnailCacheFull,
  loadThumbnail,
  MAX_THUMBNAIL_CACHE_BYTES,
  setThumbnail,
  thumbnails,
} from './thumbnail-loader';

function entry(overrides: Partial<DriveEntry> = {}): DriveEntry {
  return {
    id: 42,
    kind: 'file',
    encryptedName: 'enc',
    decryptedName: 'photo.jpg',
    parentId: null,
    sizeBytes: 2 * 1024 * 1024,
    mimeType: 'image/jpeg',
    encryptedFdk: 'ZmFrZS1mZGs=',
    storageProvider: 'local',
    ...overrides,
  };
}

function response(status: number, body: Blob = new Blob([new Uint8Array(128 * 1024)])): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'Content-Length': String(body.size) }),
    blob: async () => body,
  } as Response;
}

describe('thumbnail-loader', () => {
  beforeEach(() => {
    clearThumbnails();
    unlockedRef.value = true;
    decryptMetadataMock.mockReset();
    extractMetadataMock.mockReset();
    getTokenMock.mockReset();
    const key = btoa(String.fromCharCode(...new Uint8Array(32)));
    decryptMetadataMock.mockResolvedValue(`${key}.${key}`);
    getTokenMock.mockReturnValue('jwt-token');
    vi.stubGlobal('fetch', vi.fn());
    vi.spyOn(driveApi, 'getExternalDownloadCredentials').mockReset();
  });

  it('ignores folders, entries without FDK, locked vault, existing thumbs and failed IDs', async () => {
    await loadThumbnail(entry({ kind: 'folder' }));
    await loadThumbnail(entry({ encryptedFdk: undefined }));
    unlockedRef.value = false;
    await loadThumbnail(entry());
    expect(fetch).not.toHaveBeenCalled();

    unlockedRef.value = true;
    setThumbnail(42, 'data:image/png;base64,existing');
    await loadThumbnail(entry());
    expect(fetch).not.toHaveBeenCalled();
  });

  it('fetches the initial range, decrypts the FDK and stores a JSON thumbnail', async () => {
    vi.mocked(fetch).mockResolvedValue(response(206));
    extractMetadataMock.mockResolvedValue({
      metadata: JSON.stringify({ thumb: 'data:image/jpeg;base64,abc' }),
      dataOffset: 1,
      expectedSize: 2,
    });

    await loadThumbnail(entry());

    expect(fetch).toHaveBeenCalledWith('/backend/files/42/download', {
      headers: { Range: 'bytes=0-131071', Authorization: 'Bearer jwt-token' },
      credentials: 'include',
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
    expect(decryptMetadataMock).toHaveBeenCalledWith('ZmFrZS1mZGs=');
    expect(thumbnails.value[42]).toBe('data:image/jpeg;base64,abc');
  });

  it('omits Authorization when no token is available', async () => {
    getTokenMock.mockReturnValue(null);
    vi.mocked(fetch).mockResolvedValue(response(206));
    extractMetadataMock.mockResolvedValue({ metadata: null, dataOffset: 0, expectedSize: 0 });

    await loadThumbnail(entry());

    expect(fetch).toHaveBeenCalledWith('/backend/files/42/download', {
      headers: { Range: 'bytes=0-131071' },
      credentials: 'include',
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
  });

  it('does not store empty, malformed or non-string thumbnails', async () => {
    vi.mocked(fetch).mockResolvedValue(response(206));
    for (const metadata of [
      null,
      '{}',
      JSON.stringify({ thumb: 10 }),
      JSON.stringify({ thumb: '' }),
      'not-json',
    ]) {
      clearThumbnails();
      extractMetadataMock.mockResolvedValue({ metadata, dataOffset: 0, expectedSize: 0 });
      await loadThumbnail(entry());
      expect(thumbnails.value[42]).toBeUndefined();
    }
  });

  it('retries with a larger prefix when metadata is partial and eventually succeeds', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(response(206, new Blob([new Uint8Array(128 * 1024)])))
      .mockResolvedValueOnce(response(206, new Blob([new Uint8Array(1024 * 1024)])));
    extractMetadataMock
      .mockRejectedValueOnce(new Error('partial blob missing metadata block'))
      .mockResolvedValueOnce({
        metadata: JSON.stringify({ thumb: 'data:image/png;base64,ok' }),
        dataOffset: 0,
        expectedSize: 0,
      });

    await loadThumbnail(entry());

    expect(fetch).toHaveBeenNthCalledWith(1, '/backend/files/42/download', {
      headers: { Range: 'bytes=0-131071', Authorization: 'Bearer jwt-token' },
      credentials: 'include',
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
    expect(fetch).toHaveBeenNthCalledWith(2, '/backend/files/42/download', {
      headers: { Range: 'bytes=0-1048575', Authorization: 'Bearer jwt-token' },
      credentials: 'include',
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
    expect(thumbnails.value[42]).toBe('data:image/png;base64,ok');
  });

  it('allows reopening a thumbnail after a temporary provider failure', async () => {
    vi.mocked(fetch).mockResolvedValue(response(500));
    extractMetadataMock.mockResolvedValue({ metadata: null, dataOffset: 0, expectedSize: 0 });

    await loadThumbnail(entry());
    expect(thumbnails.value[42]).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);

    vi.mocked(fetch).mockResolvedValueOnce(response(206));
    extractMetadataMock.mockResolvedValueOnce({
      metadata: JSON.stringify({ thumb: 'data:image/png;base64,ok' }),
      dataOffset: 0,
      expectedSize: 0,
    });
    await loadThumbnail(entry(), true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(thumbnails.value[42]).toBe('data:image/png;base64,ok');
  });

  it('stops retrying at the maximum metadata fetch size', async () => {
    const small = entry({ sizeBytes: 200 * 1024 });
    vi.mocked(fetch)
      .mockResolvedValueOnce(response(206))
      .mockResolvedValueOnce(response(206, new Blob([new Uint8Array(200 * 1024)])));
    extractMetadataMock.mockRejectedValue(new Error('partial blob'));

    await loadThumbnail(small);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetch).mock.calls[1]?.[1]).toMatchObject({
      headers: { Range: 'bytes=0-204799' },
    });
  });

  it('deduplicates concurrent thumbnail requests', async () => {
    let resolveExtract!: (value: {
      metadata: string | null;
      dataOffset: number;
      expectedSize: number;
    }) => void;
    const pendingExtract = new Promise<{
      metadata: string | null;
      dataOffset: number;
      expectedSize: number;
    }>((resolve) => {
      resolveExtract = resolve;
    });
    vi.mocked(fetch).mockResolvedValue(response(206));
    extractMetadataMock.mockReturnValue(pendingExtract);

    const first = loadThumbnail(entry());
    const second = loadThumbnail(entry());
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    resolveExtract({ metadata: null, dataOffset: 0, expectedSize: 0 });
    await Promise.all([first, second]);
  });

  it('releases only the last reader, allows an immediate retry and ignores a late response', async () => {
    const a = new AbortController();
    const b = new AbortController();
    let finish!: (r: Response) => void;
    vi.mocked(fetch)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce(response(206));
    extractMetadataMock.mockResolvedValue({
      metadata: JSON.stringify({ thumb: 'data:image/png;base64,ok' }),
    });
    const one = loadThumbnail(entry(), 'normal', a.signal);
    const two = loadThumbnail(entry(), 'normal', b.signal);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const signal = vi.mocked(fetch).mock.calls[0]![1]!.signal!;
    a.abort();
    await one;
    expect(signal.aborted).toBe(false);
    b.abort();
    expect(signal.aborted).toBe(true);
    await loadThumbnail(entry());
    finish(response(206));
    await two;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(extractMetadataMock).toHaveBeenCalledOnce();
    expect(thumbnails.value[42]).toBe('data:image/png;base64,ok');
  });

  it('cancels active prefetch except when promoted for preview', async () => {
    const replies: Array<() => void> = [];
    vi.mocked(fetch).mockImplementation(
      () => new Promise((resolve) => replies.push(() => resolve(response(206)))),
    );
    extractMetadataMock.mockResolvedValue({ metadata: null });
    const first = loadThumbnail(entry(), 'background');
    const other = loadThumbnail(entry({ id: 77 }), 'background');
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    const preview = loadThumbnail(entry(), true);
    cancelBackgroundThumbnails();
    const states = vi.mocked(fetch).mock.calls.map(([, init]) => init?.signal?.aborted);
    expect(states).toEqual([false, true]);
    replies.forEach((resolve) => resolve());
    await Promise.all([first, other, preview]);
    expect(extractMetadataMock).toHaveBeenCalledOnce();
  });

  it('keeps a Google prefix in flight for playback after the tile leaves', async () => {
    const file = entry({ storageProvider: 'google_drive' });
    vi.mocked(driveApi.getExternalDownloadCredentials).mockResolvedValue({
      storage_provider: 'google_drive',
      external_file_id: 'shared',
      access_token: 'token',
    });
    let finish!: (r: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const controller = new AbortController();
    const tile = loadThumbnail(file, 'normal', controller.signal);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const player = readPrivateGooglePrefix(file, 128 * 1024);
    controller.abort();
    await tile;
    expect(vi.mocked(fetch).mock.calls[0]![1]!.signal!.aborted).toBe(false);
    finish(response(206));
    expect((await player).size).toBe(128 * 1024);
    expect(fetch).toHaveBeenCalledOnce();
    expect(extractMetadataMock).not.toHaveBeenCalled();
  });

  it('refreshes recency on cache hits and rejects a single oversize value', async () => {
    for (let id = 1; id <= 400; id++) setThumbnail(id, 'cached');
    await loadThumbnail(entry({ id: 1 }));
    setThumbnail(401, 'new');
    setThumbnail(402, 'a'.repeat(MAX_THUMBNAIL_CACHE_BYTES / 2 + 1));
    expect(thumbnails.value[1]).toBe('cached');
    expect(thumbnails.value[2]).toBeUndefined();
    expect(thumbnails.value[402]).toBeUndefined();
    expect(getThumbnailCacheStats().count).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('discards a late result after clearThumbnails', async () => {
    let resolveExtract!: (value: {
      metadata: string | null;
      dataOffset: number;
      expectedSize: number;
    }) => void;
    const pendingExtract = new Promise<{
      metadata: string | null;
      dataOffset: number;
      expectedSize: number;
    }>((resolve) => {
      resolveExtract = resolve;
    });
    vi.mocked(fetch).mockResolvedValue(response(206));
    extractMetadataMock.mockReturnValue(pendingExtract);

    const pending = loadThumbnail(entry());
    clearThumbnails();
    resolveExtract({
      metadata: JSON.stringify({ thumb: 'data:image/png;base64,late' }),
      dataOffset: 0,
      expectedSize: 0,
    });
    await pending;

    expect(thumbnails.value[42]).toBeUndefined();
  });

  it('uses Google Drive credentials and retries once after 401', async () => {
    const credentials = vi
      .spyOn(driveApi, 'getExternalDownloadCredentials')
      .mockResolvedValueOnce({
        storage_provider: 'google_drive',
        external_file_id: 'file id',
        access_token: 'first',
      })
      .mockResolvedValueOnce({
        storage_provider: 'google_drive',
        external_file_id: 'file id',
        access_token: 'second',
      });
    vi.mocked(fetch).mockResolvedValueOnce(response(401)).mockResolvedValueOnce(response(206));
    extractMetadataMock.mockResolvedValue({ metadata: null, dataOffset: 0, expectedSize: 0 });

    await loadThumbnail(entry({ storageProvider: 'google_drive' }));

    expect(credentials).toHaveBeenCalledTimes(2);
    expect(credentials).toHaveBeenLastCalledWith(42, expect.anything(), true);
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe(
      'https://www.googleapis.com/drive/v3/files/file%20id?alt=media',
    );
    expect(vi.mocked(fetch).mock.calls[0]?.[1]).toMatchObject({
      headers: { Authorization: 'Bearer first', Range: 'bytes=0-131071' },
    });
    expect(vi.mocked(fetch).mock.calls[1]?.[1]).toMatchObject({
      headers: { Authorization: 'Bearer second', Range: 'bytes=0-131071' },
    });
  });

  it.each([200, 403])(
    'rejects HTTP %i without reading the prefix or forcing refresh',
    async (status) => {
      const credentials = vi.spyOn(driveApi, 'getExternalDownloadCredentials').mockResolvedValue({
        storage_provider: 'google_drive',
        external_file_id: 'id',
        access_token: 'token',
      });
      const invalid = response(status);
      const read = vi.spyOn(invalid, 'blob');
      vi.mocked(fetch).mockResolvedValueOnce(invalid);
      await expect(
        readPrivateGooglePrefix(entry({ storageProvider: 'google_drive' }), 128 * 1024),
      ).rejects.toHaveProperty('status', status);
      expect(read).not.toHaveBeenCalled();
      expect(credentials).toHaveBeenCalledOnce();
    },
  );

  it('reuses cached Google credentials for subsequent loads', async () => {
    const credentials = vi.spyOn(driveApi, 'getExternalDownloadCredentials').mockResolvedValue({
      storage_provider: 'google_drive',
      external_file_id: 'cached',
      access_token: 'token',
    });
    vi.mocked(fetch).mockResolvedValue(response(206));
    extractMetadataMock.mockResolvedValue({ metadata: null, dataOffset: 0, expectedSize: 0 });

    await loadThumbnail(entry({ id: 7, storageProvider: 'google_drive' }));
    await loadThumbnail(entry({ id: 7, storageProvider: 'google_drive' }));

    expect(credentials).toHaveBeenCalledTimes(1);
  });

  it('shares the encrypted prefix and in-progress credential with the video path', async () => {
    const item = entry({ id: 7, storageProvider: 'google_drive' });
    const credentials = vi.spyOn(driveApi, 'getExternalDownloadCredentials').mockResolvedValue({
      storage_provider: 'google_drive',
      external_file_id: 'shared-prefix',
      access_token: 'token',
    });
    const encrypted = new Blob([new Uint8Array(128 * 1024)]);
    vi.mocked(fetch).mockResolvedValue(response(206, encrypted));
    extractMetadataMock.mockResolvedValue({ metadata: null, dataOffset: 0, expectedSize: 0 });

    const loading = loadThumbnail(item);
    const prefix = readPrivateGooglePrefix(item, 128 * 1024);
    await Promise.all([loading, privateGoogleSource(item.id)]);

    expect(await prefix).toBe(encrypted);
    expect(credentials).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    clearThumbnails();

    await readPrivateGooglePrefix(item, 128 * 1024);
    expect(credentials).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('clears cached Google credentials on clearThumbnails', async () => {
    const credentials = vi.spyOn(driveApi, 'getExternalDownloadCredentials').mockResolvedValue({
      storage_provider: 'google_drive',
      external_file_id: 'cached',
      access_token: 'token',
    });
    vi.mocked(fetch).mockResolvedValue(response(206));
    extractMetadataMock.mockResolvedValue({ metadata: null, dataOffset: 0, expectedSize: 0 });

    await loadThumbnail(entry({ id: 7, storageProvider: 'google_drive' }));
    clearThumbnails();
    await loadThumbnail(entry({ id: 7, storageProvider: 'google_drive' }));

    expect(credentials).toHaveBeenCalledTimes(2);
  });

  it('prioritizes an open preview while keeping four thumbnail requests in flight', async () => {
    let activeFetches = 0;
    let peakFetches = 0;
    const resolvers: Array<() => void> = [];
    vi.mocked(fetch).mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          activeFetches += 1;
          peakFetches = Math.max(peakFetches, activeFetches);
          resolvers.push(() => {
            activeFetches -= 1;
            resolve(response(206));
          });
        }),
    );
    extractMetadataMock.mockResolvedValue({ metadata: null, dataOffset: 0, expectedSize: 0 });

    const jobs = Array.from({ length: 10 }, (_, index) =>
      loadThumbnail(entry({ id: 100 + index })),
    );

    await vi.waitFor(() => expect(resolvers).toHaveLength(4));
    expect(peakFetches).toBe(4);

    const focused = loadThumbnail(entry({ id: 109 }), true);
    resolvers.shift()!();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(5));
    expect(vi.mocked(fetch).mock.calls[4]?.[0]).toBe('/backend/files/109/download');

    let done = false;
    const allJobs = Promise.all([...jobs, focused]).then(() => {
      done = true;
    });
    while (!done) {
      const next = resolvers.shift();
      if (next) next();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await allJobs;
    expect(peakFetches).toBe(4);
    expect(fetch).toHaveBeenCalledTimes(10);
  });

  it('evicts the least-recently-used thumbnails when exceeding 400 cached entries', () => {
    for (let id = 1; id <= 400; id += 1) {
      setThumbnail(id, `data:image/png;base64,${id}`);
    }
    // Refresh entry 1 so entry 2 becomes oldest.
    setThumbnail(1, 'data:image/png;base64,refreshed');
    setThumbnail(401, 'data:image/png;base64,401');

    expect(Object.keys(thumbnails.value)).toHaveLength(400);
    expect(thumbnails.value[1]).toBe('data:image/png;base64,refreshed');
    expect(thumbnails.value[2]).toBeUndefined();
    expect(thumbnails.value[401]).toBe('data:image/png;base64,401');
  });

  it('evicts the least-recently-used thumbnails when exceeding MAX_THUMBNAIL_CACHE_BYTES and reports stats', () => {
    const chunk = 'a'.repeat(4_500_000); // ~9 MB in UTF-16 per thumbnail
    setThumbnail(1, `data:image/png;base64,${chunk}`);
    setThumbnail(2, `data:image/png;base64,${chunk}`);
    expect(isThumbnailCacheFull()).toBe(false);

    // Refresh entry 1 so entry 2 is evicted once total bytes exceed 24 MiB.
    setThumbnail(1, `data:image/png;base64,${chunk}`);
    setThumbnail(3, `data:image/png;base64,${chunk}`);

    const stats = getThumbnailCacheStats();
    expect(stats.bytes).toBeLessThanOrEqual(MAX_THUMBNAIL_CACHE_BYTES);
    expect(thumbnails.value[1]).toBeDefined();
    expect(thumbnails.value[2]).toBeUndefined();
    expect(thumbnails.value[3]).toBeDefined();
    expect(stats.count).toBe(2);

    clearThumbnails();
    expect(getThumbnailCacheStats().bytes).toBe(0);
    expect(getThumbnailCacheStats().count).toBe(0);
  });

  it('orders queue as high > normal > background and promotes queued background jobs', async () => {
    const resolvers: Array<() => void> = [];
    vi.mocked(fetch).mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(() => resolve(response(206)));
        }),
    );
    extractMetadataMock.mockResolvedValue({ metadata: null, dataOffset: 0, expectedSize: 0 });

    // Fill the 4 active slots first.
    const active = [1, 2, 3, 4].map((id) => loadThumbnail(entry({ id })));
    await vi.waitFor(() => expect(resolvers).toHaveLength(4));

    const bgFirst = loadThumbnail(entry({ id: 201 }), 'background');
    const bgToPromote = loadThumbnail(entry({ id: 202 }), 'background');
    const normalJob = loadThumbnail(entry({ id: 203 }), 'normal');
    const highJob = loadThumbnail(entry({ id: 204 }), 'high');

    // Promote 202 from background to normal: it should still stay behind high (204) and already-queued normal (203).
    const promoted = loadThumbnail(entry({ id: 202 }), 'normal');

    let done = false;
    const all = Promise.all([...active, bgFirst, bgToPromote, normalJob, highJob, promoted]).then(
      () => {
        done = true;
      },
    );
    while (!done) {
      const next = resolvers.shift();
      if (next) next();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await all;

    const queuedUrls = vi
      .mocked(fetch)
      .mock.calls.slice(4)
      .map((call) => call[0]);
    expect(queuedUrls).toEqual([
      '/backend/files/204/download',
      '/backend/files/203/download',
      '/backend/files/202/download',
      '/backend/files/201/download',
    ]);
  });

  it('cancelBackgroundThumbnails drops queued background jobs without cancelling normal/high jobs', async () => {
    const resolvers: Array<() => void> = [];
    vi.mocked(fetch).mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(() => resolve(response(206)));
        }),
    );
    extractMetadataMock.mockResolvedValue({ metadata: null, dataOffset: 0, expectedSize: 0 });

    const active = [1, 2, 3, 4].map((id) => loadThumbnail(entry({ id })));
    await vi.waitFor(() => expect(resolvers).toHaveLength(4));

    const bgJob = loadThumbnail(entry({ id: 301 }), 'background');
    const normalJob = loadThumbnail(entry({ id: 302 }), 'normal');

    cancelBackgroundThumbnails();
    await bgJob;

    let done = false;
    const rest = Promise.all([...active, normalJob]).then(() => {
      done = true;
    });
    while (!done) {
      const next = resolvers.shift();
      if (next) next();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await rest;

    const urls = vi.mocked(fetch).mock.calls.map((call) => call[0]);
    expect(urls).toContain('/backend/files/302/download');
    expect(urls).not.toContain('/backend/files/301/download');
  });
});
