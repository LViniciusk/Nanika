import {
  validateFileDto,
  validateFolderDto,
  type TreeResponse,
  type DriveFileDto,
  type DriveFolderDto,
} from '../api/drive-api';

export interface Catalog {
  owner: string;
  revision: string;
  files: DriveFileDto[];
  folders: DriveFolderDto[];
}

// Bound the transient cost of JSON serialization and the persistent per-account footprint.
const maxRecords = 25_000;
const maxChars = 16 * 1024 * 1024;

function reconcile<T extends { id: number }>(previous: T[], changed: number[], next: T[]) {
  const affected = new Set(changed);
  if (next.some((item) => !affected.has(item.id)))
    throw new Error('INVALID_TREE_RESPONSE: unexpected item');
  if (!affected.size) return previous;
  const updates = new Map(next.map((item) => [item.id, item]));
  const merged: T[] = [];
  for (const item of previous) {
    if (!affected.has(item.id)) merged.push(item);
    else if (updates.has(item.id)) {
      merged.push(updates.get(item.id)!);
      updates.delete(item.id);
    }
  }
  merged.push(...updates.values());
  return merged;
}

export function applyDelta(previous: Catalog, page: TreeResponse): Catalog {
  if (!page.delta || !page.revision || page.has_more)
    throw new Error('INVALID_TREE_RESPONSE: incomplete delta');
  return {
    owner: previous.owner,
    revision: page.revision,
    files: reconcile(previous.files, page.delta.files, page.files),
    folders: reconcile(previous.folders, page.delta.folders, page.folders),
  };
}

async function checksum(text: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash)).join('.');
}

export async function encodeCatalog(snapshot: Catalog) {
  if (snapshot.files.length + snapshot.folders.length > maxRecords) return null;
  // Whitelist wire fields. Never persist presentation data or a session token.
  const data = JSON.stringify({
    owner: snapshot.owner,
    revision: snapshot.revision,
    files: snapshot.files.map(validateFileDto),
    folders: snapshot.folders.map(validateFolderDto),
  });
  if (data.length > maxChars) return null;
  return { data, hash: await checksum(data) };
}

export async function decodeCatalog(owner: string, row: unknown): Promise<Catalog | null> {
  if (
    !row ||
    typeof row !== 'object' ||
    !('data' in row) ||
    !('hash' in row) ||
    typeof row.data !== 'string' ||
    row.data.length > maxChars ||
    (await checksum(row.data)) !== row.hash
  )
    return null;
  const snapshot = JSON.parse(row.data) as Catalog;
  if (
    snapshot.owner !== owner ||
    typeof snapshot.revision !== 'string' ||
    !snapshot.revision ||
    !Array.isArray(snapshot.files) ||
    !Array.isArray(snapshot.folders) ||
    snapshot.files.length + snapshot.folders.length > maxRecords
  )
    return null;
  const files = snapshot.files.map(validateFileDto);
  const folders = snapshot.folders.map(validateFolderDto);
  if (
    new Set(files.map((f) => f.id)).size !== files.length ||
    new Set(folders.map((f) => f.id)).size !== folders.length
  )
    return null;
  return { owner, revision: snapshot.revision, files, folders };
}

function storage(owner: string, record?: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('nanika-drive-catalog', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('accounts');
    request.onblocked = request.onerror = () => reject(new Error('Cache unavailable'));
    request.onsuccess = () => {
      const db = request.result;
      try {
        const tx = db.transaction('accounts', record === undefined ? 'readonly' : 'readwrite');
        const store = tx.objectStore('accounts');
        const op = record === undefined ? store.get(owner) : store.put(record, owner);
        tx.oncomplete = () => resolve(op.result);
        tx.onabort = () => reject(tx.error);
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

export async function readCatalog(owner: string): Promise<Catalog | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      storage(owner).then((row) => decodeCatalog(owner, row)),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 250);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function saveCatalog(snapshot: Catalog, current: () => boolean) {
  if (typeof indexedDB === 'undefined') return;
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!current()) return;
    const row = await encodeCatalog(snapshot);
    if (row && current()) await storage(snapshot.owner, row);
  } catch {
    /* Quota, private browsing and storage failures leave the network path available. */
  }
}
