import { blake3Hex } from './key-derivation';

const TTL = 15 * 60_000;
const CAPACITY = 64 * 1024 * 1024;
const MAX_RECORDS = 64;
type Meta = { key: string; bytes: number; stored: number };
let database: Promise<IDBDatabase> | undefined;
let writing = 0;

// Persist original authenticated ciphertext only. Never store the object path,
// vault keys, decoded content, names, credentials or public share information.
export function cacheIdentity(vaultId: number, path: string) {
  return blake3Hex(new TextEncoder().encode('kasumi/cipher/' + vaultId + '/' + path));
}
function validMeta(meta: Meta, now: number) {
  return (
    Number.isSafeInteger(meta.bytes) &&
    meta.bytes > 0 &&
    meta.bytes <= CAPACITY &&
    Number.isSafeInteger(meta.stored) &&
    meta.stored <= now &&
    meta.stored > now - TTL
  );
}

function open() {
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('nanika-kasumi-playback', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('parts');
      req.result.createObjectStore('metadata', { keyPath: 'key' });
    };
    req.onerror = req.onblocked = () => {
      database = undefined;
      reject(new Error('Cache unavailable'));
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        database = undefined;
      };
      resolve(db);
    };
  }));
}

export async function readCiphertext(key: string): Promise<Uint8Array | null> {
  if (typeof indexedDB === 'undefined') return null;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const lookup = async () => {
    const db = await open();
    return new Promise<Uint8Array | null>((resolve, reject) => {
      const tx = db.transaction(['metadata', 'parts']);
      const info = tx.objectStore('metadata').get(key);
      tx.onabort = () => reject(tx.error);
      info.onsuccess = () => {
        const meta: Meta | undefined = info.result;
        if (!meta || meta.key !== key || !validMeta(meta, Date.now())) {
          resolve(null);
          return;
        }
        const content = tx.objectStore('parts').get(key);
        content.onsuccess = () => {
          const data = content.result;
          resolve(data instanceof Uint8Array && data.byteLength === meta.bytes ? data : null);
        };
      };
    });
  };
  try {
    return await Promise.race([
      lookup(),
      new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), 75);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export async function storeCiphertext(key: string, encrypted: Uint8Array | null) {
  if (
    typeof indexedDB === 'undefined' ||
    (encrypted && (encrypted.byteLength > CAPACITY || writing >= 2))
  )
    return;
  writing++;
  try {
    const db = await open();
    const tx = db.transaction(['metadata', 'parts'], 'readwrite');
    const metadata = tx.objectStore('metadata'),
      parts = tx.objectStore('parts');
    const now = Date.now();
    const all = metadata.getAll();
    all.onsuccess = () => {
      let bytes = encrypted?.byteLength ?? 0;
      let count = encrypted ? 1 : 0;
      const rows: Meta[] = all.result;
      const keys = new Set(rows.map((row) => row.key));
      const stored = parts.getAllKeys();
      stored.onsuccess = () => {
        for (const id of stored.result)
          if (id !== key && (typeof id !== 'string' || !keys.has(id))) parts.delete(id);
      };
      if (!encrypted) parts.delete(key);
      for (const row of rows.sort((a, b) => b.stored - a.stored)) {
        if (
          row.key === key ||
          !validMeta(row, now) ||
          bytes + row.bytes > CAPACITY ||
          count >= MAX_RECORDS
        ) {
          metadata.delete(row.key);
          parts.delete(row.key);
        } else {
          bytes += row.bytes;
          count++;
        }
      }
      if (encrypted) {
        metadata.put({ key, stored: now, bytes: encrypted.byteLength });
        parts.put(encrypted, key);
      }
    };
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    // Private mode, quota exhaustion and evictions must not interrupt playback.
  } finally {
    writing--;
  }
}
