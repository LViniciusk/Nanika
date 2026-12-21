import { computed, ref, shallowRef, triggerRef } from 'vue';
import { describe, expect, it } from 'vitest';
import {
  sortEntries,
  type FileSortColumn,
  type FoldersMode,
  type SortDirection,
} from '../lib/file-list-sort';
import type { DriveEntry } from './drive-entry';
import { createDriveListing } from './catalog-listing';

function fixture(rows: DriveEntry[]) {
  const entries = shallowRef(rows);
  const childrenByParentId = computed(() => {
    const map = new Map<number | null, DriveEntry[]>();
    for (const row of entries.value) {
      if (row.isHidden) continue;
      const children = map.get(row.parentId) ?? [];
      children.push(row);
      map.set(row.parentId, children);
    }
    return map;
  });
  const options = {
    entries,
    childrenByParentId,
    currentFolderId: ref<number | null>(null),
    sortColumn: ref<FileSortColumn>('name'),
    sortDirection: ref<SortDirection>('asc'),
    foldersMode: ref<FoldersMode>('mixed'),
    viewMode: ref<'drive' | 'trash'>('drive'),
    searchQuery: ref(''),
    selectedKeys: shallowRef(new Set<string>()),
    trashEntries: shallowRef<DriveEntry[]>([]),
    folderById: computed(
      () => new Map(rows.filter((row) => row.kind === 'folder').map((row) => [row.id, row])),
    ),
  };
  return { ...options, ...createDriveListing(options) };
}
function entry(id: number, name: string, parentId: number | null = null): DriveEntry {
  return {
    id,
    kind: 'file',
    encryptedName: String(id),
    decryptedName: name,
    sizeBytes: id % 11,
    parentId,
    modifiedAtMs: id % 5 || undefined,
  };
}

describe('ordered search in the current catalog', () => {
  it('keeps all keys in the same order as sorting each result, including ties', () => {
    const rows = Array.from({ length: 3000 }, (_, i) => {
      const file = entry(i, 'Áção ' + (i % 50) + (i % 2 ? '.png' : '.mp4'));
      if (i % 9 === 0) file.kind = 'folder';
      return file;
    });
    const listing = fixture(rows);
    for (const column of ['name', 'modified', 'type', 'size'] as const) {
      for (const direction of ['asc', 'desc'] as const) {
        for (const mode of ['top', 'mixed'] as const) {
          listing.sortColumn.value = column;
          listing.sortDirection.value = direction;
          listing.foldersMode.value = mode;
          listing.searchQuery.value = 'acao';
          const expected = sortEntries(rows, column, direction, mode);
          expect(listing.currentEntries.value.map((e) => e.id)).toEqual(expected.map((e) => e.id));
          listing.searchQuery.value = '.png';
          expect(listing.currentEntries.value.map((e) => e.id)).toEqual(
            expected.filter((e) => e.id % 2).map((e) => e.id),
          );
        }
      }
    }
  });

  it('never reuses a partial folder for a global search or includes hidden files', () => {
    const listing = fixture([
      { ...entry(1, 'Folder'), kind: 'folder' },
      entry(2, 'File', 1),
      { ...entry(3, 'File'), isHidden: true },
    ]);
    expect(listing.currentEntries.value.map((e) => e.id)).toEqual([1]);
    listing.searchQuery.value = 'file';
    expect(listing.currentEntries.value.map((e) => e.id)).toEqual([2]);
    listing.searchQuery.value = '';
    listing.currentFolderId.value = 1;
    expect(listing.currentEntries.value.map((e) => e.id)).toEqual([-9999, 2]);
  });

  it('forgets the order on rename, shallow publication, replacement and lock', () => {
    const listing = fixture([entry(1, 'File A'), entry(2, 'File B')]);
    const ids = () => listing.currentEntries.value.map((e) => e.id);
    expect(ids()).toEqual([1, 2]);
    listing.searchQuery.value = 'file';
    expect(ids()).toEqual([1, 2]);
    listing.entries.value[0]!.decryptedName = 'File Z';
    triggerRef(listing.entries);
    expect(ids()).toEqual([2, 1]);
    listing.entries.value = [entry(3, 'File C')];
    expect(ids()).toEqual([3]);
    listing.rememberName(listing.entries.value[0]!, {
      name: 'File C',
      normalized: 'file c',
      key: 'file c',
    });
    listing.clearSearch();
    expect(listing.indexedKey(listing.entries.value[0]!, 'File C')).toBeUndefined();
    listing.entries.value = [{ ...entry(3, 'File C'), decryptedName: null }];
    expect(ids()).toEqual([]);
  });
});
