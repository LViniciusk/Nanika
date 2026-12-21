import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import _sodium from 'libsodium-wrappers-sumo';
import { authSession } from '@/entities/session/api/auth-session';
import { vaultSession } from '@/entities/vault/model/vault-session';
import { driveFileDigest, wrapDriveFileSecret } from '@/shared/crypto/drive-file-secret';
import { calculateEncryptedSize, decryptFile } from '@/shared/crypto/kasumi-crypto';
import { readNaniRecoveryEnvelope } from '@/shared/crypto/kasumi-metadata';
import { resumeUploadFile, type PendingUploadInfo } from './file-transfer';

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

vi.mock('@/entities/vault/model/vault-session', () => ({
  vaultSession: {
    isUnlocked: { value: true },
    decryptMetadataName: vi.fn(),
  },
}));

describe('resumeUploadFile Google Drive', () => {
  const fdk = new Uint8Array(32).fill(9);
  const file = new File([new Uint8Array([1, 2, 3, 4])], 'recuperado.txt');

  beforeAll(async () => {
    await _sodium.ready;
  });

  beforeEach(async () => {
    vi.mocked(vaultSession.decryptMetadataName).mockResolvedValue(
      wrapDriveFileSecret(fdk, await driveFileDigest(file)),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function pendingUpload(externalStorageId: number | null): PendingUploadInfo {
    const recoveryEnvelope = JSON.stringify({
      fdk: 'wrapped-fdk',
      name: 'encrypted-name',
    });
    const sizeBytes = calculateEncryptedSize(4, undefined, recoveryEnvelope);
    return {
      id: 42,
      folder_id: null,
      encrypted_name: 'encrypted-name',
      size_bytes: sizeBytes,
      total_chunks: 0,
      encrypted_fdk: 'wrapped-fdk',
      uploaded_chunks_count: 0,
      storage_provider: 'google_drive',
      external_storage_id: externalStorageId,
    };
  }

  function clientMock() {
    const get = vi.fn().mockResolvedValue({
      storage_provider: 'google_drive',
      external_storage_id: 55,
      name_hash: 'name-hash',
    });
    const post = vi.fn().mockImplementation(async (path: string) => {
      if (path.endsWith('/external-upload-session')) {
        return {
          status: 'upload',
          session_uri:
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=recovery-session',
          access_token: 'google-token',
        };
      }
      return undefined;
    });
    return { get, post };
  }

  it('recreates and finalizes a Google upload whose backend reports zero local chunks', async () => {
    const client = clientMock();
    vi.spyOn(authSession, 'getApiClient').mockReturnValue(client as never);
    const requests: Array<{ url: string; range: string; body: Blob }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        const headers = init.headers as Record<string, string>;
        requests.push({ url, range: headers['Content-Range'] ?? '', body: init.body as Blob });
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ id: 'gfile-recovery' }),
        } as unknown as Response;
      }),
    );

    const pending = pendingUpload(55);
    const progress = vi.fn();

    const fileId = await resumeUploadFile(pending, file, progress);

    expect(fileId).toBe(42);
    expect(client.get).toHaveBeenCalledWith(
      '/files/42/external-upload-recovery-context',
      expect.objectContaining({ withCredentials: true }),
    );
    expect(client.post).toHaveBeenCalledWith(
      '/files/42/external-upload-session',
      {},
      expect.objectContaining({ withCredentials: true, bypassLogout: true }),
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=recovery-session',
    );
    expect(requests[0]!.range).toBe(`bytes 0-${pending.size_bytes - 1}/${pending.size_bytes}`);
    const decrypted = await decryptFile(requests[0]!.body, fdk, pending.size_bytes);
    expect(new Uint8Array(await decrypted.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    await expect(readNaniRecoveryEnvelope(requests[0]!.body)).resolves.toEqual({
      fdk: 'wrapped-fdk',
      name: 'encrypted-name',
    });
    expect(client.post).toHaveBeenCalledWith(
      '/files/42/finalize-external',
      { external_file_id: 'gfile-recovery' },
      expect.objectContaining({ withCredentials: true, bypassLogout: true }),
    );
    expect(progress).toHaveBeenLastCalledWith({
      loaded: pending.size_bytes,
      total: pending.size_bytes,
    });
  });

  it('rejects a recovery context for another Google storage account', async () => {
    const client = clientMock();
    vi.spyOn(authSession, 'getApiClient').mockReturnValue(client as never);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      resumeUploadFile(pendingUpload(77), new File([new Uint8Array([1, 2, 3, 4])], 'x.txt')),
    ).rejects.toThrow(/Contexto do Google Drive indisponível/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not request a Google session when the replacement has different contents', async () => {
    const client = clientMock();
    vi.spyOn(authSession, 'getApiClient').mockReturnValue(client as never);
    const replacement = new File([new Uint8Array([4, 3, 2, 1])], file.name);
    await expect(resumeUploadFile(pendingUpload(55), replacement)).rejects.toThrow(
      /conteúdo selecionado difere/,
    );
    expect(client.get).not.toHaveBeenCalled();
    expect(client.post).not.toHaveBeenCalled();
  });
  it('retries a 429 without resending the acknowledged 32 MiB', async () => {
    const client = clientMock();
    vi.spyOn(authSession, 'getApiClient').mockReturnValue(client as never);
    const big = new File([new Uint8Array(33 * 1024 * 1024)], 'big.txt');
    vi.mocked(vaultSession.decryptMetadataName).mockResolvedValue(
      wrapDriveFileSecret(fdk, await driveFileDigest(big)),
    );
    const pending = pendingUpload(55);
    pending.size_bytes = calculateEncryptedSize(
      big.size,
      undefined,
      JSON.stringify({ fdk: pending.encrypted_fdk, name: pending.encrypted_name }),
    );
    const requests: Blob[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        expect(init.redirect).toBe('error');
        expect(new Headers(init.headers).get('X-GUploader-No-308')).toBe('yes');
        requests.push(init.body as Blob);
        const status = [308, 429, 200][requests.length - 1];
        return {
          status,
          headers: { get: () => (status === 308 ? 'bytes=0-33554431' : null) },
          json: async () => ({ id: 'mock' }),
        };
      }),
    );
    await resumeUploadFile(pending, big);
    expect(requests.map((b) => b.size)).toEqual([33554432, 1048825, 1048825]);
    expect(requests[2]).toBe(requests[1]);
    expect(client.post).toHaveBeenCalledTimes(2);
  });
});
