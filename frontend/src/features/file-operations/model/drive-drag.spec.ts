import { describe, expect, it } from 'vitest';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';
import {
  clearDraggedDriveEntries,
  draggedDriveEntries,
  setDraggedDriveEntries,
} from './drive-drag';

function entry(id: number, kind: 'file' | 'folder'): DriveEntry {
  return {
    id,
    kind,
    encryptedName: `entry-${id}`,
    decryptedName: `Entry ${id}`,
    parentId: null,
    sizeBytes: 1,
  };
}

describe('drive-drag', () => {
  it('stores a copy of the dragged entries', () => {
    const entries = [entry(1, 'file'), entry(2, 'folder')];
    setDraggedDriveEntries(entries);

    expect(draggedDriveEntries.value).toEqual(entries);
    expect(draggedDriveEntries.value).not.toBe(entries);
  });

  it('clears the dragged entries', () => {
    setDraggedDriveEntries([entry(1, 'file')]);
    clearDraggedDriveEntries();

    expect(draggedDriveEntries.value).toEqual([]);
  });

  it('keeps an empty drag state after setting an empty list', () => {
    setDraggedDriveEntries([entry(3, 'folder')]);
    setDraggedDriveEntries([]);

    expect(draggedDriveEntries.value).toEqual([]);
  });
});
