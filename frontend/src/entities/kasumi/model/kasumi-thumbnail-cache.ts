import { blake3 } from '@noble/hashes/blake3.js';
import { isSafeThumbnailDataUrl } from '@/shared/utils/safe-media';
import { decryptKasumiBytes, encryptKasumiBytes } from './file-crypto';
import type { KasumiVaultRecord } from '@/entities/kasumi/api/kasumi-api';
import { blake3Hex } from './key-derivation';
import { KASUMI_CHUNK_PREFIX_SIZE, KASUMI_FILE_HEADER_SIZE, KASUMI_MAC_SIZE } from './types';

const DATABASE_NAME = 'nanika-kasumi-thumbnails';
const STORE_NAME = 'thumbnails';
const MAX_ENTRIES = 256;
const MAX_THUMBNAIL_BYTES = 256 * 1024;
const MAX_CIPHERTEXT_BYTES =
  MAX_THUMBNAIL_BYTES + KASUMI_FILE_HEADER_SIZE + KASUMI_CHUNK_PREFIX_SIZE + KASUMI_MAC_SIZE;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface CachedThumbnail {
  key: string;
  ciphertext: Uint8Array;
  storedAt: number;
}

type VaultScope = Pick<KasumiVaultRecord, 'id' | 'root_folder_id'>;

let database: Promise<IDBDatabase | null> | undefined;

function openDatabase(): Promise<IDBDatabase | null> {
  database ??= new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null);
      return;
    }

    const request = indexedDB.open(DATABASE_NAME, 1);
    let blocked = false;
    request.onupgradeneeded = () => {
      request.result
        .createObjectStore(STORE_NAME, { keyPath: 'key' })
        .createIndex('storedAt', 'storedAt');
    };
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) {
        db.close();
        return;
      }
      db.onversionchange = () => {
        db.close();
        database = undefined;
      };
      resolve(db);
    };
    request.onerror = () => resolve(null);
    request.onblocked = () => {
      blocked = true;
      resolve(null);
    };
  });
  return database;
}

function thumbnailKey(masterKey: Uint8Array, vault: VaultScope, hashHex: string): Uint8Array {
  const context = JSON.stringify([
    'nanika/kasumi/video-thumbnail',
    vault.id,
    vault.root_folder_id,
    hashHex,
  ]);
  return blake3(encoder.encode(context), { key: masterKey });
}

export async function readVideoThumbnailCache(
  masterKey: Uint8Array,
  vault: VaultScope,
  hashHex: string,
  isCurrent: () => boolean,
): Promise<string | null> {
  try {
    const db = await openDatabase();
    if (!db || !isCurrent()) return null;
    const key = thumbnailKey(masterKey, vault, hashHex);
    try {
      const row = await new Promise<CachedThumbnail | undefined>((resolve, reject) => {
        const request = db.transaction(STORE_NAME).objectStore(STORE_NAME).get(blake3Hex(key));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      if (!row || !isCurrent() || row.ciphertext.byteLength > MAX_CIPHERTEXT_BYTES) return null;
      const bytes = await decryptKasumiBytes(row.ciphertext, key);
      try {
        const thumbnail = decoder.decode(bytes);
        return isCurrent() && isSafeThumbnailDataUrl(thumbnail) ? thumbnail : null;
      } finally {
        bytes.fill(0);
      }
    } finally {
      key.fill(0);
    }
  } catch {
    return null;
  }
}

export async function writeVideoThumbnailCache(
  masterKey: Uint8Array,
  vault: VaultScope,
  hashHex: string,
  thumbnail: string,
  isCurrent: () => boolean,
): Promise<void> {
  try {
    const db = await openDatabase();
    if (
      !db ||
      !isCurrent() ||
      !isSafeThumbnailDataUrl(thumbnail) ||
      thumbnail.length > MAX_THUMBNAIL_BYTES
    ) {
      return;
    }

    const key = thumbnailKey(masterKey, vault, hashHex);
    const bytes = encoder.encode(thumbnail);
    let row: CachedThumbnail;
    try {
      row = {
        key: blake3Hex(key),
        ciphertext: await encryptKasumiBytes(bytes, key),
        storedAt: Date.now(),
      };
    } finally {
      bytes.fill(0);
      key.fill(0);
    }
    if (!isCurrent()) return;

    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      const store = transaction.objectStore(STORE_NAME);
      store.put(row);
      const count = store.count();
      count.onsuccess = () => {
        let excess = count.result - MAX_ENTRIES;
        if (excess <= 0) return;
        const oldest = store.index('storedAt').openCursor();
        oldest.onsuccess = () => {
          const cursor = oldest.result;
          if (!cursor || excess <= 0) return;
          cursor.delete();
          excess -= 1;
          cursor.continue();
        };
      };
    });
  } catch {
    // Storage availability and quota must not affect the thumbnail already shown.
  }
}
