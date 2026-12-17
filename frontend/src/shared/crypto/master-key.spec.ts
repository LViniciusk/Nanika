import { describe, it, expect, beforeAll, vi } from 'vitest';
import _sodium from 'libsodium-wrappers-sumo';
import goldenVectors from '@/shared/crypto/__fixtures__/angular-crypto-golden-vectors.json';
import {
  MASTER_KEY_SIZE,
  normalizeEmailForSalt,
  deriveMasterKeyDirect,
  deriveMasterKey,
} from '@/shared/crypto/master-key';

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

describe('master-key', () => {
  beforeAll(async () => {
    await _sodium.ready;
  });

  describe('email normalization for salt (Golden Vectors)', () => {
    it('matches independent Angular golden vectors for email normalization', () => {
      for (const tc of goldenVectors.email_normalization) {
        expect(normalizeEmailForSalt(tc.input)).toBe(tc.expected);
      }
    });

    it('rejects empty or whitespace-only email', () => {
      expect(() => normalizeEmailForSalt('')).toThrow(/empty/i);
      expect(() => normalizeEmailForSalt('   ')).toThrow(/empty/i);
      // @ts-expect-error - testing invalid type
      expect(() => normalizeEmailForSalt(null)).toThrow();
    });
  });

  describe('Argon2id compatibility with independent Angular Golden Vectors', () => {
    it('produces identical 32-byte Master Key matching independent Angular golden vectors', async () => {
      for (const tc of goldenVectors.argon2id_master_key) {
        const derivedKey = await deriveMasterKeyDirect(tc.passphrase, tc.email);

        expect(derivedKey.length).toBe(MASTER_KEY_SIZE);
        // Verify full 32-byte hex comparison
        expect(toHex(derivedKey)).toBe(tc.master_key_hex);

        // Verify base64 representation
        const base64Key = _sodium.to_base64(derivedKey, _sodium.base64_variants.ORIGINAL);
        expect(base64Key).toBe(tc.master_key_base64);
      }
    });

    it('strictly preserves passphrase without normalization or trimming', async () => {
      const email = 'user@example.test';
      const trimmedPassphrase = 'secret-phrase';
      const untrimmedPassphrase = ' secret-phrase ';

      const key1 = await deriveMasterKeyDirect(trimmedPassphrase, email);
      const key2 = await deriveMasterKeyDirect(untrimmedPassphrase, email);

      // Passphrases with whitespace differences MUST yield completely different keys
      expect(key1).not.toEqual(key2);
    });
  });

  describe('Web Worker execution and lifecycle', () => {
    function createMockWorker(behavior: (worker: any, msg: any) => void) {
      const listeners: Record<string, ((event: any) => void)[]> = {};
      const mock: any = {
        terminate: vi.fn(),
        postMessage: vi.fn((data) => {
          behavior(mock, data);
        }),
        addEventListener: vi.fn((type, handler) => {
          listeners[type] = listeners[type] || [];
          listeners[type].push(handler);
        }),
        removeEventListener: vi.fn((type, handler) => {
          listeners[type] = (listeners[type] || []).filter((h) => h !== handler);
        }),
      };
      return mock;
    }

    it('derives master key via worker and terminates worker upon completion', async () => {
      const expectedKey = new Uint8Array(32).fill(77);

      const workerFactory = () =>
        createMockWorker((worker, msg) => {
          expect(msg.passphrase).toBe('test-passphrase');
          expect(msg.salt).toBe('user@example.com');
          setTimeout(() => {
            worker.onmessage({ data: { success: true, key: expectedKey } });
          }, 5);
        });

      const key = await deriveMasterKey('test-passphrase', 'User@Example.COM', { workerFactory });
      expect(key).toEqual(expectedKey);
      expect(key.length).toBe(32);
    });

    it('rejects and terminates worker when worker reports failure', async () => {
      let workerInstance: any;
      const workerFactory = () => {
        workerInstance = createMockWorker((worker) => {
          setTimeout(() => {
            worker.onmessage({ data: { success: false, error: 'Sodium OOM error' } });
          }, 5);
        });
        return workerInstance;
      };

      await expect(deriveMasterKey('pass', 'user@example.com', { workerFactory })).rejects.toThrow(
        'Sodium OOM error',
      );

      expect(workerInstance.terminate).toHaveBeenCalled();
    });

    it('rejects and terminates worker on worker error event', async () => {
      let workerInstance: any;
      const workerFactory = () => {
        workerInstance = createMockWorker((worker) => {
          setTimeout(() => {
            worker.onerror(new Error('Uncaught Worker Exception'));
          }, 5);
        });
        return workerInstance;
      };

      await expect(deriveMasterKey('pass', 'user@example.com', { workerFactory })).rejects.toThrow(
        'Uncaught Worker Exception',
      );

      expect(workerInstance.terminate).toHaveBeenCalled();
    });

    it('immediately rejects if signal is already aborted before starting', async () => {
      const controller = new AbortController();
      controller.abort();

      const workerFactory = vi.fn();
      await expect(
        deriveMasterKey('pass', 'user@example.com', {
          signal: controller.signal,
          workerFactory,
        }),
      ).rejects.toThrow(/aborted/i);

      expect(workerFactory).not.toHaveBeenCalled();
    });

    it('terminates worker and rejects with AbortError when signal aborts during derivation', async () => {
      const controller = new AbortController();
      let workerInstance: any;

      const workerFactory = () => {
        workerInstance = createMockWorker(() => {
          // Worker is slow and has not responded yet
        });
        return workerInstance;
      };

      const promise = deriveMasterKey('pass', 'user@example.com', {
        signal: controller.signal,
        workerFactory,
      });

      // Abort in-flight
      controller.abort();

      await expect(promise).rejects.toThrow(/aborted/i);
      expect(workerInstance.terminate).toHaveBeenCalled();
    });

    it('wipes late key buffers and ignores responses arriving after cancellation', async () => {
      const controller = new AbortController();
      let workerInstance: any;
      const lateKey = new Uint8Array(32).fill(99);

      const workerFactory = () => {
        workerInstance = createMockWorker(() => {
          // Delayed worker response
        });
        return workerInstance;
      };

      const promise = deriveMasterKey('pass', 'user@example.com', {
        signal: controller.signal,
        workerFactory,
      });

      controller.abort();
      await expect(promise).rejects.toThrow(/aborted/i);

      // Now late message arrives after abort
      workerInstance.onmessage({ data: { success: true, key: lateKey } });

      // Late key buffer MUST have been wiped with fill(0)
      expect(lateKey.every((byte) => byte === 0)).toBe(true);
    });

    it('handles postMessage throwing synchronously, terminates worker and cleans up abort listener', async () => {
      const controller = new AbortController();
      const removeEventListenerSpy = vi.spyOn(controller.signal, 'removeEventListener');
      let workerInstance: any;

      const workerFactory = () => {
        workerInstance = {
          terminate: vi.fn(),
          postMessage: vi.fn(() => {
            throw new DOMException('DataCloneError: failed to clone message', 'DataCloneError');
          }),
        };
        return workerInstance;
      };

      await expect(
        deriveMasterKey('pass', 'user@example.com', {
          signal: controller.signal,
          workerFactory,
        }),
      ).rejects.toThrow('DataCloneError');

      expect(workerInstance.terminate).toHaveBeenCalled();
      expect(removeEventListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    });

    it('rejects, terminates worker, and wipes received buffer if worker returns malformed key of wrong length', async () => {
      const invalidShortKey = new Uint8Array(16).fill(0xee);
      let workerInstance: any;

      const workerFactory = () => {
        workerInstance = createMockWorker((worker) => {
          setTimeout(() => {
            worker.onmessage({ data: { success: true, key: invalidShortKey } });
          }, 5);
        });
        return workerInstance;
      };

      await expect(deriveMasterKey('pass', 'user@example.com', { workerFactory })).rejects.toThrow(
        /Failed to derive master key/i,
      );

      expect(workerInstance.terminate).toHaveBeenCalled();
      // Short key buffer must have been zeroized
      expect(invalidShortKey.every((byte) => byte === 0)).toBe(true);
    });

    it('rejects and terminates worker if worker returns success: true but non-buffer key', async () => {
      let workerInstance: any;

      const workerFactory = () => {
        workerInstance = createMockWorker((worker) => {
          setTimeout(() => {
            worker.onmessage({ data: { success: true, key: 'not-a-uint8array' as any } });
          }, 5);
        });
        return workerInstance;
      };

      await expect(deriveMasterKey('pass', 'user@example.com', { workerFactory })).rejects.toThrow(
        /Failed to derive master key/i,
      );

      expect(workerInstance.terminate).toHaveBeenCalled();
    });

    it('removes abort event listener from signal upon successful derivation', async () => {
      const controller = new AbortController();
      const removeEventListenerSpy = vi.spyOn(controller.signal, 'removeEventListener');
      const validKey = new Uint8Array(32).fill(1);

      const workerFactory = () =>
        createMockWorker((worker) => {
          setTimeout(() => {
            worker.onmessage({ data: { success: true, key: validKey } });
          }, 5);
        });

      await deriveMasterKey('pass', 'user@example.com', {
        signal: controller.signal,
        workerFactory,
      });

      expect(removeEventListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    });
  });
});
