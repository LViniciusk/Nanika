import { ref } from 'vue';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';

/**
 * Entries currently being dragged inside the drive. Kept outside the file list
 * so the shells can expose the sidebar/breadcrumb as a "move to root" target.
 */
export const draggedDriveEntries = ref<DriveEntry[]>([]);

export function setDraggedDriveEntries(entries: readonly DriveEntry[]): void {
  draggedDriveEntries.value = [...entries];
}

export function clearDraggedDriveEntries(): void {
  draggedDriveEntries.value = [];
}
