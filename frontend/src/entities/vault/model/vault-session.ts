import { MetadataPool, type MetadataResult } from '@/shared/crypto/metadata-pool';
import { ref, readonly, type Ref } from 'vue';
import { authState as defaultAuthState, type AuthState } from '@/entities/session/model/auth-state';
import {
  authSession as defaultAuthSession,
  type AuthSession,
  type SessionIdentity,
} from '@/entities/session/api/auth-session';
import { type ApiClient, ApiError } from '@/shared/api/api-client';
import { deriveMasterKey, type DeriveMasterKeyOptions } from '@/shared/crypto/master-key';
import {
  wrapVaultKey,
  unwrapVaultKey,
  encryptName,
  decryptName,
} from '@/shared/crypto/kasumi-crypto';

export type SecurityPhraseErrorCode =
  | 'VAULT_LOCKED'
  | 'USER_CONTEXT_MISSING'
  | 'VAULT_NOT_INITIALIZED'
  | 'VAULT_ALREADY_INITIALIZED'
  | 'CURRENT_PHRASE_INCORRECT'
  | 'SESSION_EXPIRED'
  | 'NETWORK_UNAVAILABLE'
  | 'SERVER_UNAVAILABLE'
  | 'CRYPTO_OPERATION_FAILED'
  | 'VAULT_UPDATE_FAILED';

export class SecurityPhraseChangeError extends Error {
  constructor(readonly code: SecurityPhraseErrorCode) {
    super(code);
    this.name = 'SecurityPhraseChangeError';
  }
}

export interface VaultSessionDependencies {
  apiClient?: ApiClient;
  authSession?: Pick<
    AuthSession,
    | 'getToken'
    | 'getSessionIdentity'
    | 'isVaultInitialized'
    | 'setIsVaultInitialized'
    | 'onSessionInvalidated'
  >;
  authState?: AuthState;
  deriveKeyFn?: (
    passphrase: string,
    email: string,
    options?: DeriveMasterKeyOptions,
  ) => Promise<Uint8Array>;
  getRandomValuesFn?: (array: Uint8Array) => Uint8Array;
  lockSyncWindow?: Window;
}

export interface VaultSession {
  readonly isUnlocked: Readonly<Ref<boolean>>;
  readonly vaultVerification: Readonly<Ref<string | null>>;
  initializeVault: (phrase: string) => Promise<void>;
  unlockVault: (phrase: string) => Promise<void>;
  changeSecurityPhrase: (oldPhrase: string, newPhrase: string) => Promise<void>;
  lockVault: () => void;
  decryptMetadataBatch?: (names: string[]) => Promise<MetadataResult | null>;
  decryptMetadataName: (ciphertext: string) => Promise<string>;
  encryptMetadataName: (name: string) => Promise<string>;
}

export function createVaultSession(deps: VaultSessionDependencies = {}): VaultSession {
  const authSession = deps.authSession ?? defaultAuthSession;
  const authState = deps.authState ?? defaultAuthState;
  const apiClient = deps.apiClient ?? (authSession as AuthSession).getApiClient();
  const deriveKeyFn = deps.deriveKeyFn ?? deriveMasterKey;
  const getRandomValuesFn =
    deps.getRandomValuesFn ?? ((arr: Uint8Array) => globalThis.crypto.getRandomValues(arr));

  const metadataPool = new MetadataPool();
  let activeVaultKey: Uint8Array | null = null;
  let operationGeneration = 0;
  let activeAbortController: AbortController | null = null;

  const isUnlockedRef = ref(false);
  const vaultVerificationRef = ref<string | null>(null);

  function isCurrentSession(expectedSession: SessionIdentity | null): boolean {
    if (!expectedSession || !expectedSession.userId || !expectedSession.jti) {
      return false;
    }
    const current = authSession.getSessionIdentity();
    if (!current) {
      return false;
    }
    return current.userId === expectedSession.userId && current.jti === expectedSession.jti;
  }

  function clearVaultKey(): void {
    metadataPool.close();
    operationGeneration++;
    if (activeAbortController) {
      activeAbortController.abort();
      activeAbortController = null;
    }
    if (activeVaultKey) {
      activeVaultKey.fill(0);
      activeVaultKey = null;
    }
    vaultVerificationRef.value = null;
    isUnlockedRef.value = false;
  }

  const lockWindow = deps.lockSyncWindow;
  let lastLockVersion: string | null = null;

  function lockStorageKey(): string | null {
    const userId = authSession.getSessionIdentity()?.userId;
    return userId ? `nanika:drive-lock:${userId}` : null;
  }

  function readLockVersion(key: string | null): string | null {
    try {
      return key ? (lockWindow?.localStorage.getItem(key) ?? null) : null;
    } catch {
      return null;
    }
  }

  function syncVaultLock(): void {
    const version = readLockVersion(lockStorageKey());
    if (version === lastLockVersion) return;
    lastLockVersion = version;
    clearVaultKey();
  }

  lockWindow?.addEventListener('storage', (event) => {
    if (event.key === lockStorageKey() || event.key === null) syncVaultLock();
  });
  lockWindow?.addEventListener('focus', syncVaultLock);
  lockWindow?.addEventListener('pageshow', syncVaultLock);

  function lockVault(): void {
    clearVaultKey();
    const key = lockStorageKey();
    if (!lockWindow || !key) return;
    try {
      const version = lockWindow.crypto.randomUUID();
      lockWindow.localStorage.setItem(key, version);
      lastLockVersion = version;
    } catch {
      // The current tab is locked even if storage is unavailable.
    }
  }

  authState.bindVaultUnlocked(() => isUnlockedRef.value);
  authState.setOnLockListener(lockVault);
  authSession.onSessionInvalidated(clearVaultKey);

  async function initializeVault(phrase: string): Promise<void> {
    if (typeof phrase !== 'string' || phrase.length < 8) {
      throw new Error('INVALID_PHRASE: Frase deve ter pelo menos 8 caracteres.');
    }

    const sessionIdentity = authSession.getSessionIdentity();
    if (!sessionIdentity || !sessionIdentity.userId || !sessionIdentity.jti) {
      throw new Error('USER_CONTEXT_MISSING: Sessão não autenticada.');
    }

    const email = authState.user.value?.email;
    if (!email) {
      throw new Error('USER_CONTEXT_MISSING: E-mail do usuário não encontrado.');
    }

    if (authSession.isVaultInitialized()) {
      throw new Error('VAULT_ALREADY_INITIALIZED: Cofre já inicializado.');
    }

    const lockKey = lockStorageKey();
    const lockVersion = readLockVersion(lockKey);
    lastLockVersion = lockVersion;

    if (activeAbortController) {
      activeAbortController.abort();
    }
    const generation = ++operationGeneration;
    const controller = new AbortController();
    activeAbortController = controller;

    function assertCurrent(): void {
      if (
        generation !== operationGeneration ||
        readLockVersion(lockKey) !== lockVersion ||
        controller.signal.aborted ||
        !isCurrentSession(sessionIdentity)
      ) {
        throw new Error('VAULT_OPERATION_CANCELLED');
      }
    }

    let candidateVaultKey: Uint8Array | null = null;
    let candidateMasterKey: Uint8Array | null = null;

    try {
      candidateVaultKey = getRandomValuesFn(new Uint8Array(32));

      candidateMasterKey = await deriveKeyFn(phrase, email, {
        signal: controller.signal,
      });
      assertCurrent();

      const wrappedVerification = await wrapVaultKey(candidateVaultKey, candidateMasterKey);
      assertCurrent();

      try {
        await apiClient.post(
          '/api/vault/init',
          {
            operation: 'create',
            vault_verification: wrappedVerification,
          },
          { withCredentials: true, signal: controller.signal },
        );
      } catch (postError) {
        assertCurrent();
        // Reconciliation check for ambiguous POST failure
        try {
          const checkRes = await apiClient.get<{ vault_verification?: unknown }>(
            '/api/vault/verification',
            { withCredentials: true, signal: controller.signal },
          );
          assertCurrent();
          if (
            checkRes &&
            typeof checkRes.vault_verification === 'string' &&
            checkRes.vault_verification === wrappedVerification
          ) {
            // Persisted successfully before network drop
          } else {
            throw postError;
          }
        } catch {
          assertCurrent();
          throw postError;
        }
      }

      assertCurrent();

      metadataPool.close();
      const previousKey = activeVaultKey;
      activeVaultKey = candidateVaultKey;
      candidateVaultKey = null; // ownership moved to activeVaultKey
      previousKey?.fill(0);

      authState.setVaultInitialized(true);
      authSession.setIsVaultInitialized(true);
      vaultVerificationRef.value = wrappedVerification;
      isUnlockedRef.value = true;
    } finally {
      if (candidateMasterKey) {
        candidateMasterKey.fill(0);
      }
      if (candidateVaultKey) {
        candidateVaultKey.fill(0);
      }
      if (activeAbortController === controller) {
        activeAbortController = null;
      }
    }
  }

  async function unlockVault(phrase: string): Promise<void> {
    if (typeof phrase !== 'string' || phrase.length === 0) {
      throw new Error('WRONG_PASSPHRASE');
    }

    const sessionIdentity = authSession.getSessionIdentity();
    if (!sessionIdentity || !sessionIdentity.userId || !sessionIdentity.jti) {
      throw new Error('USER_CONTEXT_MISSING: Sessão não autenticada.');
    }

    const email = authState.user.value?.email;
    if (!email) {
      throw new Error('USER_CONTEXT_MISSING: E-mail do usuário não encontrado.');
    }

    const lockKey = lockStorageKey();
    const lockVersion = readLockVersion(lockKey);
    lastLockVersion = lockVersion;

    if (activeAbortController) {
      activeAbortController.abort();
    }
    const generation = ++operationGeneration;
    const controller = new AbortController();
    activeAbortController = controller;

    function assertCurrent(): void {
      if (
        generation !== operationGeneration ||
        readLockVersion(lockKey) !== lockVersion ||
        controller.signal.aborted ||
        !isCurrentSession(sessionIdentity)
      ) {
        throw new Error('VAULT_OPERATION_CANCELLED');
      }
    }

    let candidateMasterKey: Uint8Array | null = null;
    let candidateVaultKey: Uint8Array | null = null;

    if (!activeVaultKey) metadataPool.warmUp();
    try {
      candidateMasterKey = await deriveKeyFn(phrase, email, {
        signal: controller.signal,
      });
      assertCurrent();

      let res: { vault_verification?: unknown } | null = null;
      try {
        res = await apiClient.get<{ vault_verification?: unknown }>('/api/vault/verification', {
          withCredentials: true,
          signal: controller.signal,
        });
      } catch (getErr) {
        assertCurrent();
        throw getErr;
      }
      assertCurrent();

      const vaultVerification = res?.vault_verification;
      if (typeof vaultVerification !== 'string' || !vaultVerification) {
        throw new Error('VAULT_NOT_INITIALIZED: Drive não inicializado.');
      }

      try {
        candidateVaultKey = await unwrapVaultKey(vaultVerification, candidateMasterKey);
      } catch {
        throw new Error('WRONG_PASSPHRASE');
      }
      assertCurrent();

      if (!candidateVaultKey || candidateVaultKey.length !== 32) {
        throw new Error('WRONG_PASSPHRASE');
      }

      if (activeVaultKey) metadataPool.close();
      const previousKey = activeVaultKey;
      activeVaultKey = candidateVaultKey;
      candidateVaultKey = null; // ownership moved
      previousKey?.fill(0);

      vaultVerificationRef.value = vaultVerification;
      isUnlockedRef.value = true;
    } finally {
      if (candidateMasterKey) {
        candidateMasterKey.fill(0);
      }
      if (candidateVaultKey) {
        candidateVaultKey.fill(0);
      }
      if (activeAbortController === controller) {
        if (!activeVaultKey) metadataPool.close();
        activeAbortController = null;
      }
    }
  }

  function classifyPhraseHttpError(
    error: unknown,
    isVerificationLookup = false,
  ): SecurityPhraseChangeError {
    if (error instanceof TypeError) {
      return new SecurityPhraseChangeError('NETWORK_UNAVAILABLE');
    }
    if (error instanceof ApiError) {
      if (error.status === 401) return new SecurityPhraseChangeError('SESSION_EXPIRED');
      if (error.status === 0) return new SecurityPhraseChangeError('NETWORK_UNAVAILABLE');
      if (error.status >= 500) return new SecurityPhraseChangeError('SERVER_UNAVAILABLE');
      if (isVerificationLookup && error.status === 404) {
        return new SecurityPhraseChangeError('VAULT_NOT_INITIALIZED');
      }
      return new SecurityPhraseChangeError('VAULT_UPDATE_FAILED');
    }
    return new SecurityPhraseChangeError('VAULT_UPDATE_FAILED');
  }

  async function changeSecurityPhrase(oldPhrase: string, newPhrase: string): Promise<void> {
    if (!activeVaultKey || !isUnlockedRef.value) {
      throw new SecurityPhraseChangeError('VAULT_LOCKED');
    }

    if (typeof newPhrase !== 'string' || newPhrase.length < 8) {
      throw new SecurityPhraseChangeError('CRYPTO_OPERATION_FAILED');
    }

    const sessionIdentity = authSession.getSessionIdentity();
    if (!sessionIdentity || !sessionIdentity.userId || !sessionIdentity.jti) {
      throw new SecurityPhraseChangeError('USER_CONTEXT_MISSING');
    }

    const email = authState.user.value?.email;
    if (!email) {
      throw new SecurityPhraseChangeError('USER_CONTEXT_MISSING');
    }

    if (activeAbortController) {
      activeAbortController.abort();
    }
    const generation = ++operationGeneration;
    const controller = new AbortController();
    activeAbortController = controller;

    function assertCurrent(): void {
      if (
        generation !== operationGeneration ||
        controller.signal.aborted ||
        !isCurrentSession(sessionIdentity)
      ) {
        throw new Error('VAULT_OPERATION_CANCELLED');
      }
    }

    let oldMasterKey: Uint8Array | null = null;
    let newMasterKey: Uint8Array | null = null;
    let unwrappedOldVaultKey: Uint8Array | null = null;

    try {
      let currentRes: { vault_verification?: unknown } | null = null;
      try {
        currentRes = await apiClient.get<{ vault_verification?: unknown }>(
          '/api/vault/verification',
          { withCredentials: true, signal: controller.signal },
        );
      } catch (err) {
        assertCurrent();
        throw classifyPhraseHttpError(err, true);
      }
      assertCurrent();

      const previousVerification = currentRes?.vault_verification;
      if (typeof previousVerification !== 'string' || !previousVerification) {
        throw new SecurityPhraseChangeError('VAULT_NOT_INITIALIZED');
      }

      try {
        try {
          oldMasterKey = await deriveKeyFn(oldPhrase, email, {
            signal: controller.signal,
          });
        } catch {
          throw new SecurityPhraseChangeError('CRYPTO_OPERATION_FAILED');
        }
        assertCurrent();

        try {
          unwrappedOldVaultKey = await unwrapVaultKey(previousVerification, oldMasterKey);
        } catch {
          throw new SecurityPhraseChangeError('CURRENT_PHRASE_INCORRECT');
        }
        assertCurrent();

        // Constant-time-like byte-by-byte check with activeVaultKey
        let match = unwrappedOldVaultKey.length === activeVaultKey.length;
        for (let i = 0; i < activeVaultKey.length; i++) {
          if (unwrappedOldVaultKey[i] !== activeVaultKey[i]) {
            match = false;
          }
        }
        unwrappedOldVaultKey.fill(0);
        unwrappedOldVaultKey = null;

        if (!match) {
          throw new SecurityPhraseChangeError('CURRENT_PHRASE_INCORRECT');
        }
      } finally {
        if (oldMasterKey) {
          oldMasterKey.fill(0);
          oldMasterKey = null;
        }
        if (unwrappedOldVaultKey) {
          unwrappedOldVaultKey.fill(0);
          unwrappedOldVaultKey = null;
        }
      }

      let newVerification: string;
      try {
        try {
          newMasterKey = await deriveKeyFn(newPhrase, email, {
            signal: controller.signal,
          });
        } catch {
          throw new SecurityPhraseChangeError('CRYPTO_OPERATION_FAILED');
        }
        assertCurrent();

        try {
          newVerification = await wrapVaultKey(activeVaultKey, newMasterKey);
        } catch {
          throw new SecurityPhraseChangeError('CRYPTO_OPERATION_FAILED');
        }
        assertCurrent();
      } finally {
        if (newMasterKey) {
          newMasterKey.fill(0);
          newMasterKey = null;
        }
      }

      try {
        await apiClient.post(
          '/api/vault/init',
          {
            operation: 'rotate',
            previous_vault_verification: previousVerification,
            vault_verification: newVerification,
          },
          { withCredentials: true, signal: controller.signal },
        );
      } catch (postError) {
        assertCurrent();
        // Reconciliation check
        try {
          const checkRes = await apiClient.get<{ vault_verification?: unknown }>(
            '/api/vault/verification',
            { withCredentials: true, signal: controller.signal },
          );
          assertCurrent();
          if (
            checkRes &&
            typeof checkRes.vault_verification === 'string' &&
            checkRes.vault_verification === newVerification
          ) {
            // Persisted successfully before drop
          } else {
            throw classifyPhraseHttpError(postError);
          }
        } catch (checkErr) {
          assertCurrent();
          if (checkErr instanceof SecurityPhraseChangeError) {
            throw checkErr;
          }
          throw classifyPhraseHttpError(postError);
        }
      }

      assertCurrent();
      vaultVerificationRef.value = newVerification;
    } finally {
      const activeOld = oldMasterKey as Uint8Array | null;
      if (activeOld) {
        activeOld.fill(0);
      }
      const activeNew = newMasterKey as Uint8Array | null;
      if (activeNew) {
        activeNew.fill(0);
      }
      const activeUnwrapped = unwrappedOldVaultKey as Uint8Array | null;
      if (activeUnwrapped) {
        activeUnwrapped.fill(0);
      }
      if (activeAbortController === controller) {
        activeAbortController = null;
      }
    }
  }

  async function encryptMetadataName(name: string): Promise<string> {
    if (!isUnlockedRef.value || !activeVaultKey) {
      throw new Error('VAULT_LOCKED');
    }
    const sessionSnapshot = authSession.getSessionIdentity();
    if (!sessionSnapshot || !sessionSnapshot.userId || !sessionSnapshot.jti) {
      throw new Error('USER_CONTEXT_MISSING');
    }
    const currentGeneration = operationGeneration;

    let tempKey: Uint8Array | null = null;
    try {
      tempKey = new Uint8Array(activeVaultKey);
      const encrypted = await encryptName(name, tempKey);

      if (
        operationGeneration !== currentGeneration ||
        !isUnlockedRef.value ||
        !isCurrentSession(sessionSnapshot)
      ) {
        throw new Error('VAULT_OPERATION_CANCELLED');
      }

      return encrypted;
    } finally {
      if (tempKey) {
        tempKey.fill(0);
      }
    }
  }

  async function decryptMetadataBatch(names: string[]) {
    if (typeof Worker === 'undefined') return null;
    const session = authSession.getSessionIdentity();
    const generation = operationGeneration;
    if (!activeVaultKey || !isUnlockedRef.value || !isCurrentSession(session)) return null;
    const result = await metadataPool.process(names, activeVaultKey);
    if (generation !== operationGeneration || !isUnlockedRef.value || !isCurrentSession(session))
      return null;
    return result;
  }

  async function decryptMetadataName(ciphertext: string): Promise<string> {
    if (!isUnlockedRef.value || !activeVaultKey) {
      throw new Error('VAULT_LOCKED');
    }
    const sessionSnapshot = authSession.getSessionIdentity();
    if (!sessionSnapshot || !sessionSnapshot.userId || !sessionSnapshot.jti) {
      throw new Error('USER_CONTEXT_MISSING');
    }
    const currentGeneration = operationGeneration;

    let tempKey: Uint8Array | null = null;
    try {
      tempKey = new Uint8Array(activeVaultKey);
      const decrypted = await decryptName(ciphertext, tempKey);

      if (
        operationGeneration !== currentGeneration ||
        !isUnlockedRef.value ||
        !isCurrentSession(sessionSnapshot)
      ) {
        throw new Error('VAULT_OPERATION_CANCELLED');
      }

      return decrypted;
    } finally {
      if (tempKey) {
        tempKey.fill(0);
      }
    }
  }

  return {
    isUnlocked: readonly(isUnlockedRef),
    vaultVerification: readonly(vaultVerificationRef),
    initializeVault,
    unlockVault,
    changeSecurityPhrase,
    lockVault,
    decryptMetadataBatch,
    decryptMetadataName,
    encryptMetadataName,
  };
}

export const vaultSession = createVaultSession({
  lockSyncWindow: typeof window === 'undefined' ? undefined : window,
});
