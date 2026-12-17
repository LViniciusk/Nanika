import {
  deriveChunkNonce,
  KASUMI_MAC_SIZE as MAC_SIZE,
  KASUMI_MARKED_HEADER_SIZE,
  KASUMI_MAX_RECOVERY_SIZE,
  KASUMI_NONCE_SIZE as NONCE_SIZE,
} from '@/shared/crypto/kasumi-format';

const FDK_SIZE = 32;

type PostMessage = (message: Record<string, unknown>, transferables?: Transferable[]) => void;

export type Sodium = {
  ready: PromiseLike<unknown>;
  crypto_aead_xchacha20poly1305_ietf_decrypt_detached: (
    nsec: Uint8Array | null,
    ciphertext: Uint8Array,
    mac: Uint8Array,
    ad: Uint8Array | null,
    npub: Uint8Array,
    k: Uint8Array,
  ) => Uint8Array;
};

interface DecryptChunkMessage {
  type: 'DECRYPT_CHUNK';
  encryptedChunk: ArrayBuffer;
  fdk: ArrayBuffer;
  baseNonce: ArrayBuffer;
  associatedData: ArrayBuffer;
  chunkIndex: number;
}

export type StreamCryptoIncomingMessage =
  | { type: 'INIT'; logsEnabled?: boolean }
  | DecryptChunkMessage
  | { type: string; [key: string]: unknown };

export function createStreamCryptoMessageHandler(
  postMessage: PostMessage,
  sodium: Sodium,
): (data: StreamCryptoIncomingMessage) => Promise<void> {
  let sodiumReady = false;
  let logsEnabled = false;

  async function ensureSodium(): Promise<void> {
    if (!sodiumReady) {
      await sodium.ready;
      sodiumReady = true;
    }
  }

  return async (data: StreamCryptoIncomingMessage): Promise<void> => {
    if (data.type === 'INIT') {
      logsEnabled = Boolean(data.logsEnabled);
      return;
    }

    if (logsEnabled) {
      console.log(
        '[CryptoWorker] Received message:',
        data.type,
        'chunkIndex:',
        'chunkIndex' in data ? data.chunkIndex : undefined,
      );
    }

    if (data.type !== 'DECRYPT_CHUNK') return;

    const { encryptedChunk, fdk, baseNonce, associatedData, chunkIndex } =
      data as DecryptChunkMessage;

    let fdkBytes: Uint8Array | undefined;
    let nonceBytes: Uint8Array | undefined;
    let chunkNonce: Uint8Array | undefined;

    try {
      fdkBytes = new Uint8Array(fdk);
      nonceBytes = new Uint8Array(baseNonce);
      if (fdkBytes.byteLength !== FDK_SIZE) {
        throw new Error(`Invalid FDK length: expected ${FDK_SIZE} bytes.`);
      }
      if (nonceBytes.byteLength !== NONCE_SIZE) {
        throw new Error(`Invalid base nonce length: expected ${NONCE_SIZE} bytes.`);
      }
      if (
        !associatedData ||
        associatedData.byteLength < KASUMI_MARKED_HEADER_SIZE ||
        associatedData.byteLength > KASUMI_MARKED_HEADER_SIZE + KASUMI_MAX_RECOVERY_SIZE
      ) {
        throw new Error('Invalid associated data length.');
      }
      if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0) {
        throw new Error(`Invalid chunk index: ${String(chunkIndex)}.`);
      }

      await ensureSodium();

      const chunkBytes = new Uint8Array(encryptedChunk);

      if (chunkBytes.length < MAC_SIZE) {
        throw new Error(`Chunk ${chunkIndex} is too small to contain a MAC tag.`);
      }

      const mac = chunkBytes.subarray(0, MAC_SIZE);
      const ciphertext = chunkBytes.subarray(MAC_SIZE);
      chunkNonce = deriveChunkNonce(nonceBytes, chunkIndex);
      const plaintext = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt_detached(
        null,
        ciphertext,
        mac,
        new Uint8Array(associatedData),
        chunkNonce,
        fdkBytes,
      );

      const aligned =
        plaintext.byteOffset === 0 && plaintext.byteLength === plaintext.buffer.byteLength
          ? plaintext
          : plaintext.slice();
      const transferable = aligned.buffer as ArrayBuffer;
      postMessage({ type: 'CHUNK_DECRYPTED', decryptedChunk: transferable, chunkIndex }, [
        transferable,
      ]);
    } catch (err: unknown) {
      const message =
        err instanceof Error && err.message
          ? err.message
          : typeof err === 'object' &&
              err !== null &&
              'message' in err &&
              typeof (err as { message?: unknown }).message === 'string'
            ? (err as { message: string }).message
            : 'Unknown decryption error.';
      postMessage({
        type: 'ERROR',
        chunkIndex,
        message,
      });
    } finally {
      fdkBytes?.fill(0);
      nonceBytes?.fill(0);
      chunkNonce?.fill(0);
    }
  };
}
