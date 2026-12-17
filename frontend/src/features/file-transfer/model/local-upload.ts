import { ApiError } from '@/shared/api/api-client';
import { requests } from '@/shared/lib/transfers/request-scheduler';
import { getUploadApiUrl } from '@/shared/config/app-config';
import { encryptFileParts } from '@/shared/crypto/kasumi-crypto';
import {
  DRIVE_CHUNK_REQUEST_DEADLINE_MS,
  DRIVE_TRANSFER_CHUNK_SIZE as UPLOAD_CHUNK_SIZE,
  withDeadlineSignal,
} from '@/shared/lib/transfers/transfer-limits';
import { waitWhilePaused, type UploadContext } from './transfer-control';
import { frameUploadChunks } from './upload-stream-framer';

export async function uploadLocal(
  {
    client,
    fileId,
    file,
    fdk,
    baseNonce,
    metadata,
    control,
    recoveryEnvelope,
    preparedParts,
    encryptedSize,
    onProgress,
  }: UploadContext,
  confirmed?: ReadonlySet<number>,
) {
  const uploaded = confirmed ?? new Set<number>();

  let loaded = 0;
  for (const index of uploaded) {
    loaded += Math.min(UPLOAD_CHUNK_SIZE, encryptedSize - index * UPLOAD_CHUNK_SIZE);
  }
  if (confirmed) onProgress?.({ loaded, total: encryptedSize });

  let firstMissing = 0;
  while (uploaded.has(firstMissing)) firstMissing++;
  if (loaded === encryptedSize) return;
  const chunkUrl = `${await getUploadApiUrl()}/files/${fileId}/chunks`;
  const offset = firstMissing * UPLOAD_CHUNK_SIZE;
  for await (const frame of frameUploadChunks(
    preparedParts ??
      encryptFileParts(file, fdk, baseNonce, metadata, control?.signal, recoveryEnvelope, offset),
    encryptedSize - offset,
  )) {
    await waitWhilePaused(control);
    const index = firstMissing + frame.index;
    if (uploaded.has(index)) continue;
    // Reuse exactly the same ciphertext on ambiguous failure. A duplicate
    // acknowledgement is safe because the server compares the stored bytes.
    for (let attempt = 0; ; attempt++) {
      if (attempt) {
        await waitForRetry(250 * 4 ** (attempt - 1), control?.signal);
        await waitWhilePaused(control);
      }
      const deadline = withDeadlineSignal(control?.signal, DRIVE_CHUNK_REQUEST_DEADLINE_MS);
      try {
        await requests.run(
          'upload',
          () =>
            client.post(chunkUrl, frame.blob, {
              withCredentials: true,
              signal: deadline.signal,
              headers: { 'X-Chunk-Index': String(index) },
            }),
          deadline.signal,
        );
        break;
      } catch (error) {
        const transient =
          error instanceof TypeError ||
          (error instanceof ApiError && [502, 503, 504].includes(error.status)) ||
          deadline.signal.reason?.name === 'TimeoutError';
        if (control?.signal?.aborted || !transient || attempt >= 2) throw error;
      } finally {
        deadline.cleanup();
      }
    }
    loaded += frame.blob.size;
    onProgress?.({ loaded, total: encryptedSize });
  }
}

function waitForRetry(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const cancel = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}
