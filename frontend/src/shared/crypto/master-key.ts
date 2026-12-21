import { loadSodium } from './sodium';

export const MASTER_KEY_SIZE = 32;
export const SALT_HASH_SIZE = 16;

export interface DeriveMasterKeyOptions {
  signal?: AbortSignal;
  workerFactory?: () => Worker;
}

/**
 * Normalizes email strictly for deterministic salt derivation:
 * trims leading/trailing whitespace and converts to lowercase.
 */
export function normalizeEmailForSalt(email: string): string {
  if (typeof email !== 'string') {
    throw new Error('Invalid email for salt derivation: must be a string');
  }
  const normalized = email.trim().toLowerCase();
  if (normalized.length === 0) {
    throw new Error('Email cannot be empty');
  }
  return normalized;
}

/**
 * Direct Argon2id master key derivation (synchronous/in-thread).
 * Used for testing, golden vector validation, and environments where Web Workers are unavailable.
 */
export async function deriveMasterKeyDirect(
  passphrase: string,
  email: string,
): Promise<Uint8Array> {
  if (typeof passphrase !== 'string') {
    throw new Error('Passphrase must be a string');
  }
  const normalizedEmail = normalizeEmailForSalt(email);

  const { sodium: _sodium } = await loadSodium();
  let saltHash: Uint8Array | null = null;
  try {
    saltHash = _sodium.crypto_generichash(SALT_HASH_SIZE, normalizedEmail, null);
    const key = _sodium.crypto_pwhash(
      MASTER_KEY_SIZE,
      passphrase,
      saltHash,
      _sodium.crypto_pwhash_OPSLIMIT_INTERACTIVE,
      _sodium.crypto_pwhash_MEMLIMIT_INTERACTIVE,
      _sodium.crypto_pwhash_ALG_ARGON2ID13,
    );
    return key;
  } finally {
    if (saltHash) saltHash.fill(0);
  }
}

/**
 * Derives a 32-byte Master Key using libsodium Argon2id13 inside a Web Worker.
 *
 * Normalizes exclusively the email (trim().toLowerCase()) and preserves the passphrase.
 * Supports cancellation via AbortSignal and guarantees worker termination in all conditions.
 */
export function deriveMasterKey(
  passphrase: string,
  email: string,
  options?: DeriveMasterKeyOptions,
): Promise<Uint8Array> {
  if (typeof passphrase !== 'string') {
    return Promise.reject(new Error('Passphrase must be a string'));
  }

  let normalizedEmail: string;
  try {
    normalizedEmail = normalizeEmailForSalt(email);
  } catch (err) {
    return Promise.reject(err);
  }

  if (options?.signal?.aborted) {
    return Promise.reject(new DOMException('Derivation aborted', 'AbortError'));
  }

  return new Promise((resolve, reject) => {
    let worker: Worker | null = null;
    let isTerminated = false;

    function cleanup(): void {
      if (options?.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
      if (worker && !isTerminated) {
        isTerminated = true;
        worker.terminate();
        worker = null;
      }
    }

    function onAbort(): void {
      cleanup();
      reject(new DOMException('Derivation aborted', 'AbortError'));
    }

    try {
      worker = options?.workerFactory
        ? options.workerFactory()
        : new Worker(new URL('./master-key.worker.ts', import.meta.url), { type: 'module' });
    } catch (err) {
      reject(err);
      return;
    }

    if (options?.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    worker.onmessage = ({
      data,
    }: MessageEvent<{ success: boolean; key?: Uint8Array; error?: string }>) => {
      if (isTerminated) {
        // Late response after abort or termination: do not deliver key, wipe buffer if present
        if (data?.key) {
          data.key.fill(0);
        }
        return;
      }

      cleanup();

      if (
        data &&
        data.success &&
        data.key instanceof Uint8Array &&
        data.key.length === MASTER_KEY_SIZE
      ) {
        resolve(data.key);
      } else {
        if (data?.key && data.key instanceof Uint8Array) {
          data.key.fill(0);
        }
        const errorMsg = data?.error || 'Failed to derive master key';
        reject(new Error(errorMsg));
      }
    };

    worker.onerror = (err: ErrorEvent | Error) => {
      if (isTerminated) return;
      cleanup();
      const message =
        err instanceof Error ? err.message : (err as ErrorEvent).message || 'Worker error';
      reject(new Error(message));
    };

    try {
      worker.postMessage({ passphrase, salt: normalizedEmail });
    } catch (err) {
      cleanup();
      reject(err);
    }
  });
}
