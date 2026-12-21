import { uploadBlock } from '@/shared/lib/transfers/upload-block';
import { requests } from '@/shared/lib/transfers/request-scheduler';
import { getUploadApiUrl } from '@/shared/config/app-config';
import { encryptFileParts } from '@/shared/crypto/kasumi-crypto';
import { DRIVE_TRANSFER_CHUNK_SIZE as UPLOAD_CHUNK_SIZE } from '@/shared/lib/transfers/transfer-limits';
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
    if (!Number.isSafeInteger(index) || index < 0 || index * UPLOAD_CHUNK_SIZE >= encryptedSize) {
      throw new Error('Índice de bloco incompatível com o upload pendente.');
    }
    loaded += Math.min(UPLOAD_CHUNK_SIZE, encryptedSize - index * UPLOAD_CHUNK_SIZE);
  }
  control?.signal?.throwIfAborted();
  if (confirmed) onProgress?.({ loaded, total: encryptedSize });
  if (loaded === encryptedSize) return;

  let first = 0;
  if (!preparedParts) while (uploaded.has(first)) first++;
  const offset = first * UPLOAD_CHUNK_SIZE;
  const chunkUrl = `${await getUploadApiUrl()}/files/${fileId}/chunks`;
  const stop = new AbortController();
  const abort = () => stop.abort(control?.signal?.reason);
  const { signal } = stop;
  const pause = () => waitWhilePaused({ signal, shouldPause: control?.shouldPause });
  const pending = new Set<Promise<void>>();
  async function post(index: number, blob: Blob) {
    await uploadBlock(
      (deadline) =>
        client.post(chunkUrl, blob, {
          withCredentials: true,
          signal: deadline,
          headers: { 'X-Chunk-Index': String(index) },
        }),
      signal,
      pause,
      control?.shouldPause,
    );
    signal.throwIfAborted();
    loaded += blob.size;
    onProgress?.({ loaded, total: encryptedSize });
  }

  control?.signal?.throwIfAborted();
  control?.signal?.addEventListener('abort', abort, { once: true });
  try {
    await pause();
    const source =
      preparedParts ??
      encryptFileParts(file, fdk, baseNonce, metadata, signal, recoveryEnvelope, offset);
    for await (const frame of frameUploadChunks(source, encryptedSize - offset)) {
      signal.throwIfAborted();
      const index = first + frame.index;
      if (uploaded.has(index)) continue;
      // Block zero contains the authenticated recovery context. Once it is
      // confirmed, independent 4 MiB frames may finish in either order.
      if (index === 0) {
        await post(index, frame.blob);
      } else {
        const task = post(index, frame.blob)
          .catch((error: unknown) => stop.abort(error))
          .finally(() => pending.delete(task));
        pending.add(task);
        while (pending.size >= (requests.canPrefetch() ? 2 : 1)) {
          await Promise.race(pending);
          signal.throwIfAborted();
        }
      }
      if (loaded < encryptedSize) await pause();
    }
    await Promise.all(pending);
    signal.throwIfAborted();
    if (loaded !== encryptedSize) throw new Error('Upload incompleto.');
  } catch (error) {
    stop.abort(error);
    // Prevent late writes/progress after the caller cancels the pending file.
    await Promise.all(pending);
    throw signal.reason;
  } finally {
    control?.signal?.removeEventListener('abort', abort);
  }
}
