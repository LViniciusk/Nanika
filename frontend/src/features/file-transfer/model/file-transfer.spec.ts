import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import _sodium from 'libsodium-wrappers-sumo';
import { unzipSync } from 'fflate';
import { authSession } from '@/entities/session/api/auth-session';
import { ApiError } from '@/shared/api/api-client';
import { appConfig } from '@/shared/config/app-config';
import {
  driveFileDigest,
  parseDriveFileSecret,
  wrapDriveFileSecret,
} from '@/shared/crypto/drive-file-secret';
import {
  decryptFile,
  encryptFileParts,
  generateBaseNonce,
  calculateEncryptedSize,
} from '@/shared/crypto/kasumi-crypto';
import {
  clearFdkCache,
  cancelPendingUpload,
  decryptEntry,
  downloadEntry,
  downloadFolder,
  downloadSelection,
  generateThumbnail,
  resumeUploadFile,
  uploadFile,
  type PendingUploadInfo,
} from './file-transfer';
import { driveApi } from '@/entities/drive-entry/api/drive-api';
import { videoTranscoder } from '@/entities/drive-entry/lib/video-transcoder';
import { frameUploadChunks } from './upload-stream-framer';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';

const vaultMock = vi.hoisted(() => ({
  isUnlocked: { value: false },
  decryptMetadataName: vi.fn(),
  encryptMetadataName: vi.fn(),
}));

vi.mock('@/entities/vault/model/vault-session', () => ({ vaultSession: vaultMock }));

vi.mock('./upload-stream-framer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./upload-stream-framer')>();
  return { ...actual, frameUploadChunks: vi.fn(actual.frameUploadChunks) };
});

if (typeof Blob !== 'undefined' && typeof Blob.prototype.arrayBuffer !== 'function') {
  Blob.prototype.arrayBuffer = function arrayBuffer(this: Blob): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(this);
    });
  };
}

const fdk = new Uint8Array(32).fill(9);
const placeholderDigest = btoa(String.fromCharCode(...new Uint8Array(32)));
const content = new Uint8Array([10, 20, 30, 40, 50, 60]);
const CHUNK = 4 * 1024 * 1024;
const SMALL_ENCRYPTED_SIZE = calculateEncryptedSize(10);
const UPLOAD_RECOVERY_ENVELOPE = JSON.stringify({
  fdk: 'encrypted-name',
  name: 'encrypted-name',
});
const SMALL_UPLOAD_SIZE = calculateEncryptedSize(10, undefined, UPLOAD_RECOVERY_ENVELOPE);
const PENDING_RECOVERY_ENVELOPE = JSON.stringify({
  fdk: 'wrapped-fdk',
  name: 'encrypted-name',
});
const SMALL_PENDING_SIZE = calculateEncryptedSize(10, undefined, PENDING_RECOVERY_ENVELOPE);
const uploadApiUrl = 'https://uploads.example.test/backend';

function textFile(size = 10, name = 'nota.txt'): File {
  return new File([new Uint8Array(size)], name, { type: 'text/plain' });
}

async function encryptedContainer(
  plaintext: Uint8Array,
  options: { metadata?: string } = {},
): Promise<Uint8Array> {
  const parts: Blob[] = [];
  for await (const part of encryptFileParts(
    new File([plaintext as BlobPart], 'arquivo.bin'),
    fdk,
    generateBaseNonce(),
    options.metadata,
  )) {
    parts.push(part);
  }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

function driveEntry(overrides: Partial<DriveEntry> = {}): DriveEntry {
  return {
    id: 7,
    kind: 'file',
    encryptedName: 'enc',
    decryptedName: 'arquivo.bin',
    parentId: null,
    sizeBytes: calculateEncryptedSize(content.length),
    encryptedFdk: 'wrapped-fdk',
    ...overrides,
  };
}

function mockRangeFetch(bytes: Uint8Array) {
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    const range = (init.headers as Record<string, string>).Range ?? 'bytes=0-0';
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    const start = Number(match?.[1] ?? 0);
    const end = Math.min(Number(match?.[2] ?? bytes.length - 1), bytes.length - 1);
    return {
      ok: true,
      status: 206,
      headers: new Headers({ 'Content-Length': String(bytes.slice(start, end + 1).length) }),
      blob: async () => new Blob([bytes.slice(start, end + 1)]),
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function mockUploadFrames(...sizes: number[]): void {
  vi.mocked(frameUploadChunks).mockImplementation(async function* () {
    let index = 0;
    for (const size of sizes) {
      yield { index, blob: new Blob([new Uint8Array(size)]) };
      index += 1;
    }
  });
}

function fetchResponse(
  status: number,
  options: { range?: string | null; body?: unknown } = {},
): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => (name.toLowerCase() === 'range' ? (options.range ?? null) : null),
    },
    json: async () => options.body,
    blob: async () => new Blob([]),
    text: async () => '',
  } as unknown as Response;
}

function stubObjectUrls(url = 'blob:source') {
  const create = vi.fn((_blob: Blob) => url);
  const revoke = vi.fn();
  Object.defineProperty(URL, 'createObjectURL', {
    value: create,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    value: revoke,
    configurable: true,
    writable: true,
  });
  return { create, revoke };
}

type ClientMock = {
  post: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  put: ReturnType<typeof vi.fn>;
  request: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
};

function installClient(
  handler: (path: string, body?: unknown, options?: unknown) => unknown,
): ClientMock {
  const client: ClientMock = {
    post: vi.fn(handler),
    get: vi.fn(),
    put: vi.fn(),
    request: vi.fn(),
    delete: vi.fn(),
  };
  vi.spyOn(authSession, 'getApiClient').mockReturnValue(client as never);
  return client;
}

function localUploadClient(fileId = 5): ClientMock {
  return installClient((path) => (path === '/files' ? { file_id: fileId } : undefined));
}

function googleUploadClient(sessions: unknown[]): ClientMock {
  return installClient((path) => {
    if (path === '/files') return { file_id: 5 };
    if (path === '/files/5/external-upload-session') return sessions.shift();
    return undefined;
  });
}

function pendingLocal(overrides: Partial<PendingUploadInfo> = {}): PendingUploadInfo {
  const sizeBytes = SMALL_PENDING_SIZE;
  return {
    id: 42,
    folder_id: null,
    encrypted_name: 'encrypted-name',
    size_bytes: sizeBytes,
    total_chunks: 1,
    encrypted_fdk: 'wrapped-fdk',
    uploaded_chunks_count: 0,
    storage_provider: 'local',
    external_storage_id: null,
    ...overrides,
  };
}

describe('file-transfer', () => {
  beforeEach(async () => {
    appConfig.uploadApiUrl = uploadApiUrl;
    await _sodium.ready;
    clearFdkCache();
    vi.spyOn(authSession, 'getToken').mockReturnValue('token');
    vaultMock.isUnlocked.value = true;
    vaultMock.decryptMetadataName.mockResolvedValue(wrapDriveFileSecret(fdk, placeholderDigest));
    vaultMock.encryptMetadataName.mockResolvedValue('encrypted-name');
    mockUploadFrames(10, SMALL_ENCRYPTED_SIZE - 10);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('decryptEntry', () => {
    let encryptedBytes: Uint8Array;

    beforeEach(async () => {
      encryptedBytes = await encryptedContainer(content);
    });

    it('downloads ranges and decrypts the file with its FDK', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: RequestInit) => {
          const range = (init.headers as Record<string, string>).Range ?? 'bytes=0-0';
          const match = /^bytes=(\d+)-(\d+)$/.exec(range);
          const start = Number(match?.[1] ?? 0);
          const end = Number(match?.[2] ?? encryptedBytes.length - 1);
          const slice = encryptedBytes.slice(start, end + 1);
          return {
            ok: true,
            status: 206,
            headers: new Headers({ 'Content-Length': String(slice.length) }),
            blob: async () => new Blob([slice]),
          } as unknown as Response;
        }),
      );

      const entry = driveEntry({ sizeBytes: encryptedBytes.length });

      const progress = vi.fn();
      const blob = await decryptEntry(entry, progress);

      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(content);
      expect(progress).toHaveBeenCalledWith({
        loaded: encryptedBytes.length,
        total: encryptedBytes.length,
      });
      expect(fetch).toHaveBeenCalledWith(
        '/backend/files/7/download',
        expect.objectContaining({ credentials: 'include' }),
      );
    });

    it('downloads Google Drive ranges directly with the external token', async () => {
      vi.spyOn(driveApi, 'getExternalDownloadCredentials').mockResolvedValue({
        storage_provider: 'google_drive',
        external_file_id: 'external-1',
        access_token: 'google-token',
      });
      const requests: Array<{ url: string; auth: string | null; range: string | null }> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init: RequestInit) => {
          const headers = init.headers as Record<string, string>;
          requests.push({
            url,
            auth: headers.Authorization ?? null,
            range: headers.Range ?? null,
          });
          const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range ?? '');
          const start = Number(match?.[1] ?? 0);
          const end = Number(match?.[2] ?? encryptedBytes.length - 1);
          return {
            ok: true,
            status: 206,
            headers: new Headers({
              'Content-Length': String(encryptedBytes.slice(start, end + 1).length),
            }),
            blob: async () => new Blob([encryptedBytes.slice(start, end + 1)]),
          } as unknown as Response;
        }),
      );

      const entry = driveEntry({
        id: 9,
        sizeBytes: encryptedBytes.length,
        storageProvider: 'google_drive',
      });

      const blob = await decryptEntry(entry);
      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(content);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests[0]!.url).toContain(
        'https://www.googleapis.com/drive/v3/files/external-1?alt=media',
      );
      expect(requests[0]!.auth).toBe('Bearer google-token');
      expect(requests[0]!.range).toBe(`bytes=0-${encryptedBytes.length - 1}`);
    });

    it('rejects files without an FDK', async () => {
      const entry = driveEntry({
        id: 8,
        sizeBytes: encryptedBytes.length,
        encryptedFdk: undefined,
      });

      await expect(decryptEntry(entry)).rejects.toThrow(/FDK/i);
    });

    it('refreshes Google credentials once after a 401 and retries the range', async () => {
      const credentials = vi
        .spyOn(driveApi, 'getExternalDownloadCredentials')
        .mockResolvedValueOnce({
          storage_provider: 'google_drive',
          external_file_id: 'external-1',
          access_token: 'first-token',
        })
        .mockResolvedValueOnce({
          storage_provider: 'google_drive',
          external_file_id: 'external-1',
          access_token: 'second-token',
        });
      let call = 0;
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        call += 1;
        if (call === 1) {
          return { ok: false, status: 401, blob: async () => new Blob([]) } as unknown as Response;
        }
        const range = (init.headers as Record<string, string>).Range ?? '';
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        const start = Number(match?.[1] ?? 0);
        const end = Number(match?.[2] ?? encryptedBytes.length - 1);
        return {
          ok: true,
          status: 206,
          headers: new Headers({
            'Content-Length': String(encryptedBytes.slice(start, end + 1).length),
          }),
          blob: async () => new Blob([encryptedBytes.slice(start, end + 1)]),
        } as unknown as Response;
      });
      vi.stubGlobal('fetch', fetchMock);

      const blob = await decryptEntry(
        driveEntry({ sizeBytes: encryptedBytes.length, storageProvider: 'google_drive' }),
      );

      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(content);
      expect(credentials).toHaveBeenCalledTimes(2);
      expect(credentials).toHaveBeenLastCalledWith(7, expect.any(AbortSignal), true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
        headers: { Authorization: 'Bearer second-token' },
      });
    });

    it('does not refresh credentials for a non-auth Google range error', async () => {
      const credentials = vi.spyOn(driveApi, 'getExternalDownloadCredentials').mockResolvedValue({
        storage_provider: 'google_drive',
        external_file_id: 'external-1',
        access_token: 'google-token',
      });
      const fetchMock = vi.fn(async () => {
        return { ok: false, status: 500, blob: async () => new Blob([]) } as unknown as Response;
      });
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        decryptEntry(
          driveEntry({ sizeBytes: encryptedBytes.length, storageProvider: 'google_drive' }),
        ),
      ).rejects.toThrow('HTTP 500');

      expect(credentials).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('rejects a local range HTTP error', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: false, status: 503 }) as unknown as Response),
      );

      await expect(decryptEntry(driveEntry({ sizeBytes: encryptedBytes.length }))).rejects.toThrow(
        'HTTP 503',
      );
    });

    it('honors a pre-aborted transfer signal before fetching ranges', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const controller = new AbortController();
      controller.abort();

      await expect(
        decryptEntry(driveEntry({ sizeBytes: encryptedBytes.length }), undefined, {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('decrypts the authenticated empty file from a single range request', async () => {
      const emptyEncrypted = await encryptedContainer(new Uint8Array(0));
      const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => {
        return {
          ok: true,
          status: 206,
          headers: new Headers({ 'Content-Length': String(emptyEncrypted.length) }),
          blob: async () => new Blob([emptyEncrypted as BlobPart]),
        } as unknown as Response;
      });
      vi.stubGlobal('fetch', fetchMock);

      const blob = await decryptEntry(driveEntry({ sizeBytes: emptyEncrypted.byteLength }));

      expect(blob.size).toBe(0);
      expect(fetchMock).toHaveBeenCalledWith(
        '/backend/files/7/download',
        expect.objectContaining({
          headers: { Range: 'bytes=0-59', Authorization: 'Bearer token' },
        }),
      );
    });

    it('downloads files larger than one range in multiple requests', async () => {
      const largeContent = new Uint8Array(CHUNK + 2048).fill(3);
      const largeEncrypted = await encryptedContainer(largeContent);
      const ranges: string[] = [];
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const range = (init.headers as Record<string, string>).Range ?? '';
        ranges.push(range);
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        const start = Number(match?.[1] ?? 0);
        const end = Number(match?.[2] ?? largeEncrypted.length - 1);
        return {
          ok: true,
          status: 206,
          headers: new Headers({
            'Content-Length': String(largeEncrypted.slice(start, end + 1).length),
          }),
          blob: async () => new Blob([largeEncrypted.slice(start, end + 1)]),
        } as unknown as Response;
      });
      vi.stubGlobal('fetch', fetchMock);
      const progress = vi.fn();

      const blob = await decryptEntry(driveEntry({ sizeBytes: largeEncrypted.length }), progress);

      expect(blob.size).toBe(largeContent.length);
      expect(new Uint8Array(await blob.arrayBuffer())).toHaveLength(largeContent.length);
      expect(ranges).toHaveLength(2);
      expect(ranges[0]).toBe(`bytes=0-${CHUNK - 1}`);
      expect(ranges[1]).toBe(`bytes=${CHUNK}-${largeEncrypted.length - 1}`);
      expect(progress).toHaveBeenCalledTimes(2);
      expect(progress).toHaveBeenLastCalledWith({
        loaded: largeEncrypted.length,
        total: largeEncrypted.length,
      });
    });

    it('propagates a decryption failure with the wrong FDK', async () => {
      vi.mocked(vaultMock.decryptMetadataName).mockResolvedValueOnce(
        wrapDriveFileSecret(new Uint8Array(32).fill(1), placeholderDigest),
      );
      mockRangeFetch(encryptedBytes);

      await expect(decryptEntry(driveEntry({ sizeBytes: encryptedBytes.length }))).rejects.toThrow(
        /Failed to authenticate or decrypt Drive metadata/i,
      );
    });

    it('reuses cached FDK across transfers until clearFdkCache is called', async () => {
      mockRangeFetch(encryptedBytes);
      const entry = driveEntry({
        id: 77,
        encryptedFdk: 'cached-fdk',
        sizeBytes: encryptedBytes.length,
      });
      vaultMock.decryptMetadataName.mockClear();

      await decryptEntry(entry);
      await decryptEntry(entry);
      expect(vaultMock.decryptMetadataName).toHaveBeenCalledTimes(1);

      clearFdkCache();
      await decryptEntry(entry);
      expect(vaultMock.decryptMetadataName).toHaveBeenCalledTimes(2);
    });
  });

  describe('generateThumbnail', () => {
    function stubBitmap(width: number, height: number) {
      const bitmap = { width, height, close: vi.fn() };
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async () => bitmap),
      );
      return bitmap;
    }

    function stubCanvas(
      options: { context?: boolean; dataUrl?: () => string; throwing?: boolean } = {},
    ) {
      let canvas: HTMLCanvasElement | null = null;
      const originalCreateElement = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
        const element = originalCreateElement(tag);
        if (tag === 'canvas') canvas = element as HTMLCanvasElement;
        return element;
      });
      const drawImage = vi.fn();
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
        options.context === false ? null : ({ drawImage } as unknown as CanvasRenderingContext2D),
      );
      const toDataURL = vi
        .spyOn(HTMLCanvasElement.prototype, 'toDataURL')
        .mockImplementation(() => {
          if (options.throwing) throw new Error('encode failed');
          return options.dataUrl ? options.dataUrl() : 'data:image/webp;base64,thumb';
        });
      return { canvas: () => canvas, drawImage, toDataURL };
    }

    function stubImage(options: { width?: number; height?: number; fail?: boolean } = {}) {
      class MockImage {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        naturalWidth = options.width ?? 200;
        naturalHeight = options.height ?? 100;
        width = 0;
        height = 0;
        set src(_value: string) {
          queueMicrotask(() => (options.fail ? this.onerror?.() : this.onload?.()));
        }
      }
      vi.stubGlobal('Image', MockImage);
    }

    it('returns null for unsupported file types without touching browser URLs', async () => {
      const urls = stubObjectUrls();

      await expect(
        generateThumbnail(new File([new Uint8Array(1)], 'nota.txt', { type: 'text/plain' })),
      ).resolves.toBeNull();
      expect(urls.create).not.toHaveBeenCalled();
    });

    it('renders image bitmaps scaled down to the maximum dimension', async () => {
      const bitmap = stubBitmap(2560, 1280);
      const canvas = stubCanvas();
      const urls = stubObjectUrls();

      const dataUrl = await generateThumbnail(
        new File([new Uint8Array(1)], 'foto.png', { type: 'image/png' }),
      );

      expect(dataUrl).toBe('data:image/webp;base64,thumb');
      expect(bitmap.close).toHaveBeenCalledOnce();
      expect(canvas.canvas()?.width).toBe(480);
      expect(canvas.canvas()?.height).toBe(240);
      expect(canvas.drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 480, 240);
      expect(urls.create).not.toHaveBeenCalled();
    });

    it('does not upscale small image bitmaps', async () => {
      stubBitmap(100, 50);
      const canvas = stubCanvas();

      await generateThumbnail(new File([new Uint8Array(1)], 'icone.png', { type: 'image/png' }));

      expect(canvas.canvas()?.width).toBe(100);
      expect(canvas.canvas()?.height).toBe(50);
      expect(canvas.drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 100, 50);
    });

    it('falls back to an <img> element when createImageBitmap fails', async () => {
      vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error('unsupported')));
      stubImage({ width: 3000, height: 1000 });
      const canvas = stubCanvas();
      const urls = stubObjectUrls('blob:image');

      const dataUrl = await generateThumbnail(
        new File([new Uint8Array(1)], 'foto.png', { type: 'image/png' }),
      );

      expect(dataUrl).toBe('data:image/webp;base64,thumb');
      expect(urls.create).toHaveBeenCalledOnce();
      expect(urls.revoke).toHaveBeenCalledWith('blob:image');
      expect(canvas.canvas()?.width).toBe(480);
      expect(canvas.canvas()?.height).toBe(160);
    });

    it('returns null and revokes the URL when the fallback image fails to load', async () => {
      vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error('unsupported')));
      stubImage({ fail: true });
      const canvas = stubCanvas();
      const urls = stubObjectUrls('blob:broken');

      await expect(
        generateThumbnail(new File([new Uint8Array(1)], 'foto.png', { type: 'image/png' })),
      ).resolves.toBeNull();
      expect(urls.revoke).toHaveBeenCalledWith('blob:broken');
      expect(canvas.drawImage).not.toHaveBeenCalled();
    });

    it('returns null when the canvas has no 2D context', async () => {
      const bitmap = stubBitmap(100, 100);
      stubCanvas({ context: false });

      await expect(
        generateThumbnail(new File([new Uint8Array(1)], 'foto.png', { type: 'image/png' })),
      ).resolves.toBeNull();
      expect(bitmap.close).toHaveBeenCalledOnce();
    });

    it('returns null when canvas encoding throws', async () => {
      stubBitmap(100, 100);
      stubCanvas({ throwing: true });

      await expect(
        generateThumbnail(new File([new Uint8Array(1)], 'foto.png', { type: 'image/png' })),
      ).resolves.toBeNull();
    });

    it('returns null for sources without dimensions', async () => {
      const bitmap = stubBitmap(0, 0);
      const canvas = stubCanvas();

      await expect(
        generateThumbnail(new File([new Uint8Array(1)], 'foto.png', { type: 'image/png' })),
      ).resolves.toBeNull();
      expect(canvas.drawImage).not.toHaveBeenCalled();
      expect(bitmap.close).toHaveBeenCalledOnce();
    });

    function stubVideo(video: Record<string, unknown>) {
      let canvas: HTMLCanvasElement | null = null;
      const originalCreateElement = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
        if (tag === 'video') return video as unknown as HTMLVideoElement;
        const element = originalCreateElement(tag);
        if (tag === 'canvas') canvas = element as HTMLCanvasElement;
        return element;
      });
      const drawImage = vi.fn();
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
        drawImage,
      } as unknown as CanvasRenderingContext2D);
      vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(
        'data:image/webp;base64,video',
      );
      return { canvas: () => canvas, drawImage };
    }

    it('captures a video frame after loadeddata and seeked', async () => {
      const video: Record<string, unknown> = {
        muted: false,
        playsInline: false,
        preload: '',
        duration: 10,
        currentTime: 5,
        videoWidth: 320,
        videoHeight: 180,
        onloadeddata: null,
        onseeked: null,
        onerror: null,
      };
      const canvas = stubVideo(video);
      const urls = stubObjectUrls('blob:video');

      const pending = generateThumbnail(
        new File([new Uint8Array(1)], 'clipe.mp4', { type: 'video/mp4' }),
      );
      (video.onloadeddata as () => void)();
      expect(video.currentTime).toBe(0.1);
      (video.onseeked as () => void)();

      await expect(pending).resolves.toBe('data:image/webp;base64,video');
      expect(canvas.canvas()?.width).toBe(320);
      expect(canvas.canvas()?.height).toBe(180);
      expect(urls.revoke).toHaveBeenCalledWith('blob:video');
    });

    it('seeks to zero for zero-duration videos', async () => {
      const video: Record<string, unknown> = {
        muted: false,
        playsInline: false,
        preload: '',
        duration: 0,
        currentTime: 5,
        videoWidth: 10,
        videoHeight: 10,
        onloadeddata: null,
        onseeked: null,
        onerror: null,
      };
      stubVideo(video);
      stubObjectUrls('blob:video');

      const pending = generateThumbnail(
        new File([new Uint8Array(1)], 'clipe.mp4', { type: 'video/mp4' }),
      );
      (video.onloadeddata as () => void)();
      expect(video.currentTime).toBe(0);
      (video.onseeked as () => void)();

      await expect(pending).resolves.toBe('data:image/webp;base64,video');
    });

    it('returns null when the video element errors', async () => {
      const video: Record<string, unknown> = {
        muted: false,
        playsInline: false,
        preload: '',
        duration: 10,
        currentTime: 0,
        videoWidth: 0,
        videoHeight: 0,
        onloadeddata: null,
        onseeked: null,
        onerror: null,
      };
      stubVideo(video);
      const urls = stubObjectUrls('blob:bad-video');

      const pending = generateThumbnail(
        new File([new Uint8Array(1)], 'clipe.mp4', { type: 'video/mp4' }),
      );
      (video.onerror as () => void)();

      await expect(pending).resolves.toBeNull();
      expect(urls.revoke).toHaveBeenCalledWith('blob:bad-video');
    });

    it('returns null when seeking a video throws', async () => {
      const video: Record<string, unknown> = {
        muted: false,
        playsInline: false,
        preload: '',
        duration: 10,
        videoWidth: 10,
        videoHeight: 10,
        onloadeddata: null,
        onseeked: null,
        onerror: null,
      };
      Object.defineProperty(video, 'currentTime', {
        get: () => 0,
        set: () => {
          throw new Error('seek failed');
        },
      });
      stubVideo(video);
      const urls = stubObjectUrls('blob:video');

      const pending = generateThumbnail(
        new File([new Uint8Array(1)], 'clipe.mp4', { type: 'video/mp4' }),
      );
      (video.onloadeddata as () => void)();

      await expect(pending).resolves.toBeNull();
      expect(urls.revoke).toHaveBeenCalledWith('blob:video');
      // Late media events must not resolve the promise twice.
      (video.onseeked as (() => void) | null)?.();
    });

    it('returns null for videos without decoded dimensions', async () => {
      const video: Record<string, unknown> = {
        muted: false,
        playsInline: false,
        preload: '',
        duration: 10,
        currentTime: 0,
        videoWidth: 0,
        videoHeight: 0,
        onloadeddata: null,
        onseeked: null,
        onerror: null,
      };
      const canvas = stubVideo(video);
      stubObjectUrls('blob:video');

      const pending = generateThumbnail(
        new File([new Uint8Array(1)], 'clipe.mp4', { type: 'video/mp4' }),
      );
      (video.onloadeddata as () => void)();
      (video.onseeked as () => void)();

      await expect(pending).resolves.toBeNull();
      expect(canvas.drawImage).not.toHaveBeenCalled();
    });
  });

  describe('downloadEntry', () => {
    let encryptedBytes: Uint8Array;

    beforeEach(async () => {
      encryptedBytes = await encryptedContainer(content);
    });

    function stubAnchor(click?: () => void) {
      const anchor = {
        href: '',
        download: '',
        click: vi.fn(click),
        remove: vi.fn(),
      };
      vi.spyOn(document, 'createElement').mockReturnValue(anchor as unknown as HTMLAnchorElement);
      const append = vi
        .spyOn(document.body, 'appendChild')
        .mockImplementation(() => anchor as unknown as Node);
      return { anchor, append };
    }

    it('creates, clicks, removes and revokes the download anchor', async () => {
      mockRangeFetch(encryptedBytes);
      const { anchor, append } = stubAnchor();
      const { create, revoke } = stubObjectUrls('blob:download');
      const progress = vi.fn();

      await downloadEntry(driveEntry({ sizeBytes: encryptedBytes.length }), progress);

      expect(create).toHaveBeenCalledWith(expect.any(Blob));
      expect(anchor.href).toBe('blob:download');
      expect(anchor.download).toBe('arquivo.bin');
      expect(append).toHaveBeenCalledWith(anchor);
      expect(anchor.click).toHaveBeenCalledOnce();
      expect(anchor.remove).toHaveBeenCalledOnce();
      expect(revoke).toHaveBeenCalledWith('blob:download');
      expect(progress).toHaveBeenCalledOnce();
    });

    it('keeps accent and emoji in the browser download name', async () => {
      mockRangeFetch(encryptedBytes);
      const { anchor } = stubAnchor();
      stubObjectUrls();

      await downloadEntry(
        driveEntry({
          sizeBytes: encryptedBytes.length,
          decryptedName: 'qa23-ação-😀.txt',
        }),
      );

      expect(anchor.download).toBe('qa23-ação-😀.txt');
    });

    it('creates a valid ZIP of a folder including nested files and empty directories', async () => {
      mockRangeFetch(encryptedBytes);
      const { anchor } = stubAnchor();
      const { create } = stubObjectUrls();
      const folder = driveEntry({
        id: 401,
        kind: 'folder',
        decryptedName: 'qa23-ZIP-ação-😀',
        sizeBytes: 0,
      });
      const nested = driveEntry({
        id: 402,
        kind: 'folder',
        parentId: 401,
        decryptedName: 'qa23-sub-😀',
        sizeBytes: 0,
      });
      const empty = driveEntry({
        id: 403,
        kind: 'folder',
        parentId: 401,
        decryptedName: '..',
        sizeBytes: 0,
      });
      const file = driveEntry({
        parentId: 402,
        decryptedName: 'qa23-imp-😀.txt',
        sizeBytes: encryptedBytes.length,
      });
      vaultMock.isUnlocked.value = true;
      try {
        await downloadFolder(folder, [
          folder,
          nested,
          empty,
          file,
          { ...file, id: 999, isHidden: true },
        ]);
      } finally {
        vaultMock.isUnlocked.value = false;
      }

      const archive = create.mock.calls[0]![0] as Blob;
      const bytes = await archive.arrayBuffer();
      const unzipped = unzipSync(new Uint8Array(bytes));
      expect(anchor.download).toBe('qa23-ZIP-ação-😀.zip');
      expect(Object.keys(unzipped).sort()).toEqual([
        'qa23-ZIP-ação-😀/',
        'qa23-ZIP-ação-😀/pasta/',
        'qa23-ZIP-ação-😀/qa23-sub-😀/',
        'qa23-ZIP-ação-😀/qa23-sub-😀/qa23-imp-😀.txt',
      ]);
      expect(Array.from(unzipped['qa23-ZIP-ação-😀/qa23-sub-😀/qa23-imp-😀.txt']!)).toEqual(
        Array.from(content),
      );

      const headers = new DataView(bytes);
      const endOfCentralDirectory = bytes.byteLength - 22;
      expect(headers.getUint32(endOfCentralDirectory, true)).toBe(0x06054b50);
      const entryCount = headers.getUint16(endOfCentralDirectory + 10, true);
      expect(entryCount).toBe(4);
      let offset = headers.getUint32(endOfCentralDirectory + 16, true);
      for (let index = 0; index < entryCount; index++) {
        expect(headers.getUint32(offset, true)).toBe(0x02014b50);
        expect(headers.getUint8(offset + 5)).toBe(3); // Unix creator for Info-ZIP
        const mode = headers.getUint16(offset + 40, true);
        const nameLength = headers.getUint16(offset + 28, true);
        const isDirectory = headers.getUint8(offset + 45 + nameLength) === 47;
        expect(mode).toBe(isDirectory ? 0o40755 : 0o100644);
        expect(headers.getUint16(offset + 8, true) & 0x0800).toBe(0x0800); // UTF-8
        offset +=
          46 +
          headers.getUint16(offset + 28, true) +
          headers.getUint16(offset + 30, true) +
          headers.getUint16(offset + 32, true);
      }
    });

    it('keeps the ZIP extension within the filename byte limit', async () => {
      vaultMock.isUnlocked.value = true;
      const { anchor } = stubAnchor();
      stubObjectUrls();
      const folder = driveEntry({
        id: 401,
        kind: 'folder',
        decryptedName: 'ç'.repeat(255),
        sizeBytes: 0,
      });
      await downloadFolder(folder, [folder]);
      expect(anchor.download).toMatch(/^ç+\.zip$/);
      expect(new TextEncoder().encode(anchor.download).length).toBeLessThanOrEqual(255);
    });

    it('downloads the selected files and folders once in one ZIP', async () => {
      mockRangeFetch(encryptedBytes);
      const { anchor } = stubAnchor();
      const { create } = stubObjectUrls();
      const folder = driveEntry({
        id: 401,
        kind: 'folder',
        decryptedName: 'Pasta',
        parentId: null,
        sizeBytes: 0,
      });
      const child = driveEntry({
        parentId: folder.id,
        decryptedName: 'ação.txt',
        sizeBytes: encryptedBytes.length,
      });
      const video = driveEntry({
        id: 900,
        decryptedName: 'clip.mp4',
        sizeBytes: encryptedBytes.length,
      });
      vaultMock.isUnlocked.value = true;
      try {
        await downloadSelection([folder, child, video], [folder, child, video]);
      } finally {
        vaultMock.isUnlocked.value = false;
      }

      const archive = create.mock.calls[0]![0] as Blob;
      const unzipped = unzipSync(new Uint8Array(await archive.arrayBuffer()));
      expect(anchor.download).toBe('Seleção.zip');
      expect(anchor.click).toHaveBeenCalledOnce();
      expect(Object.keys(unzipped).sort()).toEqual(['Pasta/', 'Pasta/ação.txt', 'clip.mp4']);
    });

    it('sanitizes reserved Windows names inside a ZIP and keeps file bytes', async () => {
      mockRangeFetch(encryptedBytes);
      const { anchor } = stubAnchor();
      const { create } = stubObjectUrls();
      const folder = driveEntry({ id: 401, kind: 'folder', decryptedName: 'CON', sizeBytes: 0 });
      const child = driveEntry({
        decryptedName: 'PRN.txt',
        parentId: folder.id,
        sizeBytes: encryptedBytes.length,
      });
      const direct = driveEntry({
        id: 900,
        decryptedName: 'AUX.txt',
        sizeBytes: encryptedBytes.length,
      });
      await downloadSelection([folder, direct], [folder, child, direct]);

      expect(anchor.download).toBe('Seleção.zip');
      const archive = create.mock.calls[0]![0] as Blob;
      const files = unzipSync(new Uint8Array(await archive.arrayBuffer()));
      expect(Object.keys(files).sort()).toEqual(['_AUX.txt', '_CON/', '_CON/_PRN.txt']);
      expect(files['_CON/_PRN.txt']).toEqual(content);
    });

    it('downloads a mixed ZIP above 32 MiB without opening the native picker', async () => {
      const data = new Uint8Array(17 * 1024 * 1024);
      data[data.length - 1] = 0x9a;
      const encrypted = await encryptedContainer(data);
      mockRangeFetch(encrypted);
      const picker = vi.fn().mockRejectedValue(new DOMException('dismissed', 'AbortError'));
      vi.stubGlobal('showSaveFilePicker', picker);
      const { anchor } = stubAnchor();
      const { create } = stubObjectUrls();
      const folder = driveEntry({ id: 401, kind: 'folder', decryptedName: 'Pasta', sizeBytes: 0 });
      const child = driveEntry({
        parentId: folder.id,
        decryptedName: 'interno.bin',
        sizeBytes: encrypted.length,
      });
      const video = driveEntry({
        id: 900,
        decryptedName: 'clipe.mp4',
        sizeBytes: encrypted.length,
      });

      await downloadSelection([folder, video], [folder, child, video]);

      expect(picker).not.toHaveBeenCalled();
      expect(anchor.download).toBe('Seleção.zip');
      expect(anchor.click).toHaveBeenCalledOnce();
      const archive = create.mock.calls[0]![0] as Blob;
      const unzipped = unzipSync(new Uint8Array(await archive.arrayBuffer()));
      expect(Object.keys(unzipped)).toEqual(['Pasta/', 'Pasta/interno.bin', 'clipe.mp4']);
      for (const name of ['Pasta/interno.bin', 'clipe.mp4']) {
        expect(unzipped[name]?.byteLength).toBe(data.length);
        expect(unzipped[name]?.at(-1)).toBe(0x9a);
      }
    }, 15_000);

    it('still asks for a disk destination for ZIPs above the buffer limit', async () => {
      const picker = vi.fn().mockRejectedValue(new DOMException('dismissed', 'AbortError'));
      vi.stubGlobal('showSaveFilePicker', picker);
      const video = driveEntry({ decryptedName: 'clipe.mp4', sizeBytes: 257 * 1024 * 1024 });
      const folder = driveEntry({ id: 401, kind: 'folder', decryptedName: 'Pasta', sizeBytes: 0 });

      await expect(downloadSelection([folder, video], [folder, video])).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(picker).toHaveBeenCalledWith({ suggestedName: 'Seleção.zip' });
    });

    it('falls back to a generic file name when the entry has none', async () => {
      mockRangeFetch(encryptedBytes);
      const { anchor } = stubAnchor();
      const { revoke } = stubObjectUrls('blob:download');

      await downloadEntry(driveEntry({ sizeBytes: encryptedBytes.length, decryptedName: '' }));

      expect(anchor.download).toBe('arquivo');
      expect(revoke).toHaveBeenCalledWith('blob:download');
    });

    it('still removes the anchor and revokes the URL when click throws', async () => {
      mockRangeFetch(encryptedBytes);
      const { anchor } = stubAnchor(() => {
        throw new Error('click blocked');
      });
      const { revoke } = stubObjectUrls('blob:download');

      await expect(downloadEntry(driveEntry({ sizeBytes: encryptedBytes.length }))).rejects.toThrow(
        'click blocked',
      );
      expect(anchor.remove).toHaveBeenCalledOnce();
      expect(revoke).toHaveBeenCalledWith('blob:download');
    });

    it('does not create a URL when decryption fails', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: false, status: 500 }) as unknown as Response),
      );
      const { create } = stubObjectUrls();
      const anchor = vi.spyOn(document, 'createElement');

      await expect(downloadEntry(driveEntry({ sizeBytes: encryptedBytes.length }))).rejects.toThrow(
        'HTTP 500',
      );
      expect(create).not.toHaveBeenCalled();
      expect(anchor).not.toHaveBeenCalled();
    });

    it('does not create a URL when the ciphertext cannot be decrypted', async () => {
      mockRangeFetch(new Uint8Array(8));
      const { create } = stubObjectUrls();

      await expect(downloadEntry(driveEntry({ sizeBytes: 8 }))).rejects.toThrow(
        /too small|corrupted|truncated/i,
      );
      expect(create).not.toHaveBeenCalled();
    });

    it('opens the native destination for files over 128 MiB and aborts it on a read error', async () => {
      const callOrder: string[] = [];
      const writable = {
        write: vi.fn(),
        close: vi.fn(),
        abort: vi.fn().mockResolvedValue(undefined),
      };
      const showSaveFilePicker = vi.fn(async () => {
        callOrder.push('showSaveFilePicker');
        return { createWritable: async () => writable };
      });
      vi.stubGlobal('showSaveFilePicker', showSaveFilePicker);
      vaultMock.decryptMetadataName.mockImplementationOnce(async () => {
        callOrder.push('loadFdk');
        return wrapDriveFileSecret(fdk, placeholderDigest);
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => fetchResponse(502)),
      );
      const { create } = stubObjectUrls();

      await expect(
        downloadEntry(
          driveEntry({
            sizeBytes: 129 * 1024 * 1024,
            decryptedName: 'video-grande.mp4',
          }),
        ),
      ).rejects.toThrow('HTTP 502');
      expect(callOrder).toEqual(['showSaveFilePicker', 'loadFdk']);
      expect(showSaveFilePicker).toHaveBeenCalledWith({ suggestedName: 'video-grande.mp4' });
      expect(writable.abort).toHaveBeenCalledOnce();
      expect(writable.close).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });

    it('downloads a 64 MiB entry without waiting on a native save dialog', async () => {
      const picker = vi.fn(() => new Promise(() => {}));
      vi.stubGlobal('showSaveFilePicker', picker);
      const fetch = vi.fn(async () => fetchResponse(502));
      vi.stubGlobal('fetch', fetch);
      await expect(downloadEntry(driveEntry({ sizeBytes: 64 * 1024 * 1024 }))).rejects.toThrow(
        'HTTP 502',
      );
      expect(fetch).toHaveBeenCalledOnce();
      expect(picker).not.toHaveBeenCalled();
    });

    it('cancels a large download while the browser save dialog is still pending', async () => {
      const picker = vi.fn(() => new Promise(() => {}));
      vi.stubGlobal('showSaveFilePicker', picker);
      const controller = new AbortController();
      const download = downloadEntry(driveEntry({ sizeBytes: 129 * 1024 * 1024 }), undefined, {
        signal: controller.signal,
      });
      expect(picker).toHaveBeenCalledOnce();
      controller.abort();
      await expect(download).rejects.toMatchObject({ name: 'AbortError' });
      expect(vaultMock.decryptMetadataName).not.toHaveBeenCalled();
    });

    it('rethrows AbortError when the user cancels showSaveFilePicker without loading FDK', async () => {
      const showSaveFilePicker = vi.fn(async () => {
        throw new DOMException('User cancelled', 'AbortError');
      });
      vi.stubGlobal('showSaveFilePicker', showSaveFilePicker);
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        downloadEntry(driveEntry({ sizeBytes: 129 * 1024 * 1024, decryptedName: 'big.bin' })),
      ).rejects.toMatchObject({ name: 'AbortError' });

      expect(vaultMock.decryptMetadataName).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses an oversized buffered fallback if disk selection fails', async () => {
      const showSaveFilePicker = vi.fn(async () => {
        throw new DOMException('Cross-origin subframe', 'SecurityError');
      });
      vi.stubGlobal('showSaveFilePicker', showSaveFilePicker);
      const fetchMock = vi.fn(async () => ({ ok: false, status: 500 }) as unknown as Response);
      vi.stubGlobal('fetch', fetchMock);

      await expect(downloadEntry(driveEntry({ sizeBytes: 129 * 1024 * 1024 }))).rejects.toThrow(
        '128 MiB',
      );
      expect(showSaveFilePicker).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(vaultMock.decryptMetadataName).not.toHaveBeenCalled();
    });
  });

  describe('uploadFile', () => {
    let client: ClientMock;

    beforeEach(() => {
      vaultMock.isUnlocked.value = true;
      vaultMock.encryptMetadataName.mockResolvedValue('encrypted-name');
      client = localUploadClient();
    });

    afterEach(() => {
      vaultMock.isUnlocked.value = false;
    });

    it('rejects when the vault is locked', async () => {
      vaultMock.isUnlocked.value = false;

      await expect(uploadFile(textFile(), null)).rejects.toThrow('Cofre trancado');
      expect(client.post).not.toHaveBeenCalled();
    });

    it('checks the normalized upload name before creating the file', async () => {
      const file = new File(['data'], ' QA17-ACAO.TXT ');
      const checkName = vi.fn().mockRejectedValue(new Error('Já existe um item com esse nome'));

      await expect(
        uploadFile(file, 3, undefined, undefined, 'local', undefined, checkName),
      ).rejects.toThrow('Já existe');

      expect(checkName).toHaveBeenCalledWith('QA17-ACAO.TXT');
      expect(client.post).not.toHaveBeenCalled();
    });

    it('rejects invalid upload initialization responses', async () => {
      for (const invalid of [{}, { file_id: 0 }, { file_id: '5' }, { file_id: 1.5 }]) {
        client.post.mockResolvedValueOnce(invalid);

        await expect(uploadFile(textFile(), null)).rejects.toThrow('Resposta de upload inválida');
      }
    });

    it('initializes the upload, sends framed chunks and reports progress', async () => {
      mockUploadFrames(10, SMALL_UPLOAD_SIZE - 10);
      const progress = vi.fn();

      const fileId = await uploadFile(textFile(), 3, progress);

      expect(fileId).toBe(5);
      expect(client.post.mock.calls[0]?.[0]).toBe('/files');
      expect(client.post.mock.calls[0]?.[1]).toMatchObject({
        folder_id: 3,
        encrypted_name: 'encrypted-name',
        name_hash: expect.any(String),
        encrypted_fdk: 'encrypted-name',
        size_bytes: SMALL_UPLOAD_SIZE,
        total_chunks: 1,
        storage_provider: 'local',
        is_hidden: false,
      });
      expect(client.post.mock.calls[0]?.[2]).toEqual({ withCredentials: true });
      const secret = parseDriveFileSecret(
        vaultMock.encryptMetadataName.mock.lastCall?.[0] as string,
      );
      expect(secret?.digest).toBe(await driveFileDigest(textFile()));
      expect(client.post.mock.calls[1]?.[0]).toBe(`${uploadApiUrl}/files/5/chunks`);
      expect((client.post.mock.calls[1]?.[1] as Blob).size).toBe(10);
      expect(client.post.mock.calls[1]?.[2]).toMatchObject({
        withCredentials: true,
        headers: { 'X-Chunk-Index': '0' },
      });
      expect((client.post.mock.calls[2]?.[1] as Blob).size).toBe(SMALL_UPLOAD_SIZE - 10);
      expect(client.post.mock.calls[2]?.[2]).toMatchObject({ headers: { 'X-Chunk-Index': '1' } });
      expect(progress.mock.calls.map((call) => call[0])).toEqual([
        { loaded: 10, total: SMALL_UPLOAD_SIZE },
        { loaded: SMALL_UPLOAD_SIZE, total: SMALL_UPLOAD_SIZE },
      ]);
    });

    it('includes the thumbnail metadata size when a thumbnail is generated', async () => {
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async () => ({ width: 100, height: 50, close: vi.fn() })),
      );
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
        drawImage: vi.fn(),
      } as unknown as CanvasRenderingContext2D);
      vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(
        'data:image/webp;base64,thumb',
      );
      const expectedSize = calculateEncryptedSize(
        10,
        JSON.stringify({ thumb: 'data:image/webp;base64,thumb' }),
        UPLOAD_RECOVERY_ENVELOPE,
      );
      mockUploadFrames(expectedSize);

      await uploadFile(new File([new Uint8Array(10)], 'foto.png', { type: 'image/png' }), null);

      expect(client.post.mock.calls[0]?.[1]).toMatchObject({ size_bytes: expectedSize });
      expect((client.post.mock.calls[1]?.[1] as Blob).size).toBe(expectedSize);
    });

    it('aborts between chunks without sending the remaining frames', async () => {
      mockUploadFrames(10, SMALL_UPLOAD_SIZE - 10);
      const controller = new AbortController();
      const progress = vi.fn((value: { loaded: number }) => {
        if (value.loaded === 10) controller.abort();
      });

      await expect(
        uploadFile(textFile(), null, progress, { signal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });

      expect(client.post).toHaveBeenCalledTimes(2);
      expect(client.post.mock.calls[1]?.[2]).toMatchObject({
        headers: { 'X-Chunk-Index': '0' },
      });
    });

    it('waits while paused and resumes uploading', async () => {
      mockUploadFrames(SMALL_UPLOAD_SIZE);
      const progress = vi.fn();
      const shouldPause = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);

      const fileId = await uploadFile(textFile(), null, progress, { shouldPause });

      expect(fileId).toBe(5);
      expect(shouldPause).toHaveBeenCalled();
      expect(progress).toHaveBeenCalledWith({
        loaded: SMALL_UPLOAD_SIZE,
        total: SMALL_UPLOAD_SIZE,
      });
    });

    it('retries the same encrypted blob once after a temporary outage and credits progress once', async () => {
      mockUploadFrames(SMALL_UPLOAD_SIZE);
      client.post
        .mockResolvedValueOnce({ file_id: 5 })
        .mockRejectedValueOnce(new ApiError(503, {}))
        .mockResolvedValueOnce({ status: 'completed' });
      const progress = vi.fn();
      expect(await uploadFile(textFile(), null, progress)).toBe(5);
      expect(client.post).toHaveBeenCalledTimes(3);
      expect(client.post.mock.calls[2]?.[1]).toBe(client.post.mock.calls[1]?.[1]);
      expect(progress).toHaveBeenCalledOnce();
    });

    it.each([409, 507])('does not repeat a rejected or full disk write (%i)', async (status) => {
      mockUploadFrames(SMALL_UPLOAD_SIZE);
      const failure = new ApiError(status, {});
      client.post.mockResolvedValueOnce({ file_id: 5 }).mockRejectedValueOnce(failure);
      await expect(uploadFile(textFile(), null)).rejects.toBe(failure);
      expect(client.post).toHaveBeenCalledTimes(2);
    });

    it('propagates chunk upload failures after the initialization', async () => {
      mockUploadFrames(SMALL_UPLOAD_SIZE);
      client.post.mockImplementation(async (path: string) => {
        if (path === '/files') return { file_id: 5 };
        throw new Error('chunk upload failed');
      });
      const progress = vi.fn();

      await expect(uploadFile(textFile(), null, progress)).rejects.toThrow('chunk upload failed');
      expect(progress).not.toHaveBeenCalled();
    });

    it('transcodes incompatible videos before uploading the proxy', async () => {
      const original = new File([new Uint8Array(10)], 'filme.mkv');
      const proxy = new File([new Uint8Array(20)], 'filme.mp4');
      vi.spyOn(videoTranscoder, 'isVideo').mockReturnValue(true);
      vi.spyOn(videoTranscoder, 'isStreamingFormatSupported').mockReturnValue(false);
      const transcode = vi
        .spyOn(videoTranscoder, 'transcodeToProxy')
        .mockImplementation(async (_file, _mode, onProgress) => {
          onProgress?.(0.5, 'Convertendo vídeo...');
          return proxy;
        });
      const expectedProxySize = calculateEncryptedSize(20, undefined, UPLOAD_RECOVERY_ENVELOPE);
      mockUploadFrames(expectedProxySize);
      const progress = vi.fn();
      const statuses: Array<string | null> = [];

      const fileId = await uploadFile(original, null, progress, undefined, 'local', (message) =>
        statuses.push(message),
      );

      expect(fileId).toBe(5);
      expect(transcode).toHaveBeenCalledWith(original, 'pure', expect.any(Function), undefined);
      expect(statuses).toEqual(
        expect.arrayContaining([
          'Convertendo vídeo incompatível...',
          'Convertendo vídeo...',
          'Enviando vídeo convertido...',
        ]),
      );
      expect(progress.mock.calls.map((call) => call[0])).toEqual([
        { loaded: 5, total: 10 },
        { loaded: expectedProxySize, total: expectedProxySize },
      ]);
      expect(client.post.mock.calls[0]?.[1]).toMatchObject({
        size_bytes: expectedProxySize,
      });
    });

    it('falls back to the original video when transcoding fails', async () => {
      const original = new File([new Uint8Array(10)], 'filme.mkv');
      vi.spyOn(videoTranscoder, 'isVideo').mockReturnValue(true);
      vi.spyOn(videoTranscoder, 'isStreamingFormatSupported').mockReturnValue(false);
      vi.spyOn(videoTranscoder, 'transcodeToProxy').mockRejectedValue(new Error('ffmpeg failed'));
      mockUploadFrames(SMALL_UPLOAD_SIZE);
      const statuses: Array<string | null> = [];

      await uploadFile(original, null, undefined, undefined, 'local', (message) =>
        statuses.push(message),
      );

      expect(statuses).toContain('Enviando vídeo original...');
      expect(client.post.mock.calls[0]?.[1]).toMatchObject({
        size_bytes: SMALL_UPLOAD_SIZE,
      });
    });

    it('rethrows a transcode abort without initializing the upload', async () => {
      const original = new File([new Uint8Array(10)], 'filme.mkv');
      const controller = new AbortController();
      vi.spyOn(videoTranscoder, 'isVideo').mockReturnValue(true);
      vi.spyOn(videoTranscoder, 'isStreamingFormatSupported').mockReturnValue(false);
      vi.spyOn(videoTranscoder, 'transcodeToProxy').mockImplementation(async () => {
        controller.abort();
        throw new DOMException('Transcode cancelled', 'AbortError');
      });

      await expect(
        uploadFile(original, null, undefined, { signal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(client.post).not.toHaveBeenCalled();
    });

    it('finalizes a Google Drive session already completed by the backend', async () => {
      client = googleUploadClient([{ status: 'completed', external_file_id: 'gfile-1' }]);
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const progress = vi.fn();

      const fileId = await uploadFile(textFile(), null, progress, undefined, 'google_drive');

      expect(fileId).toBe(5);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(client.post).toHaveBeenCalledWith(
        '/files/5/finalize-external',
        { external_file_id: 'gfile-1' },
        expect.objectContaining({ withCredentials: true, bypassLogout: true }),
      );
      expect(progress).toHaveBeenCalledWith({
        loaded: SMALL_UPLOAD_SIZE,
        total: SMALL_UPLOAD_SIZE,
      });
    });

    it('rejects a completed Google session without an external file id', async () => {
      client = googleUploadClient([{ status: 'completed' }]);

      await expect(
        uploadFile(textFile(), null, undefined, undefined, 'google_drive'),
      ).rejects.toThrow(/ID missing/i);
    });

    it('rejects an invalid Google session response', async () => {
      client = googleUploadClient([{ status: 'upload', session_uri: 'https://upload' }]);

      await expect(
        uploadFile(textFile(), null, undefined, undefined, 'google_drive'),
      ).rejects.toThrow('Google session response invalid');
    });

    it('uploads Google chunks using resumable ranges and finalizes', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session',
          access_token: 'gt',
        },
      ]);
      mockUploadFrames(10, SMALL_UPLOAD_SIZE - 10);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(fetchResponse(308, { range: 'bytes=0-9' }))
        .mockResolvedValueOnce(fetchResponse(200, { body: { id: 'gfile-2' } }));
      vi.stubGlobal('fetch', fetchMock);
      const progress = vi.fn();

      const fileId = await uploadFile(textFile(), null, progress, undefined, 'google_drive');

      expect(fileId).toBe(5);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session',
      );
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
        method: 'PUT',
        headers: {
          Authorization: 'Bearer gt',
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes 0-9/${SMALL_UPLOAD_SIZE}`,
        },
      });
      expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
        headers: {
          'Content-Range': `bytes 10-${SMALL_UPLOAD_SIZE - 1}/${SMALL_UPLOAD_SIZE}`,
        },
      });
      expect(client.post).toHaveBeenCalledWith(
        '/files/5/finalize-external',
        { external_file_id: 'gfile-2' },
        expect.objectContaining({ withCredentials: true, bypassLogout: true }),
      );
      expect(progress.mock.calls.map((call) => call[0])).toEqual([
        { loaded: 10, total: SMALL_UPLOAD_SIZE },
        { loaded: SMALL_UPLOAD_SIZE, total: SMALL_UPLOAD_SIZE },
      ]);
    });

    it('queries the Google session after a transient server error', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session',
          access_token: 'gt',
        },
      ]);
      mockUploadFrames(10, SMALL_UPLOAD_SIZE - 10);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(fetchResponse(500))
        .mockResolvedValueOnce(fetchResponse(308, { range: 'bytes=0-9' }))
        .mockResolvedValueOnce(fetchResponse(200, { body: { id: 'gfile-query' } }));
      vi.stubGlobal('fetch', fetchMock);

      await uploadFile(textFile(), null, undefined, undefined, 'google_drive');

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
        method: 'PUT',
        headers: { 'Content-Range': `bytes */${SMALL_UPLOAD_SIZE}` },
      });
      expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({
        headers: {
          'Content-Range': `bytes 10-${SMALL_UPLOAD_SIZE - 1}/${SMALL_UPLOAD_SIZE}`,
        },
      });
      expect(client.post).toHaveBeenCalledWith(
        '/files/5/finalize-external',
        { external_file_id: 'gfile-query' },
        expect.objectContaining({ bypassLogout: true }),
      );
    });

    it('restarts once with a fresh Google session after session expiry', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=one',
          access_token: 't1',
        },
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=two',
          access_token: 't2',
        },
      ]);
      mockUploadFrames(10, SMALL_ENCRYPTED_SIZE - 10);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(fetchResponse(410))
        .mockResolvedValueOnce(fetchResponse(200, { body: { id: 'gfile-restart' } }));
      vi.stubGlobal('fetch', fetchMock);

      await uploadFile(textFile(), null, undefined, undefined, 'google_drive');

      expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=one',
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=two',
      ]);
      expect(
        client.post.mock.calls.filter((call) => call[0] === '/files/5/external-upload-session'),
      ).toHaveLength(2);
    });

    it('stops restarting after the Google session replacement limit', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=one',
          access_token: 't1',
        },
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=two',
          access_token: 't2',
        },
      ]);
      mockUploadFrames(10, SMALL_ENCRYPTED_SIZE - 10);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(fetchResponse(410)));

      await expect(
        uploadFile(textFile(), null, undefined, undefined, 'google_drive'),
      ).rejects.toThrow(/replacement limit/i);
    });

    it('rejects invalid Google resumable ranges', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session',
          access_token: 'gt',
        },
      ]);
      mockUploadFrames(10, SMALL_ENCRYPTED_SIZE - 10);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(fetchResponse(308, { range: 'bytes=0-999' })),
      );

      await expect(
        uploadFile(textFile(), null, undefined, undefined, 'google_drive'),
      ).rejects.toThrow(/Range inválido/i);
    });

    it('rejects a 200 Google response without an external id', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session',
          access_token: 'gt',
        },
      ]);
      mockUploadFrames(10, SMALL_ENCRYPTED_SIZE - 10);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(fetchResponse(200, { body: {} })));

      await expect(
        uploadFile(textFile(), null, undefined, undefined, 'google_drive'),
      ).rejects.toThrow(/ID missing/i);
    });

    it('aborts a Google upload and asks the backend to clean up the session', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session',
          access_token: 'gt',
        },
      ]);
      mockUploadFrames(SMALL_ENCRYPTED_SIZE);
      const controller = new AbortController();
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          controller.abort();
          throw new DOMException('Aborted', 'AbortError');
        }),
      );

      await expect(
        uploadFile(textFile(), null, undefined, { signal: controller.signal }, 'google_drive'),
      ).rejects.toMatchObject({ name: 'AbortError' });

      expect(client.post).toHaveBeenCalledWith(
        '/files/5/external-upload-cancel',
        {},
        expect.objectContaining({
          withCredentials: true,
          bypassLogout: true,
        }),
      );
      const cancelCall = client.post.mock.calls.find(
        (call) => call[0] === '/files/5/external-upload-cancel',
      );
      expect(cancelCall?.[2]?.signal).not.toBe(controller.signal);
      expect(cancelCall?.[2]?.signal?.aborted).not.toBe(true);
    });

    it('rejects an untrusted Google upload session_uri before sending tokens', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri: 'https://evil.example/upload/drive/v3/files',
          access_token: 'gt',
        },
      ]);
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        uploadFile(textFile(), null, undefined, undefined, 'google_drive'),
      ).rejects.toThrow('Google session response invalid');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('continues from a 308 response without a Range header', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session',
          access_token: 'gt',
        },
      ]);
      mockUploadFrames(10, SMALL_UPLOAD_SIZE - 10);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(fetchResponse(308, { range: null }))
        .mockResolvedValueOnce(fetchResponse(200, { body: { id: 'gfile-no-range' } }));
      vi.stubGlobal('fetch', fetchMock);

      await uploadFile(textFile(), null, undefined, undefined, 'google_drive');

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
        headers: { 'Content-Range': `bytes 0-9/${SMALL_UPLOAD_SIZE}` },
      });
      expect(client.post).toHaveBeenCalledWith(
        '/files/5/finalize-external',
        { external_file_id: 'gfile-no-range' },
        expect.objectContaining({ bypassLogout: true }),
      );
    });

    it('stops when Google keeps answering 308 without advancing the offset', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session',
          access_token: 'gt',
        },
      ]);
      mockUploadFrames(10, SMALL_ENCRYPTED_SIZE - 10);
      const fetchMock = vi.fn(async () => fetchResponse(308, { range: null }));
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        uploadFile(textFile(), null, undefined, undefined, 'google_drive'),
      ).rejects.toThrow(/made no progress/i);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('restarts when a Google session query answers 404', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=one',
          access_token: 't1',
        },
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=two',
          access_token: 't2',
        },
      ]);
      mockUploadFrames(10, SMALL_ENCRYPTED_SIZE - 10);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(fetchResponse(500))
        .mockResolvedValueOnce(fetchResponse(404))
        .mockResolvedValueOnce(fetchResponse(200, { body: { id: 'gfile-query-restart' } }));
      vi.stubGlobal('fetch', fetchMock);

      await uploadFile(textFile(), null, undefined, undefined, 'google_drive');

      expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=one',
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=one',
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=two',
      ]);
      expect(client.post).toHaveBeenCalledWith(
        '/files/5/finalize-external',
        { external_file_id: 'gfile-query-restart' },
        expect.objectContaining({ bypassLogout: true }),
      );
    });

    it('rejects an unsuccessful Google session query', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session',
          access_token: 'gt',
        },
      ]);
      mockUploadFrames(10, SMALL_ENCRYPTED_SIZE - 10);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce(fetchResponse(500)).mockResolvedValueOnce(fetchResponse(502)),
      );

      await expect(
        uploadFile(textFile(), null, undefined, undefined, 'google_drive'),
      ).rejects.toThrow('Google resumable query failed with status 502');
    });

    it('rejects a 308 offset beyond the frame boundary', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session',
          access_token: 'gt',
        },
      ]);
      mockUploadFrames(10, SMALL_ENCRYPTED_SIZE - 10);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(fetchResponse(308, { range: 'bytes=0-20' })),
      );

      await expect(
        uploadFile(textFile(), null, undefined, undefined, 'google_drive'),
      ).rejects.toThrow(/offset invalid/i);
    });

    it('rejects a 308 offset that completes the payload without an external id', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session',
          access_token: 'gt',
        },
      ]);
      mockUploadFrames(SMALL_ENCRYPTED_SIZE);
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(fetchResponse(308, { range: `bytes=0-${SMALL_ENCRYPTED_SIZE - 1}` })),
      );

      await expect(
        uploadFile(textFile(), null, undefined, undefined, 'google_drive'),
      ).rejects.toThrow(/completed without external ID/i);
    });

    it('skips the confirmed prefix of the encrypted stream', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session',
          access_token: 'gt',
        },
      ]);
      const actual =
        await vi.importActual<typeof import('./upload-stream-framer')>('./upload-stream-framer');
      vi.mocked(frameUploadChunks).mockImplementation(actual.frameUploadChunks);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(fetchResponse(308, { range: 'bytes=0-39' }))
        .mockResolvedValueOnce(fetchResponse(200, { body: { id: 'gfile-prefix' } }));
      vi.stubGlobal('fetch', fetchMock);
      const progress = vi.fn();

      await uploadFile(textFile(), null, progress, undefined, 'google_drive');

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
        headers: { 'Content-Range': `bytes 0-${SMALL_UPLOAD_SIZE - 1}/${SMALL_UPLOAD_SIZE}` },
      });
      expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
        headers: {
          'Content-Range': `bytes 40-${SMALL_UPLOAD_SIZE - 1}/${SMALL_UPLOAD_SIZE}`,
        },
      });
      expect(progress.mock.calls.map((call) => call[0])).toEqual([
        { loaded: 40, total: SMALL_UPLOAD_SIZE },
        { loaded: SMALL_UPLOAD_SIZE, total: SMALL_UPLOAD_SIZE },
      ]);
    });

    it('falls back to a session query after a malformed 308 Range', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session',
          access_token: 'gt',
        },
      ]);
      mockUploadFrames(10, SMALL_UPLOAD_SIZE - 10);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(fetchResponse(308, { range: 'garbage' }))
        .mockResolvedValueOnce(fetchResponse(200, { body: { id: 'gfile-after-bad-range' } }));
      vi.stubGlobal('fetch', fetchMock);

      await uploadFile(textFile(), null, undefined, undefined, 'google_drive');

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
        headers: { 'Content-Range': `bytes */${SMALL_UPLOAD_SIZE}` },
      });
      expect(client.post).toHaveBeenCalledWith(
        '/files/5/finalize-external',
        { external_file_id: 'gfile-after-bad-range' },
        expect.objectContaining({ bypassLogout: true }),
      );
    });

    it('treats malformed Google success JSON as a missing external id', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session',
          access_token: 'gt',
        },
      ]);
      mockUploadFrames(SMALL_ENCRYPTED_SIZE);
      const malformed = {
        status: 200,
        headers: { get: () => null },
        json: async () => {
          throw new Error('invalid json');
        },
      };
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => malformed),
      );

      await expect(
        uploadFile(textFile(), null, undefined, undefined, 'google_drive'),
      ).rejects.toThrow(/ID missing/i);
    });

    const session = {
      status: 'upload',
      session_uri:
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=live',
      access_token: 'first',
    };
    it.each([400, 403])('preserves the pending upload on permanent %i', async (status) => {
      client = googleUploadClient([session]);
      const send = vi.fn().mockResolvedValue(fetchResponse(status));
      vi.stubGlobal('fetch', send);
      await expect(
        uploadFile(textFile(), null, undefined, undefined, 'google_drive'),
      ).rejects.toThrow(String(status));
      expect(send).toHaveBeenCalledTimes(1);
    });
    it('refreshes only the token after 401 and keeps the confirmed range', async () => {
      client = googleUploadClient([session, { status: 'refreshed', access_token: 'second' }]);
      const send = vi
        .fn()
        .mockResolvedValueOnce(fetchResponse(308, { range: 'bytes=0-9' }))
        .mockResolvedValueOnce(fetchResponse(401))
        .mockResolvedValueOnce(fetchResponse(200, { body: { id: 'ok' } }));
      vi.stubGlobal('fetch', send);
      await uploadFile(textFile(), null, undefined, undefined, 'google_drive');
      expect(send.mock.calls[2]?.[1]).toMatchObject({
        redirect: 'error',
        credentials: 'omit',
        headers: {
          Authorization: 'Bearer second',
          'Content-Range': send.mock.calls[1]?.[1].headers['Content-Range'],
        },
      });
      expect(client.post).toHaveBeenCalledWith(
        '/files/5/external-upload-session',
        { refresh_only: true },
        expect.anything(),
      );
    });
    it('backs off on a provider rate limit and sends the same frame again', async () => {
      client = googleUploadClient([session]);
      const send = vi
        .fn()
        .mockResolvedValueOnce(
          fetchResponse(403, {
            body: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } },
          }),
        )
        .mockResolvedValueOnce(fetchResponse(200, { body: { id: 'complete' } }));
      vi.stubGlobal('fetch', send);
      await uploadFile(textFile(), null, undefined, undefined, 'google_drive');
      expect(send.mock.calls[1]?.[1].body).toBe(send.mock.calls[0]?.[1].body);
      expect(client.post).toHaveBeenCalledTimes(3);
    });

    it('cancels throttled requests before resending bytes', async () => {
      const abort = new AbortController();
      client = googleUploadClient([session]);
      const send = vi.fn().mockImplementation(async () => {
        setTimeout(() => abort.abort(), 5);
        return fetchResponse(429);
      });
      vi.stubGlobal('fetch', send);
      await expect(
        uploadFile(textFile(), null, undefined, { signal: abort.signal }, 'google_drive'),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(send).toHaveBeenCalledOnce();
    });

    it('rejects when the Google frame iterator ends without a response', async () => {
      client = googleUploadClient([
        {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=session',
          access_token: 'gt',
        },
      ]);
      mockUploadFrames();
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        uploadFile(textFile(), null, undefined, undefined, 'google_drive'),
      ).rejects.toThrow(/completed without external ID/i);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('resumeUploadFile (local)', () => {
    let client: ClientMock;

    beforeEach(async () => {
      vaultMock.isUnlocked.value = true;
      client = localUploadClient();
      vaultMock.decryptMetadataName.mockResolvedValue(
        wrapDriveFileSecret(fdk, await driveFileDigest(textFile())),
      );
    });

    afterEach(() => {
      vaultMock.isUnlocked.value = false;
    });

    it('rejects when the vault is locked', async () => {
      vaultMock.isUnlocked.value = false;

      await expect(resumeUploadFile(pendingLocal(), textFile())).rejects.toThrow('Cofre trancado');
    });

    it.each(['AAEC', btoa(String.fromCharCode(...fdk))])(
      'rejects a pending key without a valid digest',
      async (key) => {
        vi.mocked(vaultMock.decryptMetadataName).mockResolvedValueOnce(key);

        await expect(resumeUploadFile(pendingLocal(), textFile())).rejects.toThrow(
          'Chave do upload pendente inválida.',
        );
      },
    );

    it('uploads all chunks and reports progress when nothing was uploaded yet', async () => {
      client.get.mockResolvedValue({ uploaded_chunks: [] });
      mockUploadFrames(SMALL_PENDING_SIZE);
      const progress = vi.fn();

      const fileId = await resumeUploadFile(pendingLocal(), textFile(), progress);

      expect(fileId).toBe(42);
      expect(client.get).toHaveBeenCalledWith('/files/42/uploaded-chunks', {
        withCredentials: true,
        signal: undefined,
      });
      expect(progress.mock.calls.map((call) => call[0])).toEqual([
        { loaded: 0, total: SMALL_PENDING_SIZE },
        { loaded: SMALL_PENDING_SIZE, total: SMALL_PENDING_SIZE },
      ]);
      expect(client.post).toHaveBeenCalledWith(
        `${uploadApiUrl}/files/42/chunks`,
        expect.any(Blob),
        expect.objectContaining({ withCredentials: true, headers: { 'X-Chunk-Index': '0' } }),
      );
    });

    it('rebuilds the crypto context from the uploaded prefix and skips uploaded chunks', async () => {
      const file = textFile();
      const parts: Blob[] = [];
      for await (const part of encryptFileParts(
        file,
        fdk,
        generateBaseNonce(),
        undefined,
        undefined,
        PENDING_RECOVERY_ENVELOPE,
      ))
        parts.push(part);
      const encrypted = new Uint8Array(await new Blob(parts).arrayBuffer());
      const fetchMock = vi.fn(async () => {
        return {
          ok: true,
          status: 206,
          headers: new Headers({ 'Content-Length': String(encrypted.length) }),
          blob: async () => new Blob([encrypted]),
        } as unknown as Response;
      });
      vi.stubGlobal('fetch', fetchMock);
      client.get.mockResolvedValue({ uploaded_chunks: [0] });
      mockUploadFrames(SMALL_PENDING_SIZE);
      const progress = vi.fn();

      const fileId = await resumeUploadFile(pendingLocal(), file, progress);

      expect(fileId).toBe(42);
      expect(fetchMock).toHaveBeenCalledWith(
        '/backend/files/42/pending-upload-recovery-prefix',
        expect.objectContaining({
          headers: { Range: `bytes=0-${SMALL_PENDING_SIZE - 1}`, Authorization: 'Bearer token' },
        }),
      );
      expect(client.post).not.toHaveBeenCalled();
      expect(progress).toHaveBeenCalledTimes(1);
      expect(progress).toHaveBeenCalledWith({
        loaded: SMALL_PENDING_SIZE,
        total: SMALL_PENDING_SIZE,
      });
    });

    it('preserves the authenticated metadata and both crypto chunks across a partial upload', async () => {
      const bytes = new Uint8Array(CHUNK + 256).fill(19);
      const file = new File([bytes], 'original.bin');
      const metadata = JSON.stringify({ thumb: `data:image/png;base64,${'A'.repeat(140 * 1024)}` });
      const encrypted = await encryptedContainer(bytes, { metadata });
      vaultMock.decryptMetadataName.mockResolvedValue(
        wrapDriveFileSecret(fdk, await driveFileDigest(file)),
      );
      client.get.mockResolvedValue({ uploaded_chunks: [0] });
      const actual =
        await vi.importActual<typeof import('./upload-stream-framer')>('./upload-stream-framer');
      vi.mocked(frameUploadChunks).mockImplementation(actual.frameUploadChunks);
      const ranges: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, options: RequestInit) => {
          const range = new Headers(options.headers).get('Range')!;
          ranges.push(range);
          const end = Number(range.slice('bytes=0-'.length));
          return { ok: true, blob: async () => new Blob([encrypted.slice(0, end + 1)]) };
        }),
      );

      await resumeUploadFile(pendingLocal({ size_bytes: encrypted.length, total_chunks: 2 }), file);

      expect(ranges).toEqual(['bytes=0-131071', `bytes=0-${60 + metadata.length - 1}`]);
      expect(client.post).toHaveBeenCalledOnce();
      const remaining = client.post.mock.calls[0]?.[1] as Blob;
      const assembled = new Blob([encrypted.slice(0, CHUNK), remaining]);
      expect(
        Buffer.from(await remaining.arrayBuffer()).equals(Buffer.from(encrypted.subarray(CHUNK))),
      ).toBe(true);
      const decrypted = await decryptFile(assembled, fdk, encrypted.length);
      expect(Buffer.from(await decrypted.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
    });

    it('rejects a different file with the same size before querying or writing chunks', async () => {
      const replacement = new File([new Uint8Array(10).fill(1)], 'nota.txt');
      await expect(resumeUploadFile(pendingLocal(), replacement)).rejects.toThrow(
        'O conteúdo selecionado difere do arquivo do upload pendente.',
      );
      expect(client.get).not.toHaveBeenCalled();
      expect(client.post).not.toHaveBeenCalled();
    });

    it('rejects chunk indexes outside the pending geometry', async () => {
      client.get.mockResolvedValue({ uploaded_chunks: [1] });

      await expect(resumeUploadFile(pendingLocal(), textFile())).rejects.toThrow(
        'Índice de chunk incompatível com o upload pendente.',
      );
    });

    it('rejects uploaded chunks without the first chunk context', async () => {
      client.get.mockResolvedValue({ uploaded_chunks: [1] });

      await expect(resumeUploadFile(pendingLocal({ total_chunks: 2 }), textFile())).rejects.toThrow(
        'Contexto criptográfico incompleto.',
      );
    });

    it('rejects when the selected file does not reproduce the pending size', async () => {
      client.get.mockResolvedValue({ uploaded_chunks: [] });

      await expect(
        resumeUploadFile(pendingLocal({ size_bytes: SMALL_PENDING_SIZE + 1 }), textFile()),
      ).rejects.toThrow('O arquivo selecionado não reproduz o upload pendente.');
    });

    it('rejects an incompatible chunk geometry', async () => {
      client.get.mockResolvedValue({ uploaded_chunks: [] });

      await expect(resumeUploadFile(pendingLocal({ total_chunks: 2 }), textFile())).rejects.toThrow(
        'Geometria de chunks incompatível com o upload pendente.',
      );
    });

    it('honors an aborted transfer signal before resuming chunks', async () => {
      client.get.mockResolvedValue({ uploaded_chunks: [] });
      mockUploadFrames(SMALL_PENDING_SIZE);
      const controller = new AbortController();
      controller.abort();

      await expect(
        resumeUploadFile(pendingLocal(), textFile(), undefined, { signal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(client.post).not.toHaveBeenCalled();
    });

    it('rejects when the pending upload prefix cannot be fetched', async () => {
      client.get.mockResolvedValue({ uploaded_chunks: [0] });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: false, status: 500 }) as unknown as Response),
      );

      await expect(resumeUploadFile(pendingLocal(), textFile())).rejects.toThrow('HTTP 500');
    });

    it('propagates chunk upload errors while resuming', async () => {
      client.get.mockResolvedValue({ uploaded_chunks: [] });
      mockUploadFrames(SMALL_PENDING_SIZE);
      client.post.mockRejectedValue(new Error('resume chunk failed'));

      await expect(resumeUploadFile(pendingLocal(), textFile())).rejects.toThrow(
        'resume chunk failed',
      );
    });
  });

  describe('cancelPendingUpload', () => {
    it('discards local and Google uploads with their respective authenticated endpoints', async () => {
      const client = localUploadClient();
      await cancelPendingUpload({ id: 7, provider: 'local' });
      await cancelPendingUpload({ id: 8, provider: 'google_drive' });

      expect(client.delete).toHaveBeenCalledWith(
        '/files/7/pending-upload',
        expect.objectContaining({ withCredentials: true }),
      );
      expect(client.post).toHaveBeenCalledWith(
        '/files/8/external-upload-cancel',
        {},
        expect.objectContaining({ withCredentials: true }),
      );
    });

    it('treats an already missing upload as discarded and surfaces other failures', async () => {
      const client = localUploadClient();
      const upload = { id: 7, provider: 'local' } as const;
      client.delete.mockRejectedValueOnce(new ApiError(404, { error_code: 'UPLOAD_NOT_FOUND' }));
      await expect(cancelPendingUpload(upload)).resolves.toBeUndefined();
      client.delete.mockRejectedValueOnce(new ApiError(404, null));
      await expect(cancelPendingUpload(upload)).rejects.toMatchObject({ status: 404 });
      client.delete.mockRejectedValueOnce(new ApiError(503, null));
      await expect(cancelPendingUpload(upload)).rejects.toMatchObject({ status: 503 });
    });
  });
});
