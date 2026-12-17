import { clearVideoRanges } from './video-ranges';
import { isRef, watch } from 'vue';
import { vaultSession } from '@/entities/vault/model/vault-session';
import { decodeDriveFileKey, parseDriveFileSecret } from '@/shared/crypto/drive-file-secret';

const MAX_CACHED_FDKS = 256;
const fdkCache = new Map<string, Uint8Array>();

export function clearFdkCache(): void {
  clearVideoRanges();
  for (const cached of fdkCache.values()) {
    cached.fill(0);
  }
  fdkCache.clear();
}

export function evictFdkCache(entryId: number, encryptedFdk: string): void {
  clearVideoRanges();
  const key = `${entryId}:${encryptedFdk}`;
  const cached = fdkCache.get(key);
  if (cached) {
    cached.fill(0);
    fdkCache.delete(key);
  }
}

if (isRef(vaultSession.isUnlocked)) {
  watch(
    vaultSession.isUnlocked,
    (unlocked) => {
      if (!unlocked) {
        clearFdkCache();
      }
    },
    { flush: 'sync' },
  );
}

export async function getCachedEntryFdk(
  entryId: number,
  encryptedFdk: string,
): Promise<Uint8Array> {
  if (!vaultSession.isUnlocked.value) {
    clearFdkCache();
    throw new Error('VAULT_LOCKED');
  }

  const cacheKey = `${entryId}:${encryptedFdk}`;
  const existing = fdkCache.get(cacheKey);
  if (existing) {
    fdkCache.delete(cacheKey);
    fdkCache.set(cacheKey, existing);
    return new Uint8Array(existing);
  }

  const secret = parseDriveFileSecret(await vaultSession.decryptMetadataName(encryptedFdk));
  if (!secret) throw new Error('Chave de criptografia do arquivo inválida.');
  const fdk = decodeDriveFileKey(secret.base64Key);

  if (!vaultSession.isUnlocked.value) {
    fdk.fill(0);
    clearFdkCache();
    throw new Error('VAULT_LOCKED');
  }

  fdkCache.delete(cacheKey);
  fdkCache.set(cacheKey, fdk);
  while (fdkCache.size > MAX_CACHED_FDKS) {
    const oldestKey = fdkCache.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = fdkCache.get(oldestKey);
    evicted?.fill(0);
    fdkCache.delete(oldestKey);
  }

  return new Uint8Array(fdk);
}
