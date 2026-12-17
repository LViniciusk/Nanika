/// <reference lib="webworker" />

import _sodium from 'libsodium-wrappers-sumo';

export interface WorkerDeriveRequest {
  passphrase: string;
  salt: string;
}

export interface WorkerDeriveResponse {
  success: boolean;
  key?: Uint8Array;
  error?: string;
}

addEventListener('message', async (event: MessageEvent<WorkerDeriveRequest>) => {
  let saltHash: Uint8Array | null = null;
  try {
    const { passphrase, salt } = event.data;
    if (typeof passphrase !== 'string' || typeof salt !== 'string') {
      throw new Error('Invalid derivation parameters');
    }

    await _sodium.ready;

    // Hash salt to 16 bytes using BLAKE2b
    saltHash = _sodium.crypto_generichash(16, salt, null);

    const key = _sodium.crypto_pwhash(
      32,
      passphrase,
      saltHash,
      _sodium.crypto_pwhash_OPSLIMIT_INTERACTIVE,
      _sodium.crypto_pwhash_MEMLIMIT_INTERACTIVE,
      _sodium.crypto_pwhash_ALG_ARGON2ID13,
    );

    // Wipe sensitive transient salt hash buffer
    saltHash.fill(0);
    saltHash = null;

    postMessage({ success: true, key } satisfies WorkerDeriveResponse);
  } catch (err: unknown) {
    if (saltHash) saltHash.fill(0);
    const errorMessage = err instanceof Error ? err.message : String(err);
    postMessage({ success: false, error: errorMessage } satisfies WorkerDeriveResponse);
  }
});
