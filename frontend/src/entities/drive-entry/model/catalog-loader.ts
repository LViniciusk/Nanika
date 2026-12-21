import { collectChanges } from './catalog-delta';
import { inheritCatalogSource } from './catalog-pages';
import { type DriveEntry, formatEntryDate, entryTimestamp } from './drive-entry';
import type { DriveApi, DriveFileDto, DriveFolderDto } from '../api/drive-api';
import { applyDelta, type Catalog } from './catalog-sync';

interface CatalogRead {
  driveApi: Pick<DriveApi, 'fetchTree'>;
  owner: string;
  previous: Catalog | null;
  signal: AbortSignal;
  valid: () => boolean;
  reusableView: (previous: Catalog) => DriveEntry[] | null;
  decryptedNamesCache: ReadonlyMap<string, string>;
  unlocked: () => boolean;
  previewFolder: number;
  folderScope?: number;
  progress?: (loaded: number) => void;
  preview?: (
    folders: DriveEntry[],
    files: Map<number, DriveEntry>,
    scope?: number,
  ) => Promise<void>;
}

// reconcile() keeps surviving DTOs in order and appends insertions. Walk the
// two typed ranges once. A replacement (even with the same ID) must be remapped.
function projectDelta<T extends { id: number }>(
  before: readonly T[],
  after: readonly T[],
  kind: DriveEntry['kind'],
  view: readonly DriveEntry[],
  offset: number,
  target: DriveEntry[],
  create: (row: T) => DriveEntry,
) {
  let cursor = 0;
  for (const row of after) {
    while (cursor < before.length && before[cursor]!.id !== row.id) cursor++;
    const existing = view[offset + cursor];
    target.push(
      row === before[cursor] && existing?.kind === kind && existing.id === row.id
        ? existing
        : create(row),
    );
    if (cursor < before.length) cursor++;
  }
}

export async function readCatalogPages({
  driveApi,
  owner,
  previous,
  signal,
  valid,
  reusableView,
  decryptedNamesCache,
  unlocked,
  previewFolder,
  folderScope,
  progress,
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
    ...(folderScope !== undefined ? { folderScope } : preview ? { previewFolder } : {}),
    afterId: 0,
    signal,
  });

  if (!valid()) {
    return;
  }

  if (page.delta && page.has_more) {
    if (!previous) throw Error('INVALID_TREE_RESPONSE: missing baseline');
    const completed = await collectChanges(previous, page, driveApi, signal, valid);
    if (!completed || !valid()) return;
    page = completed;
  }

  if (page.folderMissing) {
    // An old bookmark or a deletion in a second tab no longer has a path.
    page = await driveApi.fetchTree({ folderScope: 0, fileLimit: 100, afterId: 0, signal });
    previous = null;
    if (!valid()) return;
  }
  const scope = page.folderScope;
  const unlockedForCache = unlocked();
  function mapFolder(f: DriveFolderDto): DriveEntry {
    return {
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
    };
  }

  let snapshot: Catalog | null = null;
  let persist = true;
  if (page.delta) {
    if (!previous || previous.scope !== scope)
      throw new Error('INVALID_TREE_RESPONSE: missing baseline');
    snapshot = applyDelta(previous, page);
    persist = snapshot.files !== previous.files || snapshot.folders !== previous.folders;
    const view = !preview && reusableView(previous);
    if (view && view.length === previous.folders.length + previous.files.length) {
      if (!persist) return { unchanged: true as const, snapshot };
      const parsed: DriveEntry[] = [];
      projectDelta(previous.folders, snapshot.folders, 'folder', view, 0, parsed, mapFolder);
      projectDelta(
        previous.files,
        snapshot.files,
        'file',
        view,
        previous.folders.length,
        parsed,
        (file) => mapFile(file, unlockedForCache),
      );
      return { unchanged: false as const, snapshot, parsed, seenFileIds: undefined, persist };
    }
    page = { ...snapshot, has_more: false };
  } else if (page.revision) {
    snapshot = {
      owner,
      ...(scope === undefined ? {} : { scope }),
      revision: page.revision,
      files: [...page.files],
      folders: [...page.folders],
    };
  }
  const seenFileIds = new Set<number>(page.files.map((f) => f.id));

  const folders = page.folders.map(mapFolder);

  if (page.has_more) progress?.(folders.length + page.files.length);
  if (page.has_more && preview) {
    const first = new Map(
      [...page.files, ...(page.previewFiles ?? [])].map((file) => [
        file.id,
        mapFile(file, unlockedForCache),
      ]),
    );
    await preview(folders, first, scope);
    if (!valid()) return;
  }

  // Keep only the validated wire DTOs for differential refreshes.
  // Keep the complete snapshot atomic for search, bulk actions and duplicate checks.
  const seenFolders = new Set(folders.map((f) => f.id));
  const files = page.files.map((file) => mapFile(file, unlockedForCache));
  let fileCursor = 0,
    folderCursor = 0;
  while (page.has_more) {
    if (scope !== undefined) {
      const next = page.scopeCursor;
      if (
        !next ||
        next.files < fileCursor ||
        next.folders < folderCursor ||
        (next.files === fileCursor && next.folders === folderCursor)
      )
        throw Error('INVALID_TREE_RESPONSE: stalled folder cursor');
      fileCursor = next.files;
      folderCursor = next.folders;
    } else {
      if (!page.files.length)
        throw Error('INVALID_TREE_RESPONSE: has_more=true with empty files page');
      fileCursor = page.files.at(-1)!.id;
    }
    page = await driveApi.fetchTree({
      fileLimit: 500,
      afterId: fileCursor,
      ...(scope === undefined
        ? { includeFolders: false }
        : { folderScope: scope, afterFolderId: folderCursor }),
      signal,
    });
    if (!valid()) return;
    if (page.folderScope !== scope || page.folderMissing || page.delta)
      throw Error('INVALID_TREE_RESPONSE: changed folder scope');
    for (const folder of scope === undefined ? [] : page.folders) {
      if (seenFolders.has(folder.id))
        throw Error(
          'INVALID_TREE_RESPONSE: Duplicate folder id ' + folder.id + ' detected in pagination',
        );
      seenFolders.add(folder.id);
      snapshot?.folders.push(folder);
      folders.push(mapFolder(folder));
    }
    for (const file of page.files) {
      if (seenFileIds.has(file.id))
        throw Error(
          'INVALID_TREE_RESPONSE: Duplicate file id ' + file.id + ' detected in pagination',
        );
      snapshot?.files.push(file);
      seenFileIds.add(file.id);
      files.push(mapFile(file, unlockedForCache));
    }
    if (page.has_more) progress?.(folders.length + files.length);
  }
  const parsed = folders.concat(files);
  if (snapshot) inheritCatalogSource(snapshot, previous);
  return { unchanged: false as const, snapshot, parsed, seenFileIds, persist, scope };
}
