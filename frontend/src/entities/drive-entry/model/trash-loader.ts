import type { DriveApi, TrashCursor } from '../api/drive-api';
import type { VaultSession } from '@/entities/vault/model/vault-session';
import { type DriveEntry, getEntryKey, formatEntryDate, entryTimestamp } from './drive-entry';

interface TrashLoad {
  driveApi: Pick<DriveApi, 'fetchTrash'>;
  vaultSession: Pick<VaultSession, 'isUnlocked' | 'decryptMetadataName'>;
  decryptedNamesCache: Map<string, string>;
  signal: AbortSignal;
  currentFolder: () => number | null;
  valid: () => boolean;
  silent?: boolean;
  prepareMetadata: (items: DriveEntry[], valid: () => boolean) => Promise<void>;
  publish: (rows: DriveEntry[]) => void;
}

export async function readTrashPages({
  driveApi,
  vaultSession,
  decryptedNamesCache,
  signal,
  currentFolder,
  valid,
  silent,
  prepareMetadata,
  publish,
}: TrashLoad): Promise<DriveEntry[] | undefined> {
  let cursor: TrashCursor | undefined;
  const parsed: DriveEntry[] = [];
  let lastPublish = -Infinity;
  const seen = new Set<string>();
  do {
    const res = await driveApi.fetchTrash(
      signal,
      cursor ? { cursor } : { preview: currentFolder() ?? 0 },
    );
    if (!valid()) return;
    const page: DriveEntry[] = [];
    for (const item of [...res.folders, ...res.files]) {
      const file = 'folder_id' in item;
      const kind = file ? 'file' : 'folder';
      const key = getEntryKey(kind, item.id);
      if (seen.has(key)) continue;
      seen.add(key);
      page.push({
        id: item.id,
        kind,
        encryptedName: item.encrypted_name,
        decryptedName: null,
        parentId: file ? item.folder_id : item.parent_id,
        sizeBytes: file ? item.size_bytes : 0,
        isTrashRoot: item.is_trash_root,
        modifiedAt: formatEntryDate(item.updated_at),
        modifiedAtMs: entryTimestamp(item.updated_at),
        deletedAt: formatEntryDate(item.deleted_at),
        ...(file
          ? {
              mimeType: item.mime_type,
              storageProvider: item.storage_provider,
              externalStorageId: item.external_storage_id,
              encryptedFdk: item.encrypted_fdk,
            }
          : {}),
      });
    }
    const current = currentFolder();
    const queue = page.filter((entry) =>
      current === null
        ? (entry.isTrashRoot ?? entry.parentId === null)
        : entry.parentId === current || (entry.kind === 'folder' && entry.id === current),
    );
    await decryptTrashRows(queue, { vaultSession, decryptedNamesCache, prepareMetadata, valid });
    if (!valid()) return;
    parsed.push(...page);
    cursor = res.next;
    if (!valid()) return;
    if (!cursor || (!silent && performance.now() - lastPublish >= 80)) {
      publish(parsed);
      lastPublish = performance.now();
    }
    if (cursor) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!valid()) return;
    }
  } while (cursor);
  return parsed;
}

export async function decryptTrashRows(
  queue: DriveEntry[],
  {
    vaultSession,
    decryptedNamesCache,
    prepareMetadata,
    valid,
  }: Pick<TrashLoad, 'vaultSession' | 'decryptedNamesCache' | 'prepareMetadata' | 'valid'>,
) {
  if (queue.length >= 256 && vaultSession.isUnlocked.value && typeof Worker !== 'undefined') {
    await prepareMetadata(queue, valid);
    if (!valid()) return;
  }
  for (let offset = 0; offset < queue.length && vaultSession.isUnlocked.value; offset += 6) {
    const slice = queue.slice(offset, offset + 6);
    const names = await Promise.all(
      slice.map(async (item) => {
        try {
          return (
            decryptedNamesCache.get(item.encryptedName) ??
            (await vaultSession.decryptMetadataName(item.encryptedName))
          );
        } catch {
          return null;
        }
      }),
    );
    if (!valid()) return;
    slice.forEach((item, index) => {
      item.decryptedName = names[index] ?? null;
      if (item.decryptedName !== null)
        decryptedNamesCache.set(item.encryptedName, item.decryptedName);
    });
  }
}
