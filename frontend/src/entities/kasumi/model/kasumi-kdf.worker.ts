/// <reference lib="webworker" />

import { deriveMasterKeyFromPassword } from './key-derivation';

export interface KasumiKdfWorkerRequest {
  password: string;
  saltPassword: string;
}

export interface KasumiKdfWorkerResponse {
  success: boolean;
  key?: Uint8Array;
  error?: string;
}

addEventListener('message', (event: MessageEvent<KasumiKdfWorkerRequest>) => {
  try {
    const { password, saltPassword } = event.data;
    if (typeof password !== 'string' || typeof saltPassword !== 'string') {
      throw new Error('Invalid Kasumi KDF parameters.');
    }
    const key = deriveMasterKeyFromPassword(password, saltPassword);
    postMessage({ success: true, key } satisfies KasumiKdfWorkerResponse);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    postMessage({ success: false, error: message } satisfies KasumiKdfWorkerResponse);
  }
});
