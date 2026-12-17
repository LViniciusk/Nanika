import _sodium from 'libsodium-wrappers-sumo';
import {
  containerSizeFor,
  deriveChunkNonce,
  deriveMetadataNonce,
  DRIVE_FILE_MARKER,
  DRIVE_FILE_MARKER_OFFSET,
  KASUMI_CHUNK_SIZE,
  KASUMI_MAC_SIZE,
  KASUMI_MARKED_HEADER_SIZE,
  KASUMI_MAX_METADATA_SIZE,
  KASUMI_MAX_RECOVERY_SIZE,
  KASUMI_METADATA_PREFIX_SIZE,
  KASUMI_NONCE_SIZE,
} from './kasumi-format';
import { extractKasumiMetadata } from './kasumi-metadata';

export { deriveChunkNonce } from './kasumi-format';
export const NONCE_SIZE = KASUMI_NONCE_SIZE;
export const MAC_SIZE = KASUMI_MAC_SIZE;
export const KEY_SIZE = 32;
export const VAULT_KEY_SIZE = 32;

const BASE64_32_BYTES_REGEX = /^[A-Za-z0-9+/]{43}=$/;

interface PreparedBuffer {
  buffer: Uint8Array;
  isCopy: boolean;
}

let cachedSodiumCtor: typeof Uint8Array | null = null;

async function ensureSodium(): Promise<typeof Uint8Array> {
  await _sodium.ready;
  if (!cachedSodiumCtor) {
    cachedSodiumCtor = _sodium.randombytes_buf(0).constructor as typeof Uint8Array;
  }
  return cachedSodiumCtor;
}

function getSodiumCtor(): typeof Uint8Array {
  if (!cachedSodiumCtor) {
    cachedSodiumCtor = _sodium.randombytes_buf(0).constructor as typeof Uint8Array;
  }
  return cachedSodiumCtor;
}

/**
 * Prepares a key buffer for libsodium execution.
 * When running in mixed-realm environments (such as Vitest JSDOM), allocates a copy
 * using libsodium's internal Uint8Array constructor and flags it for zeroization.
 * When already compatible, avoids allocation and avoids zeroing the caller's key.
 */
function prepareKeyForSodium(key: Uint8Array): PreparedBuffer {
  const SodiumCtor = getSodiumCtor();
  if (key.constructor === SodiumCtor) {
    return { buffer: key, isCopy: false };
  }
  const copy = new SodiumCtor(key.length);
  copy.set(key);
  return { buffer: copy, isCopy: true };
}

/**
 * Wipes exclusively temporary copies created for cross-realm compatibility,
 * leaving the caller's original key intact.
 */
function cleanupKey(prepared: PreparedBuffer | null): void {
  if (prepared?.isCopy) {
    prepared.buffer.fill(0);
  }
}

/**
 * Ensures non-sensitive buffers (nonce, ciphertext slices) match libsodium's realm.
 */
function prepareBufferForSodium(arr: Uint8Array): Uint8Array {
  const SodiumCtor = getSodiumCtor();
  if (arr.constructor === SodiumCtor) {
    return arr;
  }
  const copy = new SodiumCtor(arr.length);
  copy.set(arr);
  return copy;
}

/**
 * Generates a cryptographically random 24-byte Base Nonce for XChaCha20.
 * Utilizes standard Web Crypto CSPRNG available synchronously across all environments.
 */
export function generateBaseNonce(): Uint8Array {
  const nonce = new Uint8Array(NONCE_SIZE);
  globalThis.crypto.getRandomValues(nonce);
  return nonce;
}

/**
 * Hashes a string using Blake2b (for name_hash) and returns a Base64 URL-safe unpadded string.
 */
export async function hashName(name: string): Promise<string> {
  await _sodium.ready;
  const hash = _sodium.crypto_generichash(32, name, null);
  return _sodium.to_base64(hash, _sodium.base64_variants.URLSAFE_NO_PADDING);
}

/**
 * Encrypts a string (e.g. filename, wrapped vault key) using XChaCha20-Poly1305 detached.
 * Always generates a cryptographically random 24-byte nonce via CSPRNG.
 * Format: base64_urlsafe_no_padding( nonce(24) || mac(16) || ciphertext )
 */
export async function encryptName(name: string, key: Uint8Array): Promise<string> {
  await _sodium.ready;
  if (!key || !(key instanceof Uint8Array) || key.length !== KEY_SIZE) {
    throw new Error(`Key must be ${KEY_SIZE} bytes`);
  }

  const nonce = generateBaseNonce();
  let preparedKey: PreparedBuffer | null = null;
  try {
    preparedKey = prepareKeyForSodium(key);
    const safeNonce = prepareBufferForSodium(nonce);

    const encrypted = _sodium.crypto_aead_xchacha20poly1305_ietf_encrypt_detached(
      name,
      null,
      null,
      safeNonce,
      preparedKey.buffer,
    );

    const result = new Uint8Array(NONCE_SIZE + MAC_SIZE + encrypted.ciphertext.length);
    result.set(safeNonce, 0);
    result.set(encrypted.mac, NONCE_SIZE);
    result.set(encrypted.ciphertext, NONCE_SIZE + MAC_SIZE);

    return _sodium.to_base64(result, _sodium.base64_variants.URLSAFE_NO_PADDING);
  } finally {
    cleanupKey(preparedKey);
  }
}

/**
 * Decrypts a string using XChaCha20-Poly1305 detached.
 * Throws on decryption failure (e.g. wrong key, corrupted ciphertext or tampered MAC).
 */
export async function decryptName(ciphertextBase64: string, key: Uint8Array): Promise<string> {
  await _sodium.ready;
  if (!key || !(key instanceof Uint8Array) || key.length !== KEY_SIZE) {
    throw new Error(`Key must be ${KEY_SIZE} bytes`);
  }

  if (typeof ciphertextBase64 !== 'string' || ciphertextBase64.length === 0) {
    throw new Error('Invalid ciphertext length');
  }

  let data: Uint8Array;
  try {
    data = _sodium.from_base64(ciphertextBase64, _sodium.base64_variants.URLSAFE_NO_PADDING);
  } catch {
    throw new Error('Invalid Base64 ciphertext');
  }

  if (data.length < NONCE_SIZE + MAC_SIZE) {
    throw new Error('Invalid ciphertext length');
  }

  const nonce = prepareBufferForSodium(data.subarray(0, NONCE_SIZE));
  const mac = prepareBufferForSodium(data.subarray(NONCE_SIZE, NONCE_SIZE + MAC_SIZE));
  const ciphertext = prepareBufferForSodium(data.subarray(NONCE_SIZE + MAC_SIZE));

  let preparedKey: PreparedBuffer | null = null;
  try {
    preparedKey = prepareKeyForSodium(key);
    const plaintext = _sodium.crypto_aead_xchacha20poly1305_ietf_decrypt_detached(
      null,
      ciphertext,
      mac,
      null,
      nonce,
      preparedKey.buffer,
    );

    return _sodium.to_string(plaintext);
  } finally {
    cleanupKey(preparedKey);
  }
}

/**
 * Encodes a 32-byte Vault Key to standard Base64 representation.
 * Uses native browser/platform encoding to match Angular btoa() behavior without libsodium dependency.
 */
export function encodeVaultKey(key: Uint8Array): string {
  if (!key || !(key instanceof Uint8Array) || key.length !== VAULT_KEY_SIZE) {
    throw new Error(`Vault Key must be ${VAULT_KEY_SIZE} bytes`);
  }
  let binary = '';
  for (let i = 0; i < key.length; i++) {
    binary += String.fromCharCode(key[i]!);
  }
  return btoa(binary);
}

/**
 * Decodes a standard Base64 string into a 32-byte Vault Key.
 * Performs strict Base64 format and 32-byte length validation matching Angular atob() behavior.
 */
export function decodeVaultKey(encodedKey: string): Uint8Array {
  if (typeof encodedKey !== 'string' || encodedKey.trim().length === 0) {
    throw new Error('Invalid vault key format');
  }
  const trimmed = encodedKey.trim();
  if (!BASE64_32_BYTES_REGEX.test(trimmed)) {
    throw new Error('Invalid Base64 encoded key');
  }
  let binary: string;
  try {
    binary = atob(trimmed);
  } catch {
    throw new Error('Invalid Base64 encoded key');
  }
  if (binary.length !== VAULT_KEY_SIZE) {
    throw new Error(`Invalid vault key length: expected ${VAULT_KEY_SIZE} bytes`);
  }
  const key = new Uint8Array(VAULT_KEY_SIZE);
  for (let i = 0; i < binary.length; i++) {
    key[i] = binary.charCodeAt(i);
  }
  return key;
}

/**
 * Wraps (encrypts) a 32-byte Vault Key with a 32-byte Master Key.
 * Always generates a cryptographically random 24-byte nonce via CSPRNG.
 * Ensures libsodium initialization before operation.
 */
export async function wrapVaultKey(vaultKey: Uint8Array, masterKey: Uint8Array): Promise<string> {
  await _sodium.ready;
  const encoded = encodeVaultKey(vaultKey);
  return encryptName(encoded, masterKey);
}

/**
 * Unwraps (decrypts) a Vault Key using the provided 32-byte Master Key.
 * Ensures libsodium initialization before operation.
 */
export async function unwrapVaultKey(
  encryptedVaultKey: string,
  masterKey: Uint8Array,
): Promise<Uint8Array> {
  await _sodium.ready;
  const decrypted = await decryptName(encryptedVaultKey, masterKey);
  return decodeVaultKey(decrypted);
}

export function calculateEncryptedSize(
  plaintextSize: number,
  metadata?: string,
  recoveryEnvelope?: string,
): number {
  if (!Number.isSafeInteger(plaintextSize) || plaintextSize < 0) {
    throw new Error('Invalid plaintext size');
  }
  const encoder = new TextEncoder();
  const recoverySize = recoveryEnvelope ? encoder.encode(recoveryEnvelope).length : 0;
  if (recoverySize > KASUMI_MAX_RECOVERY_SIZE) {
    throw new Error('Kasumi recovery envelope is too large');
  }
  const metadataSize = metadata ? encoder.encode(metadata).length : 0;
  if (metadataSize > KASUMI_MAX_METADATA_SIZE) {
    throw new Error('Kasumi metadata is too large');
  }
  const dataOffset = KASUMI_METADATA_PREFIX_SIZE + recoverySize + metadataSize;
  const encryptedSize = containerSizeFor(dataOffset, plaintextSize);
  if (!Number.isSafeInteger(encryptedSize)) {
    throw new Error('Encrypted size is too large');
  }
  return encryptedSize;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Operation aborted', 'AbortError');
}

export async function* encryptFileParts(
  file: File,
  key: Uint8Array,
  baseNonce: Uint8Array,
  metadata?: string,
  signal?: AbortSignal,
  recoveryEnvelope?: string,
  encryptedOffset = 0,
): AsyncGenerator<Blob> {
  throwIfAborted(signal);
  await _sodium.ready;
  throwIfAborted(signal);
  if (key.length !== KEY_SIZE) {
    throw new Error(`Key must be ${KEY_SIZE} bytes`);
  }
  if (baseNonce.length !== NONCE_SIZE) throw new Error(`Nonce must be ${NONCE_SIZE} bytes`);

  let preparedKey: PreparedBuffer | null = null;
  try {
    preparedKey = prepareKeyForSodium(key);
    const fileSize = file.size;
    const encoder = new TextEncoder();
    const recoveryBytes = encoder.encode(recoveryEnvelope ?? '');
    if (recoveryBytes.length > KASUMI_MAX_RECOVERY_SIZE) {
      throw new Error('Kasumi recovery envelope is too large');
    }
    const metaBytes = encoder.encode(metadata ?? '');
    if (metaBytes.length > KASUMI_MAX_METADATA_SIZE) {
      throw new Error('Kasumi metadata is too large');
    }
    const associatedData = new Uint8Array(KASUMI_MARKED_HEADER_SIZE + recoveryBytes.length);
    const header = new DataView(associatedData.buffer);
    associatedData.set(baseNonce, 0);
    header.setBigUint64(NONCE_SIZE, BigInt(fileSize), true);
    associatedData.set(encoder.encode(DRIVE_FILE_MARKER), DRIVE_FILE_MARKER_OFFSET);
    header.setUint32(DRIVE_FILE_MARKER_OFFSET + 4, metaBytes.length, true);
    header.setUint32(DRIVE_FILE_MARKER_OFFSET + 8, recoveryBytes.length, true);
    if (recoveryBytes.length > 0) {
      associatedData.set(recoveryBytes, KASUMI_MARKED_HEADER_SIZE);
    }
    const metaEncrypted = _sodium.crypto_aead_xchacha20poly1305_ietf_encrypt_detached(
      prepareBufferForSodium(metaBytes),
      associatedData,
      null,
      deriveMetadataNonce(baseNonce),
      preparedKey.buffer,
    );
    const prefix = new Blob([
      associatedData,
      new Uint8Array(metaEncrypted.mac),
      new Uint8Array(metaEncrypted.ciphertext),
    ]);

    if (
      !Number.isSafeInteger(encryptedOffset) ||
      encryptedOffset < 0 ||
      encryptedOffset > containerSizeFor(prefix.size, fileSize)
    ) {
      throw new Error('Invalid encrypted stream offset');
    }
    if (encryptedOffset < prefix.size) yield prefix.slice(encryptedOffset);
    // Transport boundaries can split a tag or ciphertext. Keep the original nonce index.
    const skipped = Math.max(0, encryptedOffset - prefix.size);
    const stride = KASUMI_CHUNK_SIZE + KASUMI_MAC_SIZE;
    let chunkIndex = Math.floor(skipped / stride);
    let offset = chunkIndex * KASUMI_CHUNK_SIZE;
    let trim = skipped % stride;
    while (offset < fileSize) {
      throwIfAborted(signal);
      const chunk = new Uint8Array(
        await file.slice(offset, offset + KASUMI_CHUNK_SIZE).arrayBuffer(),
      );
      let encrypted;
      try {
        throwIfAborted(signal);
        const nonce = prepareBufferForSodium(deriveChunkNonce(baseNonce, chunkIndex));
        encrypted = _sodium.crypto_aead_xchacha20poly1305_ietf_encrypt_detached(
          prepareBufferForSodium(chunk),
          associatedData,
          null,
          nonce,
          preparedKey.buffer,
        );
      } finally {
        chunk.fill(0);
      }
      const part = new Blob([new Uint8Array(encrypted.mac), new Uint8Array(encrypted.ciphertext)]);
      if (trim < part.size) yield part.slice(trim);
      trim = 0;
      offset += KASUMI_CHUNK_SIZE;
      chunkIndex += 1;
    }
  } finally {
    cleanupKey(preparedKey);
  }
}

export async function decryptFileChunk(
  ciphertext: Uint8Array,
  mac: Uint8Array,
  baseNonce: Uint8Array,
  chunkIndex: number,
  key: Uint8Array,
  associatedData: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  await ensureSodium();
  if (key.length !== KEY_SIZE) {
    throw new Error(`Key must be ${KEY_SIZE} bytes`);
  }
  let preparedKey: PreparedBuffer | null = null;
  try {
    preparedKey = prepareKeyForSodium(key);
    const nonce = prepareBufferForSodium(deriveChunkNonce(baseNonce, chunkIndex));
    try {
      const plaintext = _sodium.crypto_aead_xchacha20poly1305_ietf_decrypt_detached(
        null,
        prepareBufferForSodium(ciphertext),
        prepareBufferForSodium(mac),
        associatedData,
        nonce,
        preparedKey.buffer,
      );
      return new Uint8Array(plaintext);
    } catch {
      throw new Error(`Authentication failed at chunk ${chunkIndex}.`);
    }
  } finally {
    cleanupKey(preparedKey);
  }
}

export async function* decryptFileStream(
  encryptedBlob: Blob,
  key: Uint8Array,
  expectedEncryptedSize: number,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array<ArrayBuffer>, void, unknown> {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  await ensureSodium();
  if (key.length !== KEY_SIZE) {
    throw new Error(`Key must be ${KEY_SIZE} bytes`);
  }
  if (
    !Number.isSafeInteger(expectedEncryptedSize) ||
    expectedEncryptedSize < 0 ||
    encryptedBlob.size !== expectedEncryptedSize
  ) {
    throw new Error('File corrupted or truncated');
  }
  let preparedKey: PreparedBuffer | null = null;
  try {
    preparedKey = prepareKeyForSodium(key);
    const { baseNonce, expectedSize, dataOffset, associatedData } = await extractKasumiMetadata(
      encryptedBlob,
      preparedKey.buffer,
      expectedEncryptedSize,
    );
    let offset = dataOffset;

    let chunkIndex = 0;
    let totalDecrypted = 0;
    while (offset < encryptedBlob.size) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const remainingBytes = encryptedBlob.size - offset;
      const expectedPlaintextSize = Math.min(KASUMI_CHUNK_SIZE, expectedSize - totalDecrypted);
      const expectedEncryptedChunkSize = MAC_SIZE + expectedPlaintextSize;
      if (remainingBytes < expectedEncryptedChunkSize) {
        throw new Error('File corrupted or truncated');
      }
      const chunk = new Uint8Array(
        await encryptedBlob.slice(offset, offset + expectedEncryptedChunkSize).arrayBuffer(),
      );
      const nonce = prepareBufferForSodium(deriveChunkNonce(baseNonce, chunkIndex));
      let plaintext: Uint8Array;
      try {
        plaintext = _sodium.crypto_aead_xchacha20poly1305_ietf_decrypt_detached(
          null,
          prepareBufferForSodium(chunk.subarray(MAC_SIZE)),
          prepareBufferForSodium(chunk.subarray(0, MAC_SIZE)),
          associatedData,
          nonce,
          preparedKey.buffer,
        );
      } catch {
        throw new Error(
          `Authentication failed at chunk ${chunkIndex}. File may be malicious or corrupted.`,
        );
      }
      const out = new Uint8Array(plaintext);
      totalDecrypted += out.length;
      offset += expectedEncryptedChunkSize;
      chunkIndex += 1;
      yield out;
    }

    if (totalDecrypted !== expectedSize) {
      throw new Error(`Size mismatch. Expected ${expectedSize}, got ${totalDecrypted}`);
    }
  } finally {
    cleanupKey(preparedKey);
  }
}

export async function decryptFile(
  encryptedBlob: Blob,
  key: Uint8Array,
  expectedEncryptedSize: number,
): Promise<Blob> {
  const decryptedChunks: Blob[] = [];
  for await (const chunk of decryptFileStream(encryptedBlob, key, expectedEncryptedSize)) {
    decryptedChunks.push(new Blob([chunk]));
  }
  return new Blob(decryptedChunks);
}
