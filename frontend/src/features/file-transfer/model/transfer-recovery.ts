import { authSession } from '@/entities/session/api/auth-session';
import { vaultSession } from '@/entities/vault/model/vault-session';
import { appConfig } from '@/shared/config/app-config';
import {
  decodeDriveFileKey,
  driveFileDigest,
  parseDriveFileSecret,
} from '@/shared/crypto/drive-file-secret';
import { calculateEncryptedSize, generateBaseNonce } from '@/shared/crypto/kasumi-crypto';
import {
  extractKasumiMetadata,
  IncompleteKasumiHeaderError,
} from '@/shared/crypto/kasumi-metadata';
import { ApiError } from '@/shared/api/api-client';
import {
  DRIVE_CHUNK_REQUEST_DEADLINE_MS,
  DRIVE_CONTROL_REQUEST_DEADLINE_MS,
  DRIVE_TRANSFER_CHUNK_SIZE as UPLOAD_CHUNK_SIZE,
  withDeadlineSignal,
} from '@/shared/lib/transfers/transfer-limits';
import { generateThumbnail } from '@/shared/lib/media/thumbnail-generator';
import type {
  PendingUploadInfo,
  PendingUploadRef,
  TransferControl,
  TransferProgress,
} from './transfer-control';
import { uploadLocal } from './local-upload';
import { uploadGoogleResumable } from './google-upload';

export function buildRecoveryEnvelope(encryptedFdk: string, encryptedName: string): string {
  return JSON.stringify({ fdk: encryptedFdk, name: encryptedName });
}

function createControlDeadlineSignal(): AbortSignal | undefined {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(DRIVE_CONTROL_REQUEST_DEADLINE_MS);
  }
  return undefined;
}

async function fetchPendingPrefix(
  fileId: number,
  end: number,
  signal?: AbortSignal,
): Promise<Blob> {
  const token = authSession.getToken();
  const headers: Record<string, string> = { Range: `bytes=0-${end}` };
  if (token) headers.Authorization = `Bearer ${token}`;
  const deadline = withDeadlineSignal(signal, DRIVE_CHUNK_REQUEST_DEADLINE_MS);
  try {
    const response = await fetch(
      `${appConfig.apiUrl}/files/${fileId}/pending-upload-recovery-prefix`,
      { headers, credentials: 'include', redirect: 'error', signal: deadline.signal },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.blob();
  } finally {
    deadline.cleanup();
  }
}

export async function cancelPendingUpload(upload: PendingUploadRef): Promise<void> {
  const client = authSession.getApiClient();
  const options = {
    withCredentials: true,
    bypassLogout: true,
    signal: createControlDeadlineSignal(),
  };
  try {
    if (upload.provider === 'google_drive') {
      await client.post(`/files/${upload.id}/external-upload-cancel`, {}, options);
    } else {
      await client.delete(`/files/${upload.id}/pending-upload`, options);
    }
  } catch (error) {
    const code =
      error instanceof ApiError
        ? (error.data as { error_code?: string } | null)?.error_code
        : undefined;
    if (!(error instanceof ApiError) || error.status !== 404 || code !== 'UPLOAD_NOT_FOUND')
      throw error;
  }
}

export async function resumeUploadFile(
  pending: PendingUploadInfo,
  file: File,
  onProgress?: (progress: TransferProgress) => void,
  control?: TransferControl,
): Promise<number> {
  if (!vaultSession.isUnlocked.value) throw new Error('Cofre trancado');
  const secret = parseDriveFileSecret(
    await vaultSession.decryptMetadataName(pending.encrypted_fdk),
  );
  if (!secret) throw new Error('Chave do upload pendente inválida.');
  if ((await driveFileDigest(file, control?.signal)) !== secret.digest) {
    throw new Error('O conteúdo selecionado difere do arquivo do upload pendente.');
  }
  const fdk = decodeDriveFileKey(secret.base64Key);
  try {
    const client = authSession.getApiClient();
    if (pending.storage_provider === 'google_drive') {
      const context = await client.get<{
        external_storage_id: number;
        name_hash: string;
      }>(`/files/${pending.id}/external-upload-recovery-context`, {
        withCredentials: true,
        signal: control?.signal,
      });
      if (
        pending.external_storage_id === null ||
        pending.external_storage_id === undefined ||
        context.external_storage_id !== pending.external_storage_id ||
        !context.name_hash
      ) {
        throw new Error('Contexto do Google Drive indisponível para o upload pendente.');
      }

      const thumbnail = await generateThumbnail(file);
      const metadata = thumbnail ? JSON.stringify({ thumb: thumbnail }) : undefined;
      const recoveryEnvelope = buildRecoveryEnvelope(pending.encrypted_fdk, pending.encrypted_name);
      const encryptedSize = calculateEncryptedSize(file.size, metadata, recoveryEnvelope);
      if (encryptedSize !== pending.size_bytes) {
        throw new Error('O arquivo selecionado não reproduz o upload pendente.');
      }
      onProgress?.({ loaded: 0, total: encryptedSize });
      try {
        await uploadGoogleResumable({
          client,
          fileId: pending.id,
          file,
          fdk,
          baseNonce: generateBaseNonce(),
          metadata,
          encryptedSize,
          onProgress,
          control,
          recoveryEnvelope,
        });
      } catch (error) {
        if (control?.signal?.aborted && control.discardUploadOnAbort !== false) {
          await cancelPendingUpload({ id: pending.id, provider: 'google_drive' }).catch(
            () => undefined,
          );
        }
        throw error;
      }
      return pending.id;
    }

    const uploadedResponse = await client.get<{ uploaded_chunks: number[] }>(
      `/files/${pending.id}/uploaded-chunks`,
      { withCredentials: true, signal: control?.signal },
    );
    const uploaded = new Set(uploadedResponse.uploaded_chunks ?? []);
    if (
      [...uploaded].some(
        (index) => !Number.isSafeInteger(index) || index < 0 || index >= pending.total_chunks,
      )
    ) {
      throw new Error('Índice de chunk incompatível com o upload pendente.');
    }

    let baseNonce: Uint8Array;
    let metadata: string | undefined;
    let recoveryEnvelope: string | undefined;
    if (uploaded.size === 0) {
      const thumbnail = await generateThumbnail(file);
      metadata = thumbnail ? JSON.stringify({ thumb: thumbnail }) : undefined;
      recoveryEnvelope = buildRecoveryEnvelope(pending.encrypted_fdk, pending.encrypted_name);
      baseNonce = generateBaseNonce();
    } else {
      if (!uploaded.has(0)) throw new Error('Contexto criptográfico incompleto.');
      const maxPrefix = Math.min(pending.size_bytes, UPLOAD_CHUNK_SIZE);
      let requested = Math.min(128 * 1024, maxPrefix);
      while (true) {
        const prefix = await fetchPendingPrefix(pending.id, requested - 1, control?.signal);
        try {
          const extracted = await extractKasumiMetadata(prefix, fdk, pending.size_bytes);
          baseNonce = extracted.baseNonce;
          metadata = extracted.metadata ?? undefined;
          recoveryEnvelope = extracted.recoveryEnvelope ?? undefined;
          break;
        } catch (error) {
          if (
            !(error instanceof IncompleteKasumiHeaderError) ||
            error.requiredBytes <= requested ||
            error.requiredBytes > maxPrefix
          ) {
            throw error;
          }
          requested = error.requiredBytes;
        }
      }
    }

    const encryptedSize = calculateEncryptedSize(file.size, metadata, recoveryEnvelope);
    if (encryptedSize !== pending.size_bytes) {
      throw new Error('O arquivo selecionado não reproduz o upload pendente.');
    }
    if (Math.ceil(encryptedSize / UPLOAD_CHUNK_SIZE) !== pending.total_chunks) {
      throw new Error('Geometria de chunks incompatível com o upload pendente.');
    }

    await uploadLocal(
      {
        client,
        fileId: pending.id,
        file,
        fdk,
        baseNonce,
        metadata,
        encryptedSize,
        onProgress,
        control,
        recoveryEnvelope,
      },
      uploaded,
    );
    return pending.id;
  } finally {
    fdk.fill(0);
  }
}
