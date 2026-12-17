import { type DriveEntry, formatEntryDate, entryTimestamp } from './drive-entry';
import type { DriveApi, DriveFileDto } from '../api/drive-api';
import { applyDelta, type Catalog } from './catalog-sync';

interface CatalogRead {
  driveApi: Pick<DriveApi, 'fetchTree'>;
  owner: string;
  previous: Catalog | null;
  signal: AbortSignal;
  valid: () => boolean;
  canReuse: (previous: Catalog) => boolean;
  decryptedNamesCache: ReadonlyMap<string, string>;
  unlocked: () => boolean;
  previewFolder: number;
  preview?: (folders: DriveEntry[], files: Map<number, DriveEntry>) => Promise<void>;
}

export async function readCatalogPages({
  driveApi,
  owner,
  previous,
  signal,
  valid,
  canReuse,
  decryptedNamesCache,
  unlocked,
  previewFolder,
  preview,
}: CatalogRead) {
  function mapFile(file: DriveFileDto, unlocked: boolean): DriveEntry {
    return {
      id: file.id,
      kind: 'file',
      encryptedName: file.encrypted_name,
      decryptedName: unlocked ? (decryptedNamesCache.get(file.encrypted_name) ?? null) : null,
      parentId: file.folder_id,
      sizeBytes: file.size_bytes,
      isHidden: file.is_hidden,
      mimeType: file.mime_type,
      storageProvider: file.storage_provider,
      externalStorageId: file.external_storage_id,
      encryptedFdk: file.encrypted_fdk,
      hasActivePublicShare: file.has_active_public_share,
      modifiedAt: formatEntryDate(file.updated_at ?? file.created_at),
      modifiedAtMs: entryTimestamp(file.updated_at ?? file.created_at),
    };
  }

  let page = await driveApi.fetchTree({
    ...(previous ? { since: previous.revision } : {}),
    fileLimit: preview ? 100 : 500,
    ...(preview ? { previewFolder } : {}),
    afterId: 0,
    signal,
  });

  if (!valid()) {
    return;
  }

  let snapshot: Catalog | null = null;
  let persist = true;
  if (page.delta) {
    if (!previous) throw new Error('INVALID_TREE_RESPONSE: missing baseline');
    snapshot = applyDelta(previous, page);
    persist = snapshot.files !== previous.files || snapshot.folders !== previous.folders;
    if (!persist && !preview && canReuse(previous)) return { unchanged: true as const, snapshot };
    page = { ...snapshot, has_more: false };
  } else if (page.revision) {
    snapshot = {
      owner,
      revision: page.revision,
      files: [...page.files],
      folders: page.folders,
    };
  }
  const seenFileIds = new Set<number>(page.files.map((f) => f.id));

  const folders: DriveEntry[] = [];
  const unlockedForCache = unlocked();
  for (const f of page.folders) {
    folders.push({
      id: f.id,
      kind: 'folder',
      encryptedName: f.encrypted_name,
      decryptedName: unlockedForCache ? (decryptedNamesCache.get(f.encrypted_name) ?? null) : null,
      ...(f.encrypted_icon
        ? {
            encryptedIcon: f.encrypted_icon,
            folderIcon: unlockedForCache
              ? (decryptedNamesCache.get(f.encrypted_icon) ?? null)
              : null,
          }
        : {}),
      parentId: f.parent_id,
      sizeBytes: 0,
      modifiedAt: formatEntryDate(f.updated_at ?? f.created_at),
      modifiedAtMs: entryTimestamp(f.updated_at ?? f.created_at),
    });
  }

  if (page.has_more && preview) {
    const first = new Map(
      [...page.files, ...(page.previewFiles ?? [])].map((file) => [
        file.id,
        mapFile(file, unlockedForCache),
      ]),
    );
    await preview(folders, first);
    if (!valid()) return;
  }

  // Keep only the validated wire DTOs for differential refreshes.
  // Keep the complete snapshot atomic for search, bulk actions and duplicate checks.
  const parsed = [...folders];
  for (const file of page.files) parsed.push(mapFile(file, unlockedForCache));
  while (page.has_more) {
    if (page.files.length === 0) {
      throw new Error('INVALID_TREE_RESPONSE: has_more=true with empty files page');
    }

    page = await driveApi.fetchTree({
      fileLimit: 500,
      afterId: page.files[page.files.length - 1]!.id,
      includeFolders: false,
      signal,
    });

    if (!valid()) {
      return;
    }

    for (const file of page.files) {
      if (seenFileIds.has(file.id)) {
        throw new Error(
          `INVALID_TREE_RESPONSE: Duplicate file id ${file.id} detected in pagination`,
        );
      }
      snapshot?.files.push(file);
      seenFileIds.add(file.id);
      parsed.push(mapFile(file, unlockedForCache));
    }
  }

  return { unchanged: false as const, snapshot, parsed, seenFileIds, persist };
}
