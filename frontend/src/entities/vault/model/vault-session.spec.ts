import { describe, it, expect, vi, beforeEach } from 'vitest';
import _sodium from 'libsodium-wrappers-sumo';
import { createVaultSession, type VaultSession, SecurityPhraseChangeError } from './vault-session';
import { createAuthState } from '@/entities/session/model/auth-state';
import { type ApiClient, ApiError } from '@/shared/api/api-client';
import { deriveMasterKeyDirect } from '@/shared/crypto/master-key';
import { wrapVaultKey, unwrapVaultKey } from '@/shared/crypto/kasumi-crypto';
import goldenVectors from '@/shared/crypto/__fixtures__/angular-crypto-golden-vectors.json';

describe('VaultSession', () => {
  let authState: ReturnType<typeof createAuthState>;
  let apiClientMock: ApiClient;
  let currentToken: string | null = 'token-alice-1';
  let currentSessionIdentity: { userId: string; jti: string } | null = {
    userId: 'user-100',
    jti: 'jti-alice-1',
  };
  let isVaultInitializedVal = false;
  let sessionInvalidatedCallbacks: Array<() => void> = [];

  const mockAuthSession = {
    getToken: () => currentToken,
    getSessionIdentity: () => currentSessionIdentity,
    isVaultInitialized: () => isVaultInitializedVal,
    setIsVaultInitialized: (val: boolean) => {
      isVaultInitializedVal = val;
    },
    onSessionInvalidated: (cb: () => void) => {
      sessionInvalidatedCallbacks.push(cb);
      return () => {
        sessionInvalidatedCallbacks = sessionInvalidatedCallbacks.filter((c) => c !== cb);
      };
    },
  };

  let vaultSession: VaultSession;

  beforeEach(async () => {
    await _sodium.ready;
    currentToken = 'token-alice-1';
    currentSessionIdentity = { userId: 'user-100', jti: 'jti-alice-1' };
    isVaultInitializedVal = false;
    sessionInvalidatedCallbacks = [];

    authState = createAuthState();
    authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, false);

    apiClientMock = {
      request: vi.fn(),
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      delete: vi.fn(),
    };

    vaultSession = createVaultSession({
      apiClient: apiClientMock,
      authSession: mockAuthSession,
      authState,
      deriveKeyFn: deriveMasterKeyDirect,
    });
  });

  it('locks another tab for the same account and ignores another account marker', async () => {
    const windows = [new EventTarget(), new EventTarget()].map(
      (events) => Object.assign(events, { localStorage, crypto }) as unknown as Window,
    );
    const createTab = (tab: Window) => {
      const tabState = createAuthState();
      tabState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);
      return createVaultSession({
        apiClient: apiClientMock,
        authSession: mockAuthSession,
        authState: tabState,
        deriveKeyFn: async () => new Uint8Array(32).fill(2),
        lockSyncWindow: tab,
      });
    };
    const verification = await wrapVaultKey(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2));
    vi.mocked(apiClientMock.get).mockResolvedValue({ vault_verification: verification });
    const first = createTab(windows[0]!);
    const second = createTab(windows[1]!);
    const key = 'nanika:drive-lock:user-100';
    localStorage.removeItem(key);
    try {
      await Promise.all([first.unlockVault('phrase'), second.unlockVault('phrase')]);
      windows[1]!.dispatchEvent(new StorageEvent('storage', { key: 'nanika:drive-lock:other' }));
      expect(second.isUnlocked.value).toBe(true);
      first.lockVault();
      const marker = localStorage.getItem(key);
      expect(marker).toBeTruthy();
      windows[1]!.dispatchEvent(new StorageEvent('storage', { key, newValue: marker }));
      expect(first.isUnlocked.value).toBe(false);
      expect(second.isUnlocked.value).toBe(false);
      expect(localStorage.getItem(key)).toBe(marker);
      await expect(second.decryptMetadataName('ciphertext')).rejects.toThrow('VAULT_LOCKED');
      await second.unlockVault('phrase');
      windows[1]!.dispatchEvent(new StorageEvent('storage', { key, newValue: marker }));
      expect(second.isUnlocked.value).toBe(true);
      localStorage.setItem(key, 'lock-while-tab-suspended');
      windows[1]!.dispatchEvent(new Event('focus'));
      expect(second.isUnlocked.value).toBe(false);
    } finally {
      localStorage.removeItem(key);
    }
  });

  it('starts metadata workers during derivation and releases them on failed unlock', async () => {
    const terminate = vi.fn();
    vi.stubGlobal(
      'Worker',
      class {
        terminate = terminate;
      },
    );
    try {
      const session = createVaultSession({
        apiClient: apiClientMock,
        authSession: mockAuthSession,
        authState,
        deriveKeyFn: async () => {
          throw new Error('failed derivation');
        },
      });
      await expect(session.unlockVault('phrase')).rejects.toThrow('failed derivation');
      expect(terminate).toHaveBeenCalled();
      expect(session.isUnlocked.value).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe('initialization', () => {
    it('creates vault, persists ciphertext, and sets isUnlocked to true', async () => {
      let savedVerification = '';
      vi.mocked(apiClientMock.post).mockImplementation(async (path, body) => {
        if (path === '/api/vault/init') {
          const payload = body as { operation: string; vault_verification: string };
          expect(payload.operation).toBe('create');
          savedVerification = payload.vault_verification;
          return undefined;
        }
        return undefined;
      });

      expect(vaultSession.isUnlocked.value).toBe(false);
      expect(authState.isUnlocked.value).toBe(false);

      await vaultSession.initializeVault('CorrectHorseBatteryStaple123!');

      expect(vaultSession.isUnlocked.value).toBe(true);
      expect(authState.isUnlocked.value).toBe(true);
      expect(authState.status.value).toBe('unlocked');
      expect(isVaultInitializedVal).toBe(true);
      expect(savedVerification).toBeTruthy();
    });

    it('rejects phrases shorter than 8 characters', async () => {
      await expect(vaultSession.initializeVault('short')).rejects.toThrow(/INVALID_PHRASE/);
      expect(vaultSession.isUnlocked.value).toBe(false);
      expect(apiClientMock.post).not.toHaveBeenCalled();
    });

    it('rejects initialization when vault is already initialized', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      await expect(vaultSession.initializeVault('CorrectHorseBatteryStaple123!')).rejects.toThrow(
        /VAULT_ALREADY_INITIALIZED/,
      );
    });

    it('reconciles ambiguous POST failure if backend actually persisted the candidate ciphertext', async () => {
      let persistedCiphertext = '';
      vi.mocked(apiClientMock.post).mockImplementation(async (_path, body) => {
        const payload = body as { vault_verification: string };
        persistedCiphertext = payload.vault_verification;
        // Simulate network disconnect after backend committed
        throw new ApiError(0, 'Network timeout');
      });

      vi.mocked(apiClientMock.get).mockImplementation(async (path) => {
        if (path === '/api/vault/verification') {
          return { vault_verification: persistedCiphertext };
        }
        return undefined;
      });

      await vaultSession.initializeVault('CorrectHorseBatteryStaple123!');
      expect(vaultSession.isUnlocked.value).toBe(true);
      expect(isVaultInitializedVal).toBe(true);
    });

    it('aborts and zeroes candidate keys if backend returns 409 conflict during create', async () => {
      vi.mocked(apiClientMock.post).mockRejectedValue(
        new ApiError(409, 'VAULT_ALREADY_INITIALIZED'),
      );
      vi.mocked(apiClientMock.get).mockResolvedValue({
        vault_verification: 'already-existing-ciphertext',
      });

      await expect(vaultSession.initializeVault('CorrectHorseBatteryStaple123!')).rejects.toThrow(
        ApiError,
      );

      expect(vaultSession.isUnlocked.value).toBe(false);
    });
  });

  describe('unlock', () => {
    it('unlocks initialized vault with correct phrase and real libsodium', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      // Generate real master key and wrapped vault key
      const phrase = 'MySecretPassphrase2026!';
      const masterKey = await deriveMasterKeyDirect(phrase, 'alice@nanika.test');
      const realVaultKey = new Uint8Array(32);
      realVaultKey.fill(42);
      const wrapped = await wrapVaultKey(realVaultKey, masterKey);
      masterKey.fill(0);

      vi.mocked(apiClientMock.get).mockResolvedValue({ vault_verification: wrapped });

      await vaultSession.unlockVault(phrase);
      expect(vaultSession.isUnlocked.value).toBe(true);
      expect(authState.isUnlocked.value).toBe(true);
    });

    it('rejects incorrect passphrase without exposing crypto details', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const realMasterKey = await deriveMasterKeyDirect('RealPhrase12345!', 'alice@nanika.test');
      const realVaultKey = new Uint8Array(32).fill(7);
      const wrapped = await wrapVaultKey(realVaultKey, realMasterKey);
      realMasterKey.fill(0);

      vi.mocked(apiClientMock.get).mockResolvedValue({ vault_verification: wrapped });

      await expect(vaultSession.unlockVault('WrongPhrase9999!')).rejects.toThrow(
        'WRONG_PASSPHRASE',
      );
      expect(vaultSession.isUnlocked.value).toBe(false);
    });

    it('unlocks Angular golden vector ciphertext accurately', async () => {
      isVaultInitializedVal = true;
      const wrapVector = goldenVectors.vault_key_wrapping[0]!;
      const keyVector = goldenVectors.argon2id_master_key[0]!;
      const phrase = keyVector.passphrase;
      const email = keyVector.email;

      authState.setAuthenticated({ email, name: 'Golden User', picture: '' }, true);

      vi.mocked(apiClientMock.get).mockResolvedValue({
        vault_verification: wrapVector.wrapped_base64_urlsafe,
      });

      await vaultSession.unlockVault(phrase);
      expect(vaultSession.isUnlocked.value).toBe(true);
      expect(authState.isUnlocked.value).toBe(true);
    });
  });

  describe('lockVault', () => {
    it('synchronously wipes vault key, cancels pending ops, and sets isUnlocked to false', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const phrase = 'MySecretPassphrase2026!';
      const masterKey = await deriveMasterKeyDirect(phrase, 'alice@nanika.test');
      const realVaultKey = new Uint8Array(32).fill(11);
      const wrapped = await wrapVaultKey(realVaultKey, masterKey);
      masterKey.fill(0);

      vi.mocked(apiClientMock.get).mockResolvedValue({ vault_verification: wrapped });
      await vaultSession.unlockVault(phrase);
      expect(vaultSession.isUnlocked.value).toBe(true);

      vaultSession.lockVault();
      expect(vaultSession.isUnlocked.value).toBe(false);
      expect(authState.isUnlocked.value).toBe(false);
      expect(authState.status.value).toBe('locked');
    });
  });

  describe('changeSecurityPhrase', () => {
    it('preserves the active vault key byte-by-byte and allows unlocking with the new phrase', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const oldPhrase = 'OldStrongPassphrase123!';
      const newPhrase = 'NewStrongPassphrase456!';

      const oldMasterKey = await deriveMasterKeyDirect(oldPhrase, 'alice@nanika.test');
      const originalVaultKey = new Uint8Array(32);
      for (let i = 0; i < 32; i++) originalVaultKey[i] = i + 1;
      let currentVerification = await wrapVaultKey(originalVaultKey, oldMasterKey);
      oldMasterKey.fill(0);

      vi.mocked(apiClientMock.get).mockImplementation(async (path) => {
        if (path === '/api/vault/verification') {
          return { vault_verification: currentVerification };
        }
        return undefined;
      });

      // 1. Unlock first
      await vaultSession.unlockVault(oldPhrase);
      expect(vaultSession.isUnlocked.value).toBe(true);

      // 2. Change phrase
      vi.mocked(apiClientMock.post).mockImplementation(async (path, body) => {
        if (path === '/api/vault/init') {
          const payload = body as {
            operation: string;
            previous_vault_verification: string;
            vault_verification: string;
          };
          expect(payload.operation).toBe('rotate');
          expect(payload.previous_vault_verification).toBe(currentVerification);
          currentVerification = payload.vault_verification;
          return undefined;
        }
        return undefined;
      });

      await vaultSession.changeSecurityPhrase(oldPhrase, newPhrase);
      expect(vaultSession.isUnlocked.value).toBe(true);

      // 3. Lock
      vaultSession.lockVault();
      expect(vaultSession.isUnlocked.value).toBe(false);

      // 4. Verify old phrase is rejected
      await expect(vaultSession.unlockVault(oldPhrase)).rejects.toThrow('WRONG_PASSPHRASE');

      // 5. Verify new phrase is accepted
      await vaultSession.unlockVault(newPhrase);
      expect(vaultSession.isUnlocked.value).toBe(true);

      // 6. Verify unwrapped key under new phrase is byte-for-byte identical to originalVaultKey
      const newMasterKey = await deriveMasterKeyDirect(newPhrase, 'alice@nanika.test');
      const unwrappedKey = await unwrapVaultKey(currentVerification, newMasterKey);
      newMasterKey.fill(0);
      expect(unwrappedKey).toEqual(originalVaultKey);
    });

    it('does not invoke KDF when verification lookup fails during phrase change and maps HTTP error matrix', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const oldPhrase = 'RealOldPassphrase123!';
      const oldMasterKey = await deriveMasterKeyDirect(oldPhrase, 'alice@nanika.test');
      const originalVaultKey = new Uint8Array(32).fill(99);
      const currentVerification = await wrapVaultKey(originalVaultKey, oldMasterKey);
      oldMasterKey.fill(0);

      let kdfCalls = 0;
      const customSession = createVaultSession({
        authState,
        authSession: mockAuthSession,
        apiClient: apiClientMock,
        deriveKeyFn: async (phrase, email) => {
          kdfCalls++;
          return deriveMasterKeyDirect(phrase, email);
        },
      });

      vi.mocked(apiClientMock.get).mockResolvedValueOnce({
        vault_verification: currentVerification,
      });
      await customSession.unlockVault(oldPhrase);
      expect(customSession.isUnlocked.value).toBe(true);
      expect(kdfCalls).toBe(1);

      // Reset KDF counter after unlock
      kdfCalls = 0;

      // Test verification HTTP error matrix (0 -> NETWORK_UNAVAILABLE, 401 -> SESSION_EXPIRED, 404 -> VAULT_NOT_INITIALIZED, 500 -> SERVER_UNAVAILABLE, 400/403 -> VAULT_UPDATE_FAILED)
      for (const [status, expectedCode] of [
        [0, 'NETWORK_UNAVAILABLE'],
        [401, 'SESSION_EXPIRED'],
        [404, 'VAULT_NOT_INITIALIZED'],
        [500, 'SERVER_UNAVAILABLE'],
        [400, 'VAULT_UPDATE_FAILED'],
        [403, 'VAULT_UPDATE_FAILED'],
      ] as const) {
        vi.mocked(apiClientMock.get).mockRejectedValueOnce(new ApiError(status, 'HTTP Error'));
        await expect(
          customSession.changeSecurityPhrase(oldPhrase, 'NewPassphrase123!'),
        ).rejects.toThrow(expectedCode);
      }

      // Also test malformed verification payloads ({}, null, '', 123) -> VAULT_NOT_INITIALIZED with 0 KDF calls
      for (const badPayload of [
        {},
        { vault_verification: null },
        { vault_verification: '' },
        { vault_verification: 123 },
      ]) {
        vi.mocked(apiClientMock.get).mockResolvedValueOnce(badPayload);
        await expect(
          customSession.changeSecurityPhrase(oldPhrase, 'NewPassphrase123!'),
        ).rejects.toThrow('VAULT_NOT_INITIALIZED');
      }

      // ZERO KDF calls must have occurred when GET failed or returned malformed verification!
      expect(kdfCalls).toBe(0);
      expect(apiClientMock.post).not.toHaveBeenCalled();
      expect(customSession.isUnlocked.value).toBe(true);
    });

    it('keeps the active Vault Key intact when deriving the old or replacement master key fails without posting an update', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const oldPhrase = 'RealOldPassphrase123!';
      const oldMasterKey = await deriveMasterKeyDirect(oldPhrase, 'alice@nanika.test');
      const originalVaultKey = new Uint8Array(32).fill(99);
      const currentVerification = await wrapVaultKey(originalVaultKey, oldMasterKey);
      oldMasterKey.fill(0);

      let failMode: 'none' | 'old' | 'new' = 'none';
      const customSession = createVaultSession({
        authState,
        authSession: mockAuthSession,
        apiClient: apiClientMock,
        deriveKeyFn: async (phrase, email) => {
          if (failMode === 'old' && phrase === oldPhrase) {
            throw new Error('old kdf failed');
          }
          if (failMode === 'new' && phrase !== oldPhrase) {
            throw new Error('new kdf failed');
          }
          return deriveMasterKeyDirect(phrase, email);
        },
      });

      vi.mocked(apiClientMock.get).mockResolvedValue({
        vault_verification: currentVerification,
      });
      await customSession.unlockVault(oldPhrase);

      // 1. Old master key derivation failure
      failMode = 'old';
      await expect(
        customSession.changeSecurityPhrase(oldPhrase, 'NewPassphrase123!'),
      ).rejects.toThrow('CRYPTO_OPERATION_FAILED');
      expect(apiClientMock.post).not.toHaveBeenCalled();
      expect(customSession.isUnlocked.value).toBe(true);

      // 2. Replacement master key derivation failure
      failMode = 'new';
      await expect(
        customSession.changeSecurityPhrase(oldPhrase, 'NewPassphrase123!'),
      ).rejects.toThrow('CRYPTO_OPERATION_FAILED');
      expect(apiClientMock.post).not.toHaveBeenCalled();
      expect(customSession.isUnlocked.value).toBe(true);

      // Verify active Vault Key is still intact and operational
      const encrypted = await customSession.encryptMetadataName('intact.txt');
      expect(await customSession.decryptMetadataName(encrypted)).toBe('intact.txt');
    });

    it('zeroizes transient Master Keys on post-derivation failures (invalid MAC, wrapping error, and POST failure)', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const oldPhrase = 'RealOldPassphrase123!';
      const oldMasterKey = await deriveMasterKeyDirect(oldPhrase, 'alice@nanika.test');
      const originalVaultKey = new Uint8Array(32).fill(99);
      const currentVerification = await wrapVaultKey(originalVaultKey, oldMasterKey);
      oldMasterKey.fill(0);

      const derivedKeys: Uint8Array[] = [];
      let returnBadKeyLengthOnSecondDerive = false;
      const customSession = createVaultSession({
        authState,
        authSession: mockAuthSession,
        apiClient: apiClientMock,
        deriveKeyFn: async (phrase, email) => {
          const k = await deriveMasterKeyDirect(phrase, email);
          if (returnBadKeyLengthOnSecondDerive && derivedKeys.length === 1) {
            // Return a 16-byte buffer so wrapVaultKey rejects with wrapping error, while tracking buffer zeroization
            const badKey = k.slice(0, 16);
            k.fill(0);
            derivedKeys.push(badKey);
            return badKey;
          }
          derivedKeys.push(k);
          return k;
        },
      });

      vi.mocked(apiClientMock.get).mockResolvedValue({
        vault_verification: currentVerification,
      });
      await customSession.unlockVault(oldPhrase);
      derivedKeys.length = 0;

      // 0. Verification during in-flight POST: BOTH oldMasterKey and newMasterKey MUST already be zeroized before POST resolves
      let postDeferredResolve!: () => void;
      const postPromise = new Promise<{ status: number }>((resolve) => {
        postDeferredResolve = () => resolve({ status: 200 });
      });
      vi.mocked(apiClientMock.post).mockImplementationOnce(() => {
        // Assert right here while POST is active in flight:
        expect(derivedKeys).toHaveLength(2);
        expect(Array.from(derivedKeys[0]!)).toEqual(new Array(32).fill(0));
        expect(Array.from(derivedKeys[1]!)).toEqual(new Array(32).fill(0));
        return postPromise as any;
      });

      const changePromise = customSession.changeSecurityPhrase(oldPhrase, 'NewPassphrase123!');
      // Allow microtasks to execute up to apiClient.post
      await Promise.resolve();
      await Promise.resolve();
      postDeferredResolve();
      await changePromise;
      derivedKeys.length = 0;
      vi.mocked(apiClientMock.post).mockClear();

      // 1. Invalid MAC (wrong old phrase): oldMasterKey derived and MUST be zeroized
      await expect(
        customSession.changeSecurityPhrase('WrongOldPhrase123!', 'NewPassphrase123!'),
      ).rejects.toThrow('CURRENT_PHRASE_INCORRECT');
      expect(derivedKeys).toHaveLength(1);
      expect(Array.from(derivedKeys[0]!)).toEqual(new Array(32).fill(0));
      derivedKeys.length = 0;

      // 2. Wrapping failure: BOTH oldMasterKey and newMasterKey derived and MUST be zeroized without POSTing
      returnBadKeyLengthOnSecondDerive = true;
      await expect(
        customSession.changeSecurityPhrase(oldPhrase, 'NewPassphrase123!'),
      ).rejects.toThrow('CRYPTO_OPERATION_FAILED');
      returnBadKeyLengthOnSecondDerive = false;
      expect(derivedKeys).toHaveLength(2);
      expect(Array.from(derivedKeys[0]!)).toEqual(new Array(32).fill(0));
      expect(Array.from(derivedKeys[1]!)).toEqual(new Array(16).fill(0));
      expect(apiClientMock.post).not.toHaveBeenCalled();
      derivedKeys.length = 0;

      // 3. POST failure matrix (and reconciliation confirms not updated): BOTH oldMasterKey and newMasterKey derived and MUST be zeroized
      for (const [status, expectedCode] of [
        [401, 'SESSION_EXPIRED'],
        [0, 'NETWORK_UNAVAILABLE'],
        [400, 'VAULT_UPDATE_FAILED'],
        [403, 'VAULT_UPDATE_FAILED'],
        [404, 'VAULT_UPDATE_FAILED'],
        [500, 'SERVER_UNAVAILABLE'],
      ] as const) {
        derivedKeys.length = 0;
        vi.mocked(apiClientMock.post).mockRejectedValueOnce(new ApiError(status, 'Update error'));
        await expect(
          customSession.changeSecurityPhrase(oldPhrase, 'NewPassphrase123!'),
        ).rejects.toThrow(expectedCode);
        expect(derivedKeys).toHaveLength(2);
        expect(Array.from(derivedKeys[0]!)).toEqual(new Array(32).fill(0));
        expect(Array.from(derivedKeys[1]!)).toEqual(new Array(32).fill(0));
        expect(customSession.isUnlocked.value).toBe(true);
      }
    });

    it('classifies native TypeError (fetch error) as NETWORK_UNAVAILABLE on verification and rotation', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const oldPhrase = 'RealOldPassphrase123!';
      const oldMasterKey = await deriveMasterKeyDirect(oldPhrase, 'alice@nanika.test');
      const originalVaultKey = new Uint8Array(32).fill(99);
      const currentVerification = await wrapVaultKey(originalVaultKey, oldMasterKey);
      oldMasterKey.fill(0);

      let kdfCalls = 0;
      const derivedKeys: Uint8Array[] = [];
      const customSession = createVaultSession({
        authState,
        authSession: mockAuthSession,
        apiClient: apiClientMock,
        deriveKeyFn: async (phrase, email) => {
          kdfCalls++;
          const k = await deriveMasterKeyDirect(phrase, email);
          derivedKeys.push(k);
          return k;
        },
      });

      vi.mocked(apiClientMock.get).mockResolvedValue({
        vault_verification: currentVerification,
      });
      await customSession.unlockVault(oldPhrase);
      kdfCalls = 0;
      derivedKeys.length = 0;

      // 1. Native TypeError on GET /api/vault/verification
      vi.mocked(apiClientMock.get).mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await expect(
        customSession.changeSecurityPhrase(oldPhrase, 'NewPassphrase123!'),
      ).rejects.toThrow('NETWORK_UNAVAILABLE');
      expect(kdfCalls).toBe(0);
      expect(apiClientMock.post).not.toHaveBeenCalled();

      // 2. Native TypeError on POST /api/vault/init (and reconciliation check also fails with TypeError)
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({
        vault_verification: currentVerification,
      });
      vi.mocked(apiClientMock.post).mockRejectedValueOnce(new TypeError('Failed to fetch'));
      vi.mocked(apiClientMock.get).mockRejectedValueOnce(new TypeError('Failed to fetch'));

      await expect(
        customSession.changeSecurityPhrase(oldPhrase, 'NewPassphrase123!'),
      ).rejects.toThrow('NETWORK_UNAVAILABLE');
      expect(kdfCalls).toBe(2);
      expect(derivedKeys).toHaveLength(2);
      expect(Array.from(derivedKeys[0]!)).toEqual(new Array(32).fill(0));
      expect(Array.from(derivedKeys[1]!)).toEqual(new Array(32).fill(0));
      expect(customSession.isUnlocked.value).toBe(true);

      // Verify active Vault Key is still intact and operational
      const encrypted = await customSession.encryptMetadataName('test.txt');
      expect(await customSession.decryptMetadataName(encrypted)).toBe('test.txt');
    });

    it('rejects rotation if old phrase is incorrect', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const oldPhrase = 'RealOldPassphrase123!';
      const oldMasterKey = await deriveMasterKeyDirect(oldPhrase, 'alice@nanika.test');
      const originalVaultKey = new Uint8Array(32).fill(99);
      const currentVerification = await wrapVaultKey(originalVaultKey, oldMasterKey);
      oldMasterKey.fill(0);

      vi.mocked(apiClientMock.get).mockResolvedValue({ vault_verification: currentVerification });
      await vaultSession.unlockVault(oldPhrase);

      await expect(
        vaultSession.changeSecurityPhrase('WrongOldPassphrase!', 'NewPassphrase123!'),
      ).rejects.toThrow(SecurityPhraseChangeError);

      expect(apiClientMock.post).not.toHaveBeenCalled();
    });

    it('rejects rotation when vault is locked', async () => {
      await expect(
        vaultSession.changeSecurityPhrase('OldPhrase12345!', 'NewPhrase12345!'),
      ).rejects.toThrow(/VAULT_LOCKED/);
    });
  });

  describe('concurrency and session isolation', () => {
    it('discards late unlock result if user logs out or session changes before unlock finishes', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const phrase = 'SlowPassphrase2026!';
      const masterKey = await deriveMasterKeyDirect(phrase, 'alice@nanika.test');
      const realVaultKey = new Uint8Array(32).fill(5);
      const wrapped = await wrapVaultKey(realVaultKey, masterKey);
      masterKey.fill(0);

      let resolveVerificationGet: (val: unknown) => void = () => {};
      const pendingGet = new Promise((resolve) => {
        resolveVerificationGet = resolve;
      });

      vi.mocked(apiClientMock.get).mockReturnValue(pendingGet as Promise<unknown>);

      const unlockPromise = vaultSession.unlockVault(phrase);

      // User logs out while GET is in flight
      sessionInvalidatedCallbacks.forEach((cb) => cb());
      currentSessionIdentity = null;
      currentToken = null;
      authState.setUnauthenticated();

      // Now server responds
      resolveVerificationGet({ vault_verification: wrapped });

      await expect(unlockPromise).rejects.toThrow(/VAULT_OPERATION_CANCELLED/);
      expect(vaultSession.isUnlocked.value).toBe(false);
      expect(authState.isUnlocked.value).toBe(false);
    });

    it('aborts previous unlock operation when a new unlock operation starts', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const phrase1 = 'FirstPassphrase123!';
      const phrase2 = 'SecondPassphrase123!';

      let resolveFirstGet: (val: unknown) => void = () => {};
      const firstGet = new Promise((resolve) => {
        resolveFirstGet = resolve;
      });

      vi.mocked(apiClientMock.get).mockReturnValueOnce(firstGet as Promise<unknown>);

      const firstOp = vaultSession.unlockVault(phrase1);

      // Start second operation
      const masterKey2 = await deriveMasterKeyDirect(phrase2, 'alice@nanika.test');
      const vaultKey2 = new Uint8Array(32).fill(22);
      const wrapped2 = await wrapVaultKey(vaultKey2, masterKey2);
      masterKey2.fill(0);

      vi.mocked(apiClientMock.get).mockResolvedValueOnce({ vault_verification: wrapped2 });
      const secondOp = vaultSession.unlockVault(phrase2);

      // Finish first op late
      resolveFirstGet({ vault_verification: 'invalid-or-old' });

      await expect(firstOp).rejects.toThrow(/VAULT_OPERATION_CANCELLED/);
      await secondOp;

      expect(vaultSession.isUnlocked.value).toBe(true);
    });

    it('wipes transient Master Key immediately on unlock success and on verification or decrypt failures', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const phrase = 'RealUnlockPassphrase123!';
      const realMasterKey = await deriveMasterKeyDirect(phrase, 'alice@nanika.test');
      const realVaultKey = new Uint8Array(32).fill(55);
      const wrapped = await wrapVaultKey(realVaultKey, realMasterKey);
      realMasterKey.fill(0);

      const derivedBuffers: Uint8Array[] = [];
      const customSession = createVaultSession({
        authState,
        authSession: mockAuthSession,
        apiClient: apiClientMock,
        deriveKeyFn: async (p, email) => {
          const k = await deriveMasterKeyDirect(p, email);
          derivedBuffers.push(k);
          return k;
        },
      });

      // 1. Verification GET failure wipes derived Master Key
      vi.mocked(apiClientMock.get).mockRejectedValueOnce(new ApiError(500, 'Server down'));
      await expect(customSession.unlockVault(phrase)).rejects.toThrow();
      expect(derivedBuffers).toHaveLength(1);
      expect(Array.from(derivedBuffers[0]!)).toEqual(new Array(32).fill(0));

      // 2. Missing verification value wipes derived Master Key
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({});
      await expect(customSession.unlockVault(phrase)).rejects.toThrow(/VAULT_NOT_INITIALIZED/);
      expect(derivedBuffers).toHaveLength(2);
      expect(Array.from(derivedBuffers[1]!)).toEqual(new Array(32).fill(0));

      // 3. Decrypt failure (wrong phrase) wipes derived Master Key
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({ vault_verification: wrapped });
      await expect(customSession.unlockVault('WrongPhrase12345!')).rejects.toThrow(
        'WRONG_PASSPHRASE',
      );
      expect(derivedBuffers).toHaveLength(3);
      expect(Array.from(derivedBuffers[2]!)).toEqual(new Array(32).fill(0));

      // 4. Successful unlock wipes derived Master Key immediately
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({ vault_verification: wrapped });
      await customSession.unlockVault(phrase);
      expect(derivedBuffers).toHaveLength(4);
      expect(Array.from(derivedBuffers[3]!)).toEqual(new Array(32).fill(0));
      expect(customSession.isUnlocked.value).toBe(true);
    });

    it('preserves active Vault Key when re-unlock fails and replaces it cleanly on successful re-unlock', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const phrase = 'RealUnlockPassphrase123!';
      const masterKey = await deriveMasterKeyDirect(phrase, 'alice@nanika.test');
      const vaultKey1 = new Uint8Array(32).fill(11);
      const vaultKey2 = new Uint8Array(32).fill(22);
      const wrapped1 = await wrapVaultKey(vaultKey1, masterKey);
      const wrapped2 = await wrapVaultKey(vaultKey2, masterKey);
      masterKey.fill(0);

      vi.mocked(apiClientMock.get).mockResolvedValueOnce({ vault_verification: wrapped1 });
      await vaultSession.unlockVault(phrase);
      const cipher1 = await vaultSession.encryptMetadataName('file1.txt');

      // Failed re-unlock preserves active key
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({ vault_verification: wrapped1 });
      await expect(vaultSession.unlockVault('WrongPhrase99999!')).rejects.toThrow(
        'WRONG_PASSPHRASE',
      );
      expect(vaultSession.isUnlocked.value).toBe(true);
      expect(await vaultSession.decryptMetadataName(cipher1)).toBe('file1.txt');

      // Successful re-unlock with new wrapped key replaces active key
      vi.mocked(apiClientMock.get).mockResolvedValueOnce({ vault_verification: wrapped2 });
      await vaultSession.unlockVault(phrase);
      expect(vaultSession.isUnlocked.value).toBe(true);
      await expect(vaultSession.decryptMetadataName(cipher1)).rejects.toThrow();
    });

    it('does not let a failed latest unlock resurrect an older attempt', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const phraseA = 'FirstPassphrase123!';
      const masterA = await deriveMasterKeyDirect(phraseA, 'alice@nanika.test');
      const wrappedA = await wrapVaultKey(new Uint8Array(32).fill(10), masterA);

      let resolveKdfA: (key: Uint8Array) => void = () => {};
      const customSession = createVaultSession({
        authState,
        authSession: mockAuthSession,
        apiClient: apiClientMock,
        deriveKeyFn: (p, email) => {
          if (p === phraseA) {
            return new Promise<Uint8Array>((resolve) => {
              resolveKdfA = resolve;
            });
          }
          return deriveMasterKeyDirect(p, email);
        },
      });

      vi.mocked(apiClientMock.get).mockResolvedValue({ vault_verification: wrappedA });

      const unlockA = customSession.unlockVault(phraseA);
      const unlockB = customSession.unlockVault('WrongPhraseForB123!');

      await expect(unlockB).rejects.toThrow('WRONG_PASSPHRASE');

      resolveKdfA(masterA);
      await expect(unlockA).rejects.toThrow(/VAULT_OPERATION_CANCELLED/);
      expect(customSession.isUnlocked.value).toBe(false);
      expect(Array.from(masterA)).toEqual(new Array(32).fill(0));
    });

    it('preserves vault key and unlocked status when token refresh is for the same session', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const phrase = 'SameSessionPhrase123!';
      const masterKey = await deriveMasterKeyDirect(phrase, 'alice@nanika.test');
      const vaultKey = new Uint8Array(32).fill(33);
      const wrapped = await wrapVaultKey(vaultKey, masterKey);
      masterKey.fill(0);

      vi.mocked(apiClientMock.get).mockResolvedValue({ vault_verification: wrapped });
      await vaultSession.unlockVault(phrase);
      expect(vaultSession.isUnlocked.value).toBe(true);
      expect(authState.isUnlocked.value).toBe(true);

      // Token refreshes: same userId and same jti
      currentToken = 'new-refreshed-token-same-session';
      currentSessionIdentity = { userId: 'user-100', jti: 'jti-alice-1' };
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      // Vault remains unlocked!
      expect(vaultSession.isUnlocked.value).toBe(true);
      expect(authState.isUnlocked.value).toBe(true);
      expect(authState.status.value).toBe('unlocked');
    });

    it('locks vault and zeroes key when token refresh returns a different session identity', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const phrase = 'SessionDiffPhrase123!';
      const masterKey = await deriveMasterKeyDirect(phrase, 'alice@nanika.test');
      const vaultKey = new Uint8Array(32).fill(44);
      const wrapped = await wrapVaultKey(vaultKey, masterKey);
      masterKey.fill(0);

      vi.mocked(apiClientMock.get).mockResolvedValue({ vault_verification: wrapped });
      await vaultSession.unlockVault(phrase);
      expect(vaultSession.isUnlocked.value).toBe(true);

      // Token refreshes with DIFFERENT session (different jti or userId)
      sessionInvalidatedCallbacks.forEach((cb) => cb());
      currentSessionIdentity = { userId: 'user-100', jti: 'jti-alice-2-different' };
      currentToken = 'token-diff';
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      // Vault is locked!
      expect(vaultSession.isUnlocked.value).toBe(false);
      expect(authState.isUnlocked.value).toBe(false);
      expect(authState.status.value).toBe('locked');
    });
  });

  describe('AbortSignal propagation and request cancellation', () => {
    it('passes active AbortSignal with withCredentials to all HTTP requests in initializeVault', async () => {
      let capturedSignal: AbortSignal | undefined;
      vi.mocked(apiClientMock.post).mockImplementation(async (_path, _body, options) => {
        capturedSignal = options?.signal ?? undefined;
        expect(options?.withCredentials).toBe(true);
        return undefined;
      });

      await vaultSession.initializeVault('CorrectHorseBatteryStaple123!');

      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(false);
    });

    it('passes active AbortSignal to HTTP requests in unlockVault and aborts request on lockVault()', async () => {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      let capturedSignal: AbortSignal | undefined;
      let rejectGet: (err: unknown) => void = () => {};

      vi.mocked(apiClientMock.get).mockImplementation((_path, options) => {
        capturedSignal = options?.signal ?? undefined;
        expect(options?.withCredentials).toBe(true);
        return new Promise((_resolve, reject) => {
          rejectGet = reject;
        });
      });

      const unlockPromise = vaultSession.unlockVault('SecretPassphrase123!');
      await vi.waitFor(() => expect(capturedSignal).toBeDefined());
      expect(capturedSignal?.aborted).toBe(false);

      // Lock vault while GET is in flight
      vaultSession.lockVault();
      expect(capturedSignal?.aborted).toBe(true);

      // Server/fetch responds with AbortError
      rejectGet(new Error('AbortError'));

      await expect(unlockPromise).rejects.toThrow(/VAULT_OPERATION_CANCELLED/);
      expect(vaultSession.isUnlocked.value).toBe(false);
    });

    it('aborts in-flight HTTP post during initializeVault on session invalidation and skips reconciliation', async () => {
      let capturedPostSignal: AbortSignal | undefined;
      let rejectPost: (err: unknown) => void = () => {};

      vi.mocked(apiClientMock.post).mockImplementation((_path, _body, options) => {
        capturedPostSignal = options?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          rejectPost = reject;
        });
      });

      const initPromise = vaultSession.initializeVault('CorrectHorseBatteryStaple123!');
      await vi.waitFor(() => expect(capturedPostSignal).toBeDefined());
      expect(capturedPostSignal?.aborted).toBe(false);

      // User session invalidated (e.g. 401 or logout)
      sessionInvalidatedCallbacks.forEach((cb) => cb());
      currentSessionIdentity = null;
      currentToken = null;

      expect(capturedPostSignal?.aborted).toBe(true);

      // Fetch rejects
      rejectPost(new Error('AbortError'));

      await expect(initPromise).rejects.toThrow(/VAULT_OPERATION_CANCELLED/);
      // Reconciliation GET must NOT have been called because operation was cancelled
      expect(apiClientMock.get).not.toHaveBeenCalled();
      expect(vaultSession.isUnlocked.value).toBe(false);
    });

    it('passes active AbortSignal to changeSecurityPhrase requests and aborts when operation cancelled', async () => {
      // First unlock
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);

      const oldPhrase = 'OldSecurityPhrase123!';
      const masterKey = await deriveMasterKeyDirect(oldPhrase, 'alice@nanika.test');
      const realVaultKey = new Uint8Array(32).fill(77);
      const oldWrapped = await wrapVaultKey(realVaultKey, masterKey);
      masterKey.fill(0);

      vi.mocked(apiClientMock.get).mockResolvedValue({ vault_verification: oldWrapped });
      await vaultSession.unlockVault(oldPhrase);
      expect(vaultSession.isUnlocked.value).toBe(true);

      // Now start changeSecurityPhrase
      let capturedRotateSignal: AbortSignal | undefined;
      let rejectRotate: (err: unknown) => void = () => {};

      vi.mocked(apiClientMock.post).mockImplementation((_path, _body, options) => {
        capturedRotateSignal = options?.signal ?? undefined;
        expect(options?.withCredentials).toBe(true);
        return new Promise((_resolve, reject) => {
          rejectRotate = reject;
        });
      });

      const changePromise = vaultSession.changeSecurityPhrase(oldPhrase, 'NewSecurityPhrase456!');
      await vi.waitFor(() => expect(capturedRotateSignal).toBeDefined());
      expect(capturedRotateSignal?.aborted).toBe(false);

      // Cancel via lockVault
      vaultSession.lockVault();
      expect(capturedRotateSignal?.aborted).toBe(true);

      rejectRotate(new Error('AbortError'));

      await expect(changePromise).rejects.toThrow(/VAULT_OPERATION_CANCELLED/);
      expect(vaultSession.isUnlocked.value).toBe(false);
    });
  });
  describe('metadata encryption and decryption', () => {
    async function unlockTestVault(phrase = 'SecurityPhrase123!'): Promise<Uint8Array> {
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);
      const masterKey = await deriveMasterKeyDirect(phrase, 'alice@nanika.test');
      const realVaultKey = new Uint8Array(32).fill(42);
      const wrapped = await wrapVaultKey(realVaultKey, masterKey);
      masterKey.fill(0);

      vi.mocked(apiClientMock.get).mockResolvedValue({ vault_verification: wrapped });
      await vaultSession.unlockVault(phrase);
      return realVaultKey;
    }

    it('throws VAULT_LOCKED if vault is not unlocked', async () => {
      await expect(vaultSession.encryptMetadataName('test.txt')).rejects.toThrow(/VAULT_LOCKED/);
      await expect(vaultSession.decryptMetadataName('some-ciphertext')).rejects.toThrow(
        /VAULT_LOCKED/,
      );
    });

    it('throws USER_CONTEXT_MISSING if session identity is missing', async () => {
      await unlockTestVault();
      currentSessionIdentity = null;

      await expect(vaultSession.encryptMetadataName('test.txt')).rejects.toThrow(
        /USER_CONTEXT_MISSING/,
      );
      await expect(vaultSession.decryptMetadataName('some-ciphertext')).rejects.toThrow(
        /USER_CONTEXT_MISSING/,
      );
    });

    it('encrypts and decrypts metadata names round-trip correctly', async () => {
      await unlockTestVault();

      const name = 'Documentos Importantes 📁.pdf';
      const encrypted = await vaultSession.encryptMetadataName(name);

      expect(typeof encrypted).toBe('string');
      expect(encrypted).not.toBe(name);

      const decrypted = await vaultSession.decryptMetadataName(encrypted);
      expect(decrypted).toBe(name);
    });

    it('decrypts Angular golden vectors correctly when unlocked with expected key', async () => {
      const gv = goldenVectors.xchacha20_poly1305_name_encryption[0];
      if (!gv) throw new Error('Missing golden vector');
      isVaultInitializedVal = true;
      authState.setAuthenticated({ email: 'alice@nanika.test', name: 'Alice', picture: '' }, true);
      const rawKey = _sodium.from_hex(gv.key_hex);
      const masterKey = await deriveMasterKeyDirect('phrase', 'alice@nanika.test');
      const wrapped = await wrapVaultKey(rawKey, masterKey);
      masterKey.fill(0);
      vi.mocked(apiClientMock.get).mockResolvedValue({ vault_verification: wrapped });
      await vaultSession.unlockVault('phrase');

      const decrypted = await vaultSession.decryptMetadataName(gv.ciphertext_base64_urlsafe);
      expect(decrypted).toBe(gv.plaintext);
    });

    it('rejects decryptMetadataName on tampered ciphertext or invalid MAC', async () => {
      await unlockTestVault();

      const encrypted = await vaultSession.encryptMetadataName('Arquivo.txt');
      const tampered = encrypted.slice(0, -4) + 'AAAA';
      await expect(vaultSession.decryptMetadataName(tampered)).rejects.toThrow();
    });

    it('aborts encryptMetadataName and throws if lockVault() is called during async operation', async () => {
      await unlockTestVault();
      const encryptPromise = vaultSession.encryptMetadataName('SensitiveName.docx');
      vaultSession.lockVault();
      expect(vaultSession.isUnlocked.value).toBe(false);

      await expect(encryptPromise).rejects.toThrow(/VAULT_OPERATION_CANCELLED|VAULT_LOCKED/);
    });

    it('aborts decryptMetadataName and throws if lockVault() is called during async operation', async () => {
      await unlockTestVault();
      const encrypted = await vaultSession.encryptMetadataName('SecretFile.txt');

      const decryptPromise = vaultSession.decryptMetadataName(encrypted);
      vaultSession.lockVault();

      await expect(decryptPromise).rejects.toThrow(/VAULT_OPERATION_CANCELLED|VAULT_LOCKED/);
    });
  });

  describe('vaultVerification state lifecycle', () => {
    it('tracks vaultVerification on initialize, unlock, rotate, and clears on lock', async () => {
      let persistedVerification = '';
      vi.mocked(apiClientMock.post).mockImplementation(async (_path, body) => {
        const payload = body as { vault_verification: string };
        persistedVerification = payload.vault_verification;
        return undefined;
      });
      vi.mocked(apiClientMock.get).mockImplementation(async () => ({
        vault_verification: persistedVerification,
      }));

      expect(vaultSession.vaultVerification.value).toBeNull();

      await vaultSession.initializeVault('InitialPhrase123!');
      expect(vaultSession.vaultVerification.value).toBe(persistedVerification);
      expect(persistedVerification).toBeTruthy();

      vaultSession.lockVault();
      expect(vaultSession.vaultVerification.value).toBeNull();

      await vaultSession.unlockVault('InitialPhrase123!');
      expect(vaultSession.vaultVerification.value).toBe(persistedVerification);

      const firstVerification = persistedVerification;
      await vaultSession.changeSecurityPhrase('InitialPhrase123!', 'RotatedPhrase456!');
      expect(persistedVerification).not.toBe(firstVerification);
      expect(vaultSession.vaultVerification.value).toBe(persistedVerification);

      vaultSession.lockVault();
      expect(vaultSession.vaultVerification.value).toBeNull();
    });
  });
});
