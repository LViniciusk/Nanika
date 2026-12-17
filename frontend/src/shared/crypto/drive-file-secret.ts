import { createBLAKE3 } from 'hash-wasm';
import { parallelDigest } from './parallel-digest';
import { KASUMI_CHUNK_SIZE } from './kasumi-format';

const BASE64_32_BYTES = /^[A-Za-z0-9+/]{43}=$/;
const DIGEST_PROGRESS_THROTTLE_MS = 150;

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
  signal?.throwIfAborted();
  let lastProgressAt = 0;
  let previous = 0;
  function progress(end: number) {
    const now = Date.now();
    if (
      onProgress &&
      end > previous &&
      (end >= file.size || now - lastProgressAt >= DIGEST_PROGRESS_THROTTLE_MS)
    ) {
      previous = end;
      lastProgressAt = now;
      onProgress(end, file.size);
    }
  }
  const parallel = await parallelDigest(file, signal, progress);
  signal?.throwIfAborted();
  if (parallel) {
    try {
      return btoa(String.fromCharCode(...parallel));
    } finally {
      parallel.fill(0);
    }
  }
  const state = await createBLAKE3(256);

  for (let offset = 0; offset < file.size; offset += KASUMI_CHUNK_SIZE) {
    signal?.throwIfAborted();
    const end = Math.min(offset + KASUMI_CHUNK_SIZE, file.size);
    const chunk = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    try {
      signal?.throwIfAborted();
      state.update(chunk);
    } finally {
      chunk.fill(0);
    }
    progress(end);
  }

  signal?.throwIfAborted();
  const digest = state.digest('binary');
  try {
    return btoa(String.fromCharCode(...digest));
  } finally {
    digest.fill(0);
  }
}
