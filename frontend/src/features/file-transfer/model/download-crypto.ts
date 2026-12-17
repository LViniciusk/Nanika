import { decryptFileChunk, MAC_SIZE } from '@/shared/crypto/kasumi-crypto';

// Each stream submits one authenticated chunk at a time. Only the per-file key
// is passed to the same worker protocol used by the video player.
export function createDownloadCrypto(size: number, signal?: AbortSignal) {
  let worker: Worker | undefined;
  if (size > 32 * 1024 * 1024 && typeof Worker !== 'undefined') {
    try {
      worker = new Worker(
        new URL('../../../shared/lib/stream-workers/stream-crypto.worker.ts', import.meta.url),
        { type: 'module' },
      );
    } catch {
      /* Environments without module workers use the synchronous implementation. */
    }
  }
  async function decrypt(
    bytes: Uint8Array<ArrayBuffer>,
    index: number,
    key: Uint8Array,
    nonce: Uint8Array,
    associatedData: Uint8Array<ArrayBuffer>,
  ) {
    signal?.throwIfAborted();
    if (!worker)
      return decryptFileChunk(
        bytes.subarray(MAC_SIZE),
        bytes.subarray(0, MAC_SIZE),
        nonce,
        index,
        key,
        associatedData,
      );
    const active = worker;
    const fdk = new Uint8Array(key);
    const baseNonce = new Uint8Array(nonce);
    return new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
      const timeout = setTimeout(
        () => fail(new Error('Tempo excedido ao descriptografar.')),
        30000,
      );
      function cleanup() {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
        active.onmessage = null;
        active.onerror = active.onmessageerror = null;
      }
      function fail(error: unknown) {
        cleanup();
        reject(error);
      }
      function abort() {
        fail(signal?.reason);
      }
      signal?.addEventListener('abort', abort, { once: true });
      active.onmessage = ({ data }) => {
        if (
          data?.type !== 'CHUNK_DECRYPTED' ||
          data.chunkIndex !== index ||
          !(data.decryptedChunk instanceof ArrayBuffer)
        ) {
          fail(new Error('Authentication failed at chunk ' + index));
          return;
        }
        cleanup();
        resolve(new Uint8Array(data.decryptedChunk));
      };
      active.onerror = active.onmessageerror = () =>
        fail(new Error('Falha ao descriptografar o arquivo.'));
      try {
        active.postMessage(
          {
            type: 'DECRYPT_CHUNK',
            encryptedChunk: bytes.buffer,
            fdk: fdk.buffer,
            baseNonce: baseNonce.buffer,
            associatedData: associatedData.buffer,
            chunkIndex: index,
          },
          [bytes.buffer, fdk.buffer, baseNonce.buffer],
        );
      } catch (error) {
        fdk.fill(0);
        baseNonce.fill(0);
        fail(error);
      }
    });
  }
  return { decrypt, dispose: () => worker?.terminate() };
}
