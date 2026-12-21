/**
 * stream-crypto.worker.ts
 *
 * Phase 2 / Worker 1: Cryptographic decryption worker.
 *
 * Responsibilities:
 *   - Receives a single encrypted chunk (MAC + Ciphertext) together with the
 *     File Data Key (FDK), the base nonce, the chunk index and the associated
 *     header bytes for authenticated Drive chunks.
 *   - Decrypts the chunk using XChaCha20-Poly1305 (libsodium-wrappers-sumo).
 *   - Returns the plaintext bytes via postMessage with a Transferable, so the
 *     ArrayBuffer is moved (zero-copy) back to the caller and is no longer
 *     accessible here.
 *
 * Wire format for incoming chunks (on disk / over the wire):
 *   offset  0 ..  15  MAC  (16 bytes, Poly1305 tag)
 *   offset 16 .. end  Ciphertext (up to 4 MB)
 *
 * The caller is responsible for slicing off the header before sending chunk
 * data to this worker. The marked header and recovery envelope are authenticated
 * as associated data.
 *
 * Message API
 * -----------
 * IN  { type: 'DECRYPT_CHUNK'; encryptedChunk: ArrayBuffer; fdk: ArrayBuffer;
 *       baseNonce: ArrayBuffer; associatedData: ArrayBuffer; chunkIndex: number; }
 *
 * OUT (success) { type: 'CHUNK_DECRYPTED'; decryptedChunk: ArrayBuffer;
 *                 chunkIndex: number; }
 *
 * OUT (error)   { type: 'ERROR'; chunkIndex: number; message: string; }
 */

import _sodium from 'libsodium-wrappers-sumo';
import {
  createStreamCryptoMessageHandler,
  type Sodium,
  type StreamCryptoIncomingMessage,
} from './stream-crypto-protocol';

interface WorkerGlobal {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<StreamCryptoIncomingMessage>) => void) | null;
}

const workerSelf = self as unknown as WorkerGlobal;

const handleMessage = createStreamCryptoMessageHandler(
  (message, transferables = []) => workerSelf.postMessage(message, transferables),
  _sodium as unknown as Sodium,
);

workerSelf.onmessage = (event: MessageEvent<StreamCryptoIncomingMessage>) => {
  void handleMessage(event.data);
};
