import { decompress as zstdDecompress } from 'fzstd';
import _sodium from 'libsodium-wrappers-sumo';
import { deriveKey } from './key-derivation';
import {
  FilePurpose,
  KASUMI_CHUNK_PREFIX_SIZE,
  KASUMI_CHUNK_SIZE,
  KASUMI_FIRST_BLOCK_MAX_WIRE_SIZE,
  KASUMI_FILE_HEADER_SIZE,
  KASUMI_FILE_MAGIC,
  KASUMI_HEADER_AD_SIZE,
  KASUMI_MAC_SIZE,
  KASUMI_NONCE_SIZE,
  KasumiBridgeError,
  KeyPurpose,
} from './types';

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

function prepareKeyForSodium(key: Uint8Array): { buffer: Uint8Array; isCopy: boolean } {
  const SodiumCtor = getSodiumCtor();
  if (key.constructor === SodiumCtor) {
    return { buffer: key, isCopy: false };
  }
  const copy = new SodiumCtor(key.length);
  copy.set(key);
  return { buffer: copy, isCopy: true };
}

function prepareBufferForSodium(arr: Uint8Array): Uint8Array {
  const SodiumCtor = getSodiumCtor();
  if (arr.constructor === SodiumCtor) {
    return arr;
  }
  const copy = new SodiumCtor(arr.length);
  copy.set(arr);
  return copy;
}

function keyPurposeForFilePurpose(purpose: FilePurpose): KeyPurpose {
  switch (purpose) {
    case FilePurpose.Content:
      return KeyPurpose.Content;
    case FilePurpose.History:
      return KeyPurpose.History;
    case FilePurpose.Pack:
      return KeyPurpose.Pack;
    case FilePurpose.Activity:
      return KeyPurpose.Activity;
    default:
      return KeyPurpose.Content;
  }
}

export function deriveKasumiChunkNonce(
  baseNonce: Uint8Array,
  chunkIndex: bigint | number,
): Uint8Array {
  if (baseNonce.length !== KASUMI_NONCE_SIZE) {
    throw new KasumiBridgeError(
      'INVALID_ENCODING',
      `Base nonce must be ${KASUMI_NONCE_SIZE} bytes.`,
    );
  }
  const idx = typeof chunkIndex === 'bigint' ? chunkIndex : BigInt(chunkIndex);
  const out = new Uint8Array(baseNonce);
  for (let i = 0; i < 8; i += 1) {
    const pos = KASUMI_NONCE_SIZE - 1 - i;
    out[pos] = (out[pos] ?? 0) ^ Number((idx >> BigInt(i * 8)) & 0xffn);
  }
  return out;
}

export function makeHeaderAd(
  purpose: FilePurpose,
  baseNonce: Uint8Array,
  plaintextSize: bigint,
): Uint8Array {
  if (baseNonce.length !== KASUMI_NONCE_SIZE) {
    throw new KasumiBridgeError(
      'INVALID_ENCODING',
      `Base nonce must be ${KASUMI_NONCE_SIZE} bytes.`,
    );
  }
  const ad = new Uint8Array(KASUMI_HEADER_AD_SIZE);
  ad.set(KASUMI_FILE_MAGIC, 0);
  ad[8] = purpose;
  ad.set(baseNonce, 9);
  const view = new DataView(ad.buffer, ad.byteOffset, ad.byteLength);
  view.setBigUint64(9 + KASUMI_NONCE_SIZE, plaintextSize, true);
  return ad;
}

export function makeChunkAd(
  headerAd: Uint8Array,
  chunkIndex: bigint,
  plainSize: bigint,
  prefix: Uint8Array,
): Uint8Array {
  if (headerAd.length !== KASUMI_HEADER_AD_SIZE || prefix.length !== KASUMI_CHUNK_PREFIX_SIZE) {
    throw new KasumiBridgeError('INVALID_ENCODING', 'Invalid header AD or chunk prefix length.');
  }
  const ad = new Uint8Array(KASUMI_HEADER_AD_SIZE + 16 + KASUMI_CHUNK_PREFIX_SIZE);
  ad.set(headerAd, 0);
  const view = new DataView(ad.buffer, ad.byteOffset, ad.byteLength);
  view.setBigUint64(KASUMI_HEADER_AD_SIZE, chunkIndex, true);
  view.setBigUint64(KASUMI_HEADER_AD_SIZE + 8, plainSize, true);
  ad.set(prefix, KASUMI_HEADER_AD_SIZE + 16);
  return ad;
}

function makeHeaderNonce(baseNonce: Uint8Array): Uint8Array {
  const headerNonce = new Uint8Array(baseNonce);
  headerNonce[0] = (headerNonce[0] ?? 0) ^ 0x80;
  return headerNonce;
}

function validateMagic(ciphertext: Uint8Array): void {
  if (ciphertext.length < KASUMI_FILE_HEADER_SIZE) {
    throw new KasumiBridgeError('INVALID_ENCODING', 'Truncated Kasumi header.');
  }
  const prefixMatch =
    ciphertext[0] === KASUMI_FILE_MAGIC[0] &&
    ciphertext[1] === KASUMI_FILE_MAGIC[1] &&
    ciphertext[2] === KASUMI_FILE_MAGIC[2] &&
    ciphertext[3] === KASUMI_FILE_MAGIC[3] &&
    ciphertext[4] === KASUMI_FILE_MAGIC[4] &&
    ciphertext[5] === KASUMI_FILE_MAGIC[5];
  if (!prefixMatch) {
    throw new KasumiBridgeError('INVALID_MAGIC', 'Invalid Kasumi file magic.');
  }
  if (ciphertext[6] !== KASUMI_FILE_MAGIC[6] || ciphertext[7] !== KASUMI_FILE_MAGIC[7]) {
    throw new KasumiBridgeError(
      'UNSUPPORTED_VERSION',
      `Formato de arquivo do Kasumi incompatível: ${ciphertext[6]}.${ciphertext[7]}.`,
    );
  }
}

export function decryptKasumiBytes(
  ciphertext: Uint8Array,
  masterKey: Uint8Array,
  purpose: FilePurpose = FilePurpose.Content,
): Promise<Uint8Array> {
  return decryptKasumi(ciphertext, masterKey, purpose);
}

export async function decryptKasumiFirstBlock(
  ciphertext: Uint8Array,
  masterKey: Uint8Array,
  objectSize: bigint,
): Promise<Uint8Array> {
  if (ciphertext.length > KASUMI_FIRST_BLOCK_MAX_WIRE_SIZE) {
    throw new KasumiBridgeError('LIMIT_EXCEEDED', 'Kasumi prefix exceeds the first-block limit.');
  }
  return decryptKasumi(ciphertext, masterKey, FilePurpose.Content, objectSize);
}

async function decryptKasumi(
  ciphertext: Uint8Array,
  masterKey: Uint8Array,
  purpose: FilePurpose,
  prefixObjectSize?: bigint,
): Promise<Uint8Array> {
  await ensureSodium();
  validateMagic(ciphertext);

  if (ciphertext[8] !== purpose) {
    throw new KasumiBridgeError(
      'AUTH_FAILED',
      `FilePurpose mismatch: expected ${purpose}, got ${ciphertext[8]}.`,
    );
  }

  const headerAd = ciphertext.subarray(0, KASUMI_HEADER_AD_SIZE);
  const baseNonce = ciphertext.subarray(9, 9 + KASUMI_NONCE_SIZE);
  const view = new DataView(ciphertext.buffer, ciphertext.byteOffset, ciphertext.byteLength);
  const expectedSizeBig = view.getBigUint64(9 + KASUMI_NONCE_SIZE, true);
  if (expectedSizeBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new KasumiBridgeError('LIMIT_EXCEEDED', 'Plaintext size exceeds JS safe integer bounds.');
  }
  const expectedSize = Number(expectedSizeBig);
  const headerMac = ciphertext.subarray(KASUMI_HEADER_AD_SIZE, KASUMI_FILE_HEADER_SIZE);

  const derivedKey = deriveKey(masterKey, keyPurposeForFilePurpose(purpose));
  const preparedKey = prepareKeyForSodium(derivedKey);
  const headerNonce = makeHeaderNonce(baseNonce);

  try {
    try {
      const SodiumCtor = getSodiumCtor();
      _sodium.crypto_aead_xchacha20poly1305_ietf_decrypt_detached(
        null,
        new SodiumCtor(0),
        prepareBufferForSodium(headerMac),
        prepareBufferForSodium(headerAd),
        prepareBufferForSodium(headerNonce),
        preparedKey.buffer,
      );
    } catch {
      throw new KasumiBridgeError('AUTH_FAILED', 'Kasumi header authentication failed.');
    }

    if (prefixObjectSize !== undefined && prefixObjectSize !== expectedSizeBig) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'Kasumi object size mismatch.');
    }
    const outputSize =
      prefixObjectSize === undefined ? expectedSize : Math.min(expectedSize, KASUMI_CHUNK_SIZE);
    const output = new Uint8Array(outputSize);
    let offset = KASUMI_FILE_HEADER_SIZE;
    let totalDecrypted = 0;
    let chunkIndex = 0n;

    while (totalDecrypted < outputSize) {
      const expectedPlainLen = Math.min(KASUMI_CHUNK_SIZE, expectedSize - totalDecrypted);
      const remainingWire = ciphertext.length - offset;
      if (remainingWire < KASUMI_CHUNK_PREFIX_SIZE + KASUMI_MAC_SIZE) {
        throw new KasumiBridgeError('INVALID_ENCODING', 'Truncated Kasumi chunk header.');
      }

      const prefix = ciphertext.subarray(offset, offset + KASUMI_CHUNK_PREFIX_SIZE);
      const flags = prefix[0]!;
      const wireLen = view.getUint32(offset + 1, true);
      offset += KASUMI_CHUNK_PREFIX_SIZE;

      const mac = ciphertext.subarray(offset, offset + KASUMI_MAC_SIZE);
      offset += KASUMI_MAC_SIZE;

      const remainingAfterHeader = ciphertext.length - offset;
      if (flags > 1 || wireLen === 0 || wireLen > remainingAfterHeader) {
        throw new KasumiBridgeError('INVALID_ENCODING', 'Invalid Kasumi chunk length or flags.');
      }
      if (flags === 0 && wireLen !== expectedPlainLen) {
        throw new KasumiBridgeError(
          'INVALID_ENCODING',
          `Uncompressed chunk wire length ${wireLen} does not match expected ${expectedPlainLen}.`,
        );
      }

      const chunkCiphertext = ciphertext.subarray(offset, offset + wireLen);
      offset += wireLen;

      const chunkNonce = deriveKasumiChunkNonce(baseNonce, chunkIndex);
      const chunkAd = makeChunkAd(headerAd, chunkIndex, BigInt(expectedPlainLen), prefix);

      let decryptedPayload: Uint8Array;
      try {
        decryptedPayload = _sodium.crypto_aead_xchacha20poly1305_ietf_decrypt_detached(
          null,
          prepareBufferForSodium(chunkCiphertext),
          prepareBufferForSodium(mac),
          prepareBufferForSodium(chunkAd),
          prepareBufferForSodium(chunkNonce),
          preparedKey.buffer,
        );
      } catch {
        throw new KasumiBridgeError(
          'AUTH_FAILED',
          `Kasumi chunk ${chunkIndex.toString()} authentication failed.`,
        );
      }

      if (flags === 1) {
        let decompressed: Uint8Array;
        try {
          decompressed = zstdDecompress(decryptedPayload);
        } catch (err) {
          throw new KasumiBridgeError(
            'DECOMPRESSION_FAILED',
            `Zstd decompression failed at chunk ${chunkIndex.toString()}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        if (decompressed.length !== expectedPlainLen) {
          throw new KasumiBridgeError(
            'DECOMPRESSION_FAILED',
            `Decompressed chunk size ${decompressed.length} does not match expected ${expectedPlainLen}.`,
          );
        }
        output.set(decompressed, totalDecrypted);
      } else {
        output.set(decryptedPayload, totalDecrypted);
      }

      totalDecrypted += expectedPlainLen;
      chunkIndex += 1n;
    }

    if (outputSize === expectedSize && offset !== ciphertext.length) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'Trailing bytes after Kasumi stream.');
    }

    return output;
  } finally {
    derivedKey.fill(0);
    headerNonce.fill(0);
    if (preparedKey.isCopy) {
      preparedKey.buffer.fill(0);
    }
  }
}

export interface EncryptKasumiOptions {
  baseNonce?: Uint8Array;
  compressChunk?: (plainChunk: Uint8Array) => Uint8Array | null;
}

export async function encryptKasumiBytes(
  plaintext: Uint8Array,
  masterKey: Uint8Array,
  purpose: FilePurpose = FilePurpose.Content,
  options: EncryptKasumiOptions = {},
): Promise<Uint8Array> {
  await ensureSodium();
  const baseNonce =
    options.baseNonce ?? globalThis.crypto.getRandomValues(new Uint8Array(KASUMI_NONCE_SIZE));
  if (baseNonce.length !== KASUMI_NONCE_SIZE) {
    throw new KasumiBridgeError(
      'INVALID_ENCODING',
      `Base nonce must be ${KASUMI_NONCE_SIZE} bytes.`,
    );
  }

  const headerAd = makeHeaderAd(purpose, baseNonce, BigInt(plaintext.length));
  const derivedKey = deriveKey(masterKey, keyPurposeForFilePurpose(purpose));
  const preparedKey = prepareKeyForSodium(derivedKey);
  const headerNonce = makeHeaderNonce(baseNonce);

  try {
    const SodiumCtor = getSodiumCtor();
    const headerLock = _sodium.crypto_aead_xchacha20poly1305_ietf_encrypt_detached(
      new SodiumCtor(0),
      prepareBufferForSodium(headerAd),
      null,
      prepareBufferForSodium(headerNonce),
      preparedKey.buffer,
    );

    const parts: Uint8Array[] = [headerAd, new Uint8Array(headerLock.mac)];
    let totalSize = headerAd.length + KASUMI_MAC_SIZE;
    let offset = 0;
    let chunkIndex = 0n;

    while (offset < plaintext.length) {
      const end = Math.min(plaintext.length, offset + KASUMI_CHUNK_SIZE);
      const plainChunk = plaintext.subarray(offset, end);

      let payload = plainChunk;
      let flags = 0;
      if (options.compressChunk) {
        const compressed = options.compressChunk(plainChunk);
        if (compressed && compressed.length + 32 < plainChunk.length) {
          payload = compressed;
          flags = 1;
        }
      }

      const prefix = new Uint8Array(KASUMI_CHUNK_PREFIX_SIZE);
      prefix[0] = flags;
      new DataView(prefix.buffer).setUint32(1, payload.length, true);

      const chunkNonce = deriveKasumiChunkNonce(baseNonce, chunkIndex);
      const chunkAd = makeChunkAd(headerAd, chunkIndex, BigInt(plainChunk.length), prefix);
      const locked = _sodium.crypto_aead_xchacha20poly1305_ietf_encrypt_detached(
        prepareBufferForSodium(payload),
        prepareBufferForSodium(chunkAd),
        null,
        prepareBufferForSodium(chunkNonce),
        preparedKey.buffer,
      );

      const mac = new Uint8Array(locked.mac);
      const cipher = new Uint8Array(locked.ciphertext);
      parts.push(prefix, mac, cipher);
      totalSize += prefix.length + mac.length + cipher.length;

      offset = end;
      chunkIndex += 1n;
    }

    const result = new Uint8Array(totalSize);
    let cursor = 0;
    for (const part of parts) {
      result.set(part, cursor);
      cursor += part.length;
    }
    return result;
  } finally {
    derivedKey.fill(0);
    headerNonce.fill(0);
    if (preparedKey.isCopy) {
      preparedKey.buffer.fill(0);
    }
  }
}
