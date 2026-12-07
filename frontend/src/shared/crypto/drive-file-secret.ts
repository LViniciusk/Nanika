import _sodium from 'libsodium-wrappers-sumo';
import { KASUMI_CHUNK_SIZE } from './kasumi-format';

const BASE64_32_BYTES = /^[A-Za-z0-9+/]{43}=$/;
const DIGEST_PROGRESS_THROTTLE_MS = 150;

let cachedSodiumCtor: typeof Uint8Array | null = null;

async function ensureSodium(): Promise<typeof Uint8Array> {
  await _sodium.ready;
  if (!cachedSodiumCtor) {
    cachedSodiumCtor = _sodium.randombytes_buf(0).constructor as typeof Uint8Array;
  }
  return cachedSodiumCtor;
}

export function parseDriveFileSecret(value: string): { base64Key: string; digest: string } | null {
  const [base64Key, digest, ...extra] = value.split('.');
  if (
    !base64Key ||
    !BASE64_32_BYTES.test(base64Key) ||
    !digest ||
    !BASE64_32_BYTES.test(digest) ||
    extra.length > 0
  )
    return null;
  return { base64Key, digest };
}

export function decodeDriveFileKey(base64Key: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(base64Key), (character) => character.charCodeAt(0));
}

export function wrapDriveFileSecret(key: Uint8Array, digest: string): string {
  return `${btoa(String.fromCharCode(...key))}.${digest}`;
}

export async function driveFileDigest(
  file: Blob,
  signal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void,
): Promise<string> {
  const SodiumUint8Array = await ensureSodium();
  signal?.throwIfAborted();
  const state = _sodium.crypto_generichash_init(null, 32);
  let lastProgressAt = 0;

  for (let offset = 0; offset < file.size; offset += KASUMI_CHUNK_SIZE) {
    signal?.throwIfAborted();
    const end = Math.min(offset + KASUMI_CHUNK_SIZE, file.size);
    const chunk = new SodiumUint8Array(await file.slice(offset, end).arrayBuffer());
    try {
      signal?.throwIfAborted();
      _sodium.crypto_generichash_update(state, chunk);
    } finally {
      chunk.fill(0);
    }
    if (onProgress) {
      const now = Date.now();
      if (end >= file.size || now - lastProgressAt >= DIGEST_PROGRESS_THROTTLE_MS) {
        lastProgressAt = now;
        onProgress(end, file.size);
      }
    }
  }

  signal?.throwIfAborted();
  const digest = _sodium.crypto_generichash_final(state, 32);
  try {
    return btoa(String.fromCharCode(...digest));
  } finally {
    digest.fill(0);
  }
}
