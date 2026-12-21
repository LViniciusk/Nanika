import { computed, watch, type ComputedRef } from 'vue';
import { normalizeSearchText } from '@/shared/utils/search-text';
import { sortEntries } from '../lib/file-list-sort';
import { getEntryKey, type DriveEntry } from './drive-entry';
import type { DriveState } from './drive-state';

type Listing = Pick<
  DriveState,
  | 'entries'
  | 'trashEntries'
  | 'currentFolderId'
  | 'searchQuery'
  | 'selectedKeys'
  | 'sortColumn'
  | 'sortDirection'
  | 'foldersMode'
  | 'viewMode'
> & {
  folderById: ComputedRef<Map<number, DriveEntry>>;
  childrenByParentId: ComputedRef<Map<number | null, DriveEntry[]>>;
};
type SearchName = { name: string; normalized: string; key?: string };

export function createDriveListing({
  entries,
  trashEntries,
  currentFolderId,
  searchQuery,
  selectedKeys,
  sortColumn,
  sortDirection,
  foldersMode,
  viewMode,
  folderById,
  childrenByParentId,
}: Listing) {
  let searchNames = new WeakMap<DriveEntry, SearchName>();
  let order: DriveEntry[] | undefined;
  let orderedNames: string[] | undefined;
  watch(
    [entries, sortColumn, sortDirection, foldersMode],
    () => {
      order = undefined;
      orderedNames = undefined;
    },
    { flush: 'sync' },
  );

  function clearSearch() {
    searchNames = new WeakMap();
    order = undefined;
    orderedNames = undefined;
  }
  function rememberName(entry: DriveEntry, name: SearchName) {
    searchNames.set(entry, name);
  }
  function indexedKey(entry: DriveEntry, name: string) {
    const saved = searchNames.get(entry);
    return saved?.name === name ? saved.key : undefined;
  }

  // Keep normalized names only in the unlocked session and invalidate on rename.
  const normalizedSearchQuery = computed(() => normalizeSearchText(searchQuery.value.trim()));

  function normalizedName(entry: DriveEntry): string {
    const name = entry.decryptedName;
    if (!name) return '';
    let saved = searchNames.get(entry);
    if (saved?.name !== name) {
      saved = { name, normalized: normalizeSearchText(name) };
      searchNames.set(entry, saved);
    }
    return saved.normalized;
  }

  function matchesSearch(entry: DriveEntry, query: string) {
    return !query || normalizedName(entry).includes(query);
  }

  function filterOrdered(rows: DriveEntry[], query: string) {
    // Reuse the strings from metadata workers. Do not retain an incomplete
    // projection while background decryption is still filling the window.
    const names = orderedNames ?? new Array<string>(rows.length);
    const results: DriveEntry[] = [];
    let complete = true;
    for (let i = 0; i < rows.length; i++) {
      const value = names[i] ?? (names[i] = normalizedName(rows[i]!));
      if (!value) complete = false;
      if (value.includes(query)) results.push(rows[i]!);
    }
    if (complete) orderedNames = names;
    return results;
  }

  const currentEntries = computed<DriveEntry[]>(() => {
    const folderId = currentFolderId.value;
    const query = normalizedSearchQuery.value;
    const source = entries.value;
    const column = sortColumn.value,
      direction = sortDirection.value,
      mode = foldersMode.value;
    if (query) {
      // Filtering preserves a known global order. Avoid sorting the same
      // 100k results on each keystroke or indexing a partial folder as global.
      if (order) return filterOrdered(order, query);
      const matching = source.filter((entry) => !entry.isHidden && matchesSearch(entry, query));
      const sorted = sortEntries(matching, column, direction, mode);
      if (matching.length === source.length) order = sorted;
      return sorted;
    }
    const directChildren = childrenByParentId.value.get(folderId) ?? [];
    const all = directChildren.length === source.length;
    const sorted = all && order ? order : sortEntries(directChildren, column, direction, mode);
    if (all) order = sorted;
    if (viewMode.value !== 'drive' || folderId === null) return sorted;

    const currentFolder = folderById.value.get(folderId);
    const parentEntry: DriveEntry = {
      id: -9999,
      kind: 'folder',
      encryptedName: '..',
      decryptedName: '..',
      parentId: currentFolder?.parentId ?? null,
      sizeBytes: 0,
    };
    return [parentEntry, ...sorted];
  });

  const visibleTrashEntries = computed<DriveEntry[]>(() => {
    const trashedFolderIds = new Set<number>();
    for (const entry of trashEntries.value) {
      if (entry.kind === 'folder') trashedFolderIds.add(entry.id);
    }
    const currentId = currentFolderId.value;
    const query = normalizedSearchQuery.value;
    const visible = trashEntries.value.filter((entry) => {
      if (entry.isHidden || !matchesSearch(entry, query)) return false;
      if (currentId !== null) return entry.parentId === currentId;
      if (entry.parentId === null) return true;
      return entry.isTrashRoot ?? !trashedFolderIds.has(entry.parentId);
    });
    return sortEntries(visible, sortColumn.value, sortDirection.value, 'mixed');
  });

  const selectedEntries = computed<DriveEntry[]>(() => {
    const keys = selectedKeys.value;
    if (keys.size === 0) return [];
    const source = viewMode.value === 'trash' ? trashEntries.value : entries.value;
    return source.filter((entry) => keys.has(getEntryKey(entry.kind, entry.id)));
  });

  return {
    currentEntries,
    visibleTrashEntries,
    normalizedSearchQuery,
    selectedEntries,
    rememberName,
    indexedKey,
    clearSearch,
  };
}
