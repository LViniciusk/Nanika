<script setup lang="ts">
import {
  computed,
  nextTick,
  onMounted,
  onUnmounted,
  ref,
  shallowRef,
  watch,
  watchEffect,
} from 'vue';
import {
  driveState as defaultDriveState,
  getEntryKey,
  type DriveEntry,
  type DriveState,
} from '@/entities/drive-entry/model/drive-state';
import {
  fileType,
  fileTypeLabel,
  type FileSortColumn,
} from '@/entities/drive-entry/lib/file-list-sort';
import { storageMoveSelection } from '@/features/storage-move/model/storage-move';
import { previewKind } from '@/entities/drive-entry/lib/preview-kind';
import { formatBytes } from '@/shared/utils/format-bytes';
import { iconNameForFileType, obfuscateDisplayValue } from '../lib/entry-display';
import DriveGridEmptyState from './DriveGridEmptyState.vue';
import { useDragRectangle, canStartDragRectangle } from '@/shared/ui/useDragRectangle';
import { useDialogFocus, type DialogOpener } from '@/shared/ui/useDialogFocus';
import FileTypeIcon from '@/shared/ui/FileTypeIcon.vue';
import { isSafeThumbnailDisplayUrl } from '@/shared/utils/safe-media';

type ExplorerColumn = 'name' | 'type' | 'modified' | 'size';
const EXPLORER_COLUMN_MIN: Record<ExplorerColumn, number> = {
  name: 120,
  type: 90,
  modified: 110,
  size: 90,
};
const EXPLORER_COLUMN_DEFAULT: Record<Exclude<ExplorerColumn, 'name'>, number> = {
  type: 140,
  modified: 160,
  size: 140,
};
const COLUMN_WIDTHS_STORAGE_KEY = 'nanika.file-list.column-widths';
const DETAILS_WIDTH_STORAGE_KEY = 'nanika.file-list.details-width';
const DETAILS_MIN_WIDTH = 240;
const DETAILS_DEFAULT_WIDTH = 300;

function readStoredColumnWidths(): Partial<Record<ExplorerColumn, number>> {
  try {
    const parsed = JSON.parse(localStorage.getItem(COLUMN_WIDTHS_STORAGE_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function readStoredDetailsWidth(): number {
  try {
    const value = Number(localStorage.getItem(DETAILS_WIDTH_STORAGE_KEY));
    return Number.isFinite(value) && value >= DETAILS_MIN_WIDTH ? value : DETAILS_DEFAULT_WIDTH;
  } catch {
    return DETAILS_DEFAULT_WIDTH;
  }
}
import {
  cancelBackgroundThumbnails,
  getThumbnailCacheStats,
  isThumbnailCacheFull,
  loadThumbnail,
  thumbnails,
} from '@/entities/drive-entry/lib/thumbnail-loader';
import { vaultSession } from '@/entities/vault/model/vault-session';
import {
  clearDraggedDriveEntries,
  draggedDriveEntries,
  setDraggedDriveEntries,
} from '@/features/file-operations/model/drive-drag';

interface Props {
  state?: DriveState;
  locked?: boolean;
  preparingUnlock?: boolean;
  publicMode?: boolean;
  readonlyMode?: boolean;
  computerMode?: boolean;
  storageCatalog?: readonly DriveEntry[];
  thumbnailSource?: Record<number, string>;
}

const props = withDefaults(defineProps<Props>(), {
  state: () => defaultDriveState,
  locked: false,
  publicMode: false,
  readonlyMode: false,
  computerMode: false,
  thumbnailSource: () => ({}),
});

const emit = defineEmits<{
  rename: [entry: DriveEntry];
  properties: [entry: DriveEntry, opener?: HTMLElement];
  trash: [entry: DriveEntry];
  restore: [entry: DriveEntry];
  'permanent-delete': [entry: DriveEntry];
  move: [entry: DriveEntry, opener?: HTMLElement];
  preview: [entry: DriveEntry, opener?: DialogOpener];
  download: [entry: DriveEntry];
  share: [entry: DriveEntry];
  'create-folder': [];
  'upload-files': [];
  'upload-folder': [];
  'storage-move': [entry: DriveEntry, opener?: HTMLElement];
  'bulk-storage-move': [entries: DriveEntry[], opener?: HTMLElement];
  'bulk-move': [entries: DriveEntry[], opener?: HTMLElement];
  'bulk-rename': [entries: DriveEntry[], opener?: HTMLElement];
  'bulk-trash': [entries: DriveEntry[]];
  'bulk-permanent-delete': [entries: DriveEntry[]];
  'bulk-download': [entries: DriveEntry[]];
  'bulk-restore': [entries: DriveEntry[]];
  refresh: [];
  unlock: [];
}>();

const menuEntry = shallowRef<DriveEntry | null>(null);
const menuPanel = ref<HTMLElement | null>(null);
let menuOpener: HTMLElement | undefined;
useDialogFocus(menuPanel, {
  getOpener: () => menuOpener,
  onEscape: closeMenu,
});
const menuPosition = ref({ x: 0, y: 0 });
const menuOpenedFromMobile = ref(false);
const containerMenuOpen = ref(false);
const containerMenuPosition = ref({ x: 0, y: 0 });

const containerEl = ref<HTMLElement | null>(null);
const selectionAnchorKey = ref<string | null>(null);
const dragOverKey = ref<string | null>(null);
const dragOverRoot = ref(false);
const dragError = ref<string | null>(null);
const hasMultiSelection = computed(() => drive.value.selectedKeys.value.size > 1);
let dragInitialSelection = new Set<string>();

const drive = computed(() => props.state);
const visuallyLocked = computed(() => props.locked || Boolean(props.preparingUnlock));
const genericFolderIcon = computed(
  () => visuallyLocked.value || (props.computerMode && !vaultSession.isUnlocked.value),
);
const isTrash = computed(() => drive.value.viewMode.value === 'trash');

const folderById = computed(() => {
  const map = new Map<number, DriveEntry>();
  for (const entry of drive.value.entries.value) {
    if (entry.kind === 'folder') {
      map.set(entry.id, entry);
    }
  }
  return map;
});

const fileIndex = computed(() => {
  const byFolder = new Map<number, DriveEntry[]>();
  const byId = new Map<number, DriveEntry>();
  for (const entry of drive.value.entries.value) {
    if (entry.kind !== 'file') continue;
    byId.set(entry.id, entry);
    if (entry.isHidden || entry.parentId === null) continue;
    let bucket = byFolder.get(entry.parentId);
    if (!bucket) {
      bucket = [];
      byFolder.set(entry.parentId, bucket);
    }
    bucket.push(entry);
  }
  return { byFolder, byId };
});

const subfolderIndex = computed(() => {
  const byParent = new Map<number | null, DriveEntry[]>();
  for (const entry of drive.value.entries.value) {
    if (entry.kind !== 'folder' || entry.isHidden || entry.id <= 0) continue;
    let bucket = byParent.get(entry.parentId);
    if (!bucket) {
      bucket = [];
      byParent.set(entry.parentId, bucket);
    }
    bucket.push(entry);
  }
  return byParent;
});

const pinnedFolderSet = computed(() => new Set(drive.value.pinnedFolderIds.value));
const columnWidths = ref<Partial<Record<ExplorerColumn, number>>>(readStoredColumnWidths());
const detailsPaneWidth = ref(readStoredDetailsWidth());
const columnTemplate = computed(() => {
  const widths = columnWidths.value;
  const name = widths.name ? `${Math.round(widths.name)}px` : 'minmax(160px, 1fr)';
  const type = `${Math.round(widths.type ?? EXPLORER_COLUMN_DEFAULT.type)}px`;
  const modified = `${Math.round(widths.modified ?? EXPLORER_COLUMN_DEFAULT.modified)}px`;
  const size = `${Math.round(widths.size ?? EXPLORER_COLUMN_DEFAULT.size)}px`;
  if (isTrash.value) return `${name} ${size}`;
  return `${name} ${type} ${modified} ${size}`;
});
const listColumns = computed(() => {
  const columns: Array<{ key: ExplorerColumn; label: string }> = [
    { key: 'name', label: 'Nome' },
    { key: 'type', label: 'Tipo' },
    { key: 'modified', label: 'Última modificação' },
    {
      key: 'size',
      label: props.publicMode || props.readonlyMode ? 'Tamanho' : 'Tamanho armazenado',
    },
  ];
  return isTrash.value ? columns.filter(({ key }) => key === 'name' || key === 'size') : columns;
});

function columnWidth(key: ExplorerColumn): number {
  return Math.round(
    columnWidths.value[key] ??
      (key === 'name' ? EXPLORER_COLUMN_MIN.name : EXPLORER_COLUMN_DEFAULT[key]),
  );
}

function columnSort(key: ExplorerColumn): 'ascending' | 'descending' | undefined {
  if (drive.value.sortColumn.value !== key) return undefined;
  return drive.value.sortDirection.value === 'asc' ? 'ascending' : 'descending';
}

function resizeColumnWithKeyboard(event: KeyboardEvent, key: ExplorerColumn): void {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  const cell = (event.currentTarget as HTMLElement).closest('.col');
  const current = cell?.getBoundingClientRect().width || columnWidth(key);
  const min = EXPLORER_COLUMN_MIN[key];
  const desired =
    event.key === 'Home'
      ? min
      : event.key === 'End'
        ? 1200
        : current + (event.key === 'ArrowLeft' ? -12 : 12);
  columnWidths.value = { ...columnWidths.value, [key]: Math.max(min, Math.min(1200, desired)) };
  saveColumnWidths();
}

let columnDrag: {
  key: ExplorerColumn;
  startX: number;
  startWidth: number;
  widths: Record<ExplorerColumn, number>;
} | null = null;
let detailsDrag: { startX: number; startWidth: number } | null = null;

const WINDOW_STEP = 200;

function hasIntersectionObserver(): boolean {
  return typeof IntersectionObserver === 'function';
}

const entries = computed<DriveEntry[]>(() =>
  isTrash.value ? drive.value.visibleTrashEntries.value : drive.value.currentEntries.value,
);
const isEmptyFolder = computed(
  () => !drive.value.isLoading.value && entries.value.every((entry) => entry.id === -9999),
);
const emptyStateText = computed(() => {
  if (drive.value.searchQuery.value.trim().length > 0) return 'Nenhum resultado encontrado.';
  if (isTrash.value) return 'A lixeira está vazia.';
  return 'Esta pasta está vazia.';
});
const renderLimit = ref(hasIntersectionObserver() ? WINDOW_STEP : Number.MAX_SAFE_INTEGER);
const windowSentinel = ref<HTMLElement | null>(null);
const visibleEntries = computed(() =>
  hasIntersectionObserver() ? entries.value.slice(0, renderLimit.value) : entries.value,
);

function loadMoreEntries(): void {
  renderLimit.value = Math.min(entries.value.length, renderLimit.value + WINDOW_STEP);
}
const folders = computed(() => visibleEntries.value.filter((entry) => entry.kind === 'folder'));
const files = computed(() => visibleEntries.value.filter((entry) => entry.kind === 'file'));
const useFolderSections = computed(() => drive.value.foldersMode.value === 'top');

const sortLabel = computed(
  () =>
    ({
      name: 'Nome',
      type: 'Tipo',
      modified: 'Última modificação',
      size: 'Tamanho',
    })[drive.value.sortColumn.value],
);
const sortIcon = computed(() =>
  drive.value.sortDirection.value === 'asc' ? 'arrow_upward' : 'arrow_downward',
);

function obfuscateValue(value: string | number | undefined): string {
  return obfuscateDisplayValue(value);
}

function displayName(entry: DriveEntry): string {
  if (visuallyLocked.value) return entry.encryptedName;
  if (entry.decryptedName) return entry.decryptedName;
  return entry.encryptedName || (entry.kind === 'folder' ? 'Pasta ilegível' : 'Arquivo ilegível');
}

function canDownloadFolder(entry: DriveEntry): boolean {
  return (
    entry.kind === 'folder' &&
    entry.id > 0 &&
    !isTrash.value &&
    !props.publicMode &&
    !props.readonlyMode &&
    !props.computerMode
  );
}

function displayedFileType(entry: DriveEntry): string {
  const useGenericIcon = entry.kind === 'folder' ? genericFolderIcon.value : visuallyLocked.value;
  return useGenericIcon ? 'default' : fileType(entry);
}

function typeLabel(entry: DriveEntry): string {
  return fileTypeLabel(entry.kind === 'folder' ? 'folder' : displayedFileType(entry));
}

function iconName(entry: DriveEntry): string {
  return iconNameForFileType(displayedFileType(entry));
}

function iconClass(entry: DriveEntry): string {
  const type = displayedFileType(entry);
  if (type !== 'default') return type;
  return entry.pubsharePlaintext ? 'default' : 'unknown';
}

function visibleIconName(entry: DriveEntry): string {
  if (visuallyLocked.value || (entry.kind === 'folder' && genericFolderIcon.value)) {
    return '';
  }
  return entry.decryptedName || '';
}

function visibleFolderIcon(entry: DriveEntry): string | null {
  if (visuallyLocked.value || entry.kind !== 'folder') return null;
  return entry.folderIcon ?? null;
}

const currentFolderIcon = computed<string | null>(() => {
  if (visuallyLocked.value) return null;
  const currentId = drive.value.currentFolderId.value;
  if (currentId === null) return null;
  const folder = drive.value.entries.value.find(
    (entry) => entry.kind === 'folder' && entry.id === currentId,
  );
  return folder?.folderIcon ?? null;
});

function thumbnailFor(entry: DriveEntry): string {
  const candidate =
    props.thumbnailSource[entry.id] ?? (props.readonlyMode ? '' : thumbnails.value[entry.id]);
  return isSafeThumbnailDisplayUrl(candidate) ? candidate : '';
}

function isSelected(entry: DriveEntry): boolean {
  return drive.value.selectedKeys.value.has(getEntryKey(entry.kind, entry.id));
}

function isSelectionAnchor(entry: DriveEntry): boolean {
  return selectionAnchorKey.value === getEntryKey(entry.kind, entry.id);
}

function lastSelectionKey(selection: Set<string>): string | null {
  let last: string | null = null;
  for (const key of selection) last = key;
  return last;
}

function selectEntry(entry: DriveEntry, event?: MouseEvent): void {
  if (entry.id === -9999) return;
  const key = getEntryKey(entry.kind, entry.id);
  if (event?.shiftKey && selectionAnchorKey.value) {
    const ordered =
      useFolderSections.value && drive.value.displayMode.value === 'grid'
        ? [...folders.value, ...files.value]
        : entries.value;
    const keys = ordered.map((item) => getEntryKey(item.kind, item.id));
    const startIdx = keys.indexOf(selectionAnchorKey.value);
    const endIdx = keys.indexOf(key);
    if (startIdx >= 0 && endIdx >= 0) {
      const low = Math.min(startIdx, endIdx);
      const high = Math.max(startIdx, endIdx);
      drive.value.selectedKeys.value = new Set(keys.slice(low, high + 1));
      return;
    }
  }
  if (event?.ctrlKey || event?.metaKey) {
    drive.value.toggleSelection(entry.kind, entry.id);
    if (drive.value.selectedKeys.value.has(key)) {
      selectionAnchorKey.value = key;
    } else if (selectionAnchorKey.value === key) {
      selectionAnchorKey.value = lastSelectionKey(drive.value.selectedKeys.value);
    }
    return;
  }
  drive.value.selectedKeys.value = new Set([key]);
  selectionAnchorKey.value = key;
}

function openEntry(entry: DriveEntry, event?: Event): void {
  if (entry.kind === 'folder') {
    if (entry.id === -9999) {
      void drive.value.navigateTo(entry.parentId);
      return;
    }
    void drive.value.navigateTo(entry.id);
    return;
  }
  if (!isTrash.value) {
    requestPreview(entry, event?.currentTarget as HTMLElement | undefined);
  }
}

function requestPreview(entry: DriveEntry, opener?: DialogOpener): void {
  if (opener) emit('preview', entry, opener);
  else emit('preview', entry);
}

function entrySize(entry: DriveEntry): string {
  const value = entry.kind === 'folder' ? '—' : formatBytes(entry.sizeBytes);
  return visuallyLocked.value ? obfuscateValue(value) : value;
}

function entryModified(entry: DriveEntry): string {
  if (entry.id === -9999) return '—';
  const value = entry.modifiedAt ?? '—';
  return visuallyLocked.value ? obfuscateValue(value) : value;
}

function setSort(column: FileSortColumn): void {
  // Omit the direction so DriveState toggles the current column or starts a
  // new column ascending.
  drive.value.setSort(column);
}

function setDisplayMode(mode: 'list' | 'grid'): void {
  drive.value.setDisplayMode(mode);
}

function isMobileLayout(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(max-width: 768px)').matches
  );
}

const isMobileViewport = ref(isMobileLayout());

const LONG_PRESS_DELAY_MS = 450;
let longPressTimer: ReturnType<typeof setTimeout> | null = null;
let longPressStart = { x: 0, y: 0 };
let longPressTriggered = false;

function cancelLongPress(): void {
  if (longPressTimer !== null) {
    clearTimeout(longPressTimer);
    longPressTimer = null;
  }
}

function startEntryLongPress(entry: DriveEntry, clientX: number, clientY: number): void {
  if (!isMobileLayout() || props.locked || showBulkActions.value) return;
  cancelLongPress();
  longPressTriggered = false;
  longPressStart = { x: clientX, y: clientY };
  longPressTimer = setTimeout(() => {
    longPressTimer = null;
    longPressTriggered = true;
    window.getSelection?.()?.removeAllRanges();
    const menuWidth = 216;
    const menuHeight = 260;
    let x = clientX;
    let y = clientY;
    if (x + menuWidth > window.innerWidth - 8) x = window.innerWidth - menuWidth - 8;
    if (y + menuHeight > window.innerHeight - 8) y = window.innerHeight - menuHeight - 8;
    x = Math.max(8, x);
    y = Math.max(8, y);
    containerMenuOpen.value = false;
    menuOpenedFromMobile.value = true;
    menuEntry.value = entry;
    menuPosition.value = { x, y };
  }, LONG_PRESS_DELAY_MS);
}

function moveEntryLongPress(clientX: number, clientY: number): void {
  if (longPressTimer === null) return;
  if (Math.hypot(clientX - longPressStart.x, clientY - longPressStart.y) > 10) {
    cancelLongPress();
  }
}

function onEntryTouchStart(entry: DriveEntry, event: TouchEvent): void {
  const touch = event.touches[0];
  if (!touch) return;
  startEntryLongPress(entry, touch.clientX, touch.clientY);
}

function onEntryTouchMove(event: TouchEvent): void {
  const touch = event.touches[0];
  if (!touch) return;
  moveEntryLongPress(touch.clientX, touch.clientY);
}

function onEntryTouchEnd(): void {
  cancelLongPress();
}

function onEntryPointerDown(entry: DriveEntry, event: PointerEvent): void {
  if (event.pointerType === 'touch' || event.button === 0) {
    startEntryLongPress(entry, event.clientX, event.clientY);
  }
}

function onEntryPointerMove(event: PointerEvent): void {
  moveEntryLongPress(event.clientX, event.clientY);
}

function onEntryPointerUp(): void {
  cancelLongPress();
}

function onEntryClick(entry: DriveEntry, event: MouseEvent): void {
  cancelLongPress();
  if (longPressTriggered) {
    longPressTriggered = false;
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (!isMobileLayout() || props.locked || event.ctrlKey || event.metaKey || event.shiftKey) {
    selectEntry(entry, event);
    return;
  }
  openEntry(entry, event);
}

function openMenu(entry: DriveEntry, event: MouseEvent): void {
  cancelLongPress();
  if (props.locked) {
    openLockedContextMenu(event);
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  if (isMobileLayout()) {
    window.getSelection?.()?.removeAllRanges();
  }
  if (
    longPressTriggered &&
    menuEntry.value?.id === entry.id &&
    menuEntry.value?.kind === entry.kind
  ) {
    return;
  }
  showEntryMenu(entry, event.clientX, event.clientY, event.currentTarget as HTMLElement);
}

function showEntryMenu(
  entry: DriveEntry,
  x: number,
  y: number,
  opener: HTMLElement,
  keyboard = false,
): void {
  containerMenuOpen.value = false;
  menuOpenedFromMobile.value = !keyboard && isMobileLayout();
  menuOpener = opener;
  menuEntry.value = entry;
  menuPosition.value = { x: Math.max(8, x), y: Math.max(8, y) };
  void nextTick(() => {
    if (menuEntry.value !== entry || !menuPanel.value) return;
    menuPosition.value = fittedMenuPosition(menuPanel.value, x, y);
  });
}

function fittedMenuPosition(panel: HTMLElement, x: number, y: number) {
  const { width, height } = panel.getBoundingClientRect();
  return {
    x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
    y: Math.max(
      8,
      Math.min(
        y + height + 8 <= window.innerHeight ? y : y - height,
        window.innerHeight - height - 8,
      ),
    ),
  };
}

function onMenuKeydown(event: KeyboardEvent): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const buttons = [
    ...(event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>(
      'button:not(:disabled)',
    ),
  ];
  if (!buttons.length) return;
  const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
  let index = 0;
  if (event.key === 'End') index = buttons.length - 1;
  else if (event.key === 'ArrowDown') index = (current + 1) % buttons.length;
  else if (event.key === 'ArrowUp') index = current <= 0 ? buttons.length - 1 : current - 1;
  event.preventDefault();
  buttons[index]?.focus();
}

function closeMenu(): void {
  menuEntry.value = null;
  menuOpenedFromMobile.value = false;
  menuOpener = undefined;
  containerMenuOpen.value = false;
}

function canDragEntry(entry: DriveEntry): boolean {
  return (
    !isMobileViewport.value &&
    !isMobileLayout() &&
    !props.locked &&
    !props.readonlyMode &&
    !props.computerMode &&
    !isTrash.value &&
    drive.value.viewMode.value === 'drive' &&
    entry.id > 0
  );
}

function isDragged(entry: DriveEntry): boolean {
  return draggedDriveEntries.value.some(
    (dragged) => dragged.kind === entry.kind && dragged.id === entry.id,
  );
}

function targetFolderId(entry: DriveEntry): number | null {
  return entry.id === -9999 ? entry.parentId : entry.id;
}

function canDropInto(target: DriveEntry): boolean {
  const targetId = targetFolderId(target);
  const folders = folderById.value;
  for (const dragged of draggedDriveEntries.value) {
    if (dragged.kind !== 'folder') continue;
    if (dragged.id === targetId) return false;
    let cursor = targetId;
    const seen = new Set<number>();
    while (cursor !== null && !seen.has(cursor)) {
      if (cursor === dragged.id) return false;
      seen.add(cursor);
      cursor = folders.get(cursor)?.parentId ?? null;
    }
  }
  return true;
}

function onEntryDragStart(event: DragEvent, entry: DriveEntry): void {
  if (!canDragEntry(entry)) {
    event.preventDefault();
    return;
  }
  const selected = drive.value.selectedEntries.value;
  const entriesToDrag = selected.some(
    (selectedEntry) => selectedEntry.kind === entry.kind && selectedEntry.id === entry.id,
  )
    ? selected
    : [entry];
  setDraggedDriveEntries(entriesToDrag);
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(
      'text/plain',
      entriesToDrag.map((dragged) => `${dragged.kind}:${dragged.id}`).join(','),
    );
  }
}

function onEntryDragOver(event: DragEvent, entry: DriveEntry): void {
  if (entry.kind !== 'folder' || draggedDriveEntries.value.length === 0) return;
  if (!canDropInto(entry)) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  dragOverKey.value = getEntryKey(entry.kind, entry.id);
}

function onEntryDragLeave(entry: DriveEntry): void {
  if (dragOverKey.value === getEntryKey(entry.kind, entry.id)) dragOverKey.value = null;
}

function onEntryDrop(event: DragEvent, entry: DriveEntry): void {
  if (entry.kind !== 'folder' || draggedDriveEntries.value.length === 0) return;
  event.preventDefault();
  event.stopPropagation();
  dragOverKey.value = null;
  if (!canDropInto(entry)) return;
  void moveDraggedTo(targetFolderId(entry));
}

function onEntryDragEnd(): void {
  dragOverKey.value = null;
  dragOverRoot.value = false;
  clearDraggedDriveEntries();
}

function onRootDragOver(event: DragEvent): void {
  if (draggedDriveEntries.value.length === 0) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  dragOverRoot.value = true;
}

function onRootDragLeave(event: DragEvent): void {
  const related = event.relatedTarget as Node | null;
  if (related && containerEl.value?.contains(related)) return;
  dragOverRoot.value = false;
}

function onRootDrop(event: DragEvent): void {
  if (draggedDriveEntries.value.length === 0) return;
  event.preventDefault();
  event.stopPropagation();
  dragOverRoot.value = false;
  void moveDraggedTo(drive.value.currentFolderId.value);
}

async function moveDraggedTo(targetId: number | null): Promise<void> {
  const entriesToMove = [...draggedDriveEntries.value];
  dragOverKey.value = null;
  dragOverRoot.value = false;
  clearDraggedDriveEntries();
  if (entriesToMove.length === 0) return;
  dragError.value = null;
  try {
    await drive.value.moveEntries(entriesToMove, targetId);
    drive.value.clearSelection();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Erro ao mover item(ns).';
    dragError.value = message;
  }
}

function openLockedContextMenu(event: MouseEvent): void {
  event.preventDefault();
  event.stopPropagation();
  closeMenu();
  containerMenuOpen.value = true;
  containerMenuPosition.value = {
    x: Math.min(event.clientX, window.innerWidth - 210),
    y: Math.min(event.clientY, window.innerHeight - 150),
  };
}

function onContainerContextMenu(event: MouseEvent): void {
  const target = event.target as HTMLElement | null;
  if (target?.closest('.file-list-header, .details-pane, .action-menu')) return;
  if (props.locked) {
    openLockedContextMenu(event);
    return;
  }
  if (isTrash.value || props.readonlyMode) return;
  event.preventDefault();
  event.stopPropagation();
  closeMenu();
  containerMenuOpen.value = true;
  const menuWidth = 200;
  const menuHeight = 140;
  containerMenuPosition.value = {
    x: Math.min(event.clientX, window.innerWidth - menuWidth - 10),
    y: Math.min(event.clientY, window.innerHeight - menuHeight - 10),
  };
}

function runUnlock(): void {
  closeMenu();
  emit('unlock');
}

function runContainerRefresh(): void {
  closeMenu();
  emit('refresh');
}

function runContainerAction(action: 'create-folder' | 'upload-files' | 'upload-folder'): void {
  closeMenu();
  if (action === 'create-folder') emit('create-folder');
  else if (action === 'upload-files') emit('upload-files');
  else emit('upload-folder');
}

let pendingDragBox: { x: number; y: number; w: number; h: number } | null = null;
let dragRafId: number | null = null;
interface CachedSelectableRect {
  key: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
}
let cachedDragItems: CachedSelectableRect[] | null = null;

function cancelPendingDragSelection(): void {
  pendingDragBox = null;
  if (dragRafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(dragRafId);
  }
  dragRafId = null;
}

function flushPendingDragSelection(): void {
  if (!pendingDragBox) return;
  const { x, y, w, h } = pendingDragBox;
  cancelPendingDragSelection();
  updateSelectionFromDragBox(x, y, w, h);
}

function captureDragSelectableRects(): CachedSelectableRect[] {
  const items: CachedSelectableRect[] = [];
  const scrollLeft = containerEl.value?.scrollLeft ?? 0;
  const scrollTop = containerEl.value?.scrollTop ?? 0;
  containerEl.value?.querySelectorAll<HTMLElement>('.selectable-item').forEach((item) => {
    const key = item.dataset['itemKey'];
    if (!key) return;
    const rect = item.getBoundingClientRect();
    items.push({
      key,
      left: rect.left + scrollLeft,
      right: rect.right + scrollLeft,
      top: rect.top + scrollTop,
      bottom: rect.bottom + scrollTop,
    });
  });
  return items;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

const {
  dragging: dragSelecting,
  box: selectionBox,
  style: selectionBoxStyle,
  start: startSelectionRectangle,
  reset: resetSelectionRectangle,
} = useDragRectangle(
  (box) => {
    if (visuallyLocked.value) return;
    pendingDragBox = box;
    if (dragRafId !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      dragRafId = requestAnimationFrame(() => {
        dragRafId = null;
        flushPendingDragSelection();
      });
    } else {
      flushPendingDragSelection();
    }
  },
  () => {
    flushPendingDragSelection();
    cachedDragItems = null;
  },
);

function onContainerMouseDown(event: MouseEvent): void {
  if (!canStartDragRectangle(event)) return;
  const target = event.target as Element | null;
  if (target?.closest('.selectable-item, button, .details-pane, .details-resizer, .action-menu')) {
    return;
  }

  if (!visuallyLocked.value) {
    cachedDragItems = captureDragSelectableRects();
    dragInitialSelection =
      event.ctrlKey || event.metaKey ? new Set(drive.value.selectedKeys.value) : new Set();
    if (!event.ctrlKey && !event.metaKey) {
      drive.value.selectedKeys.value = new Set();
      selectionAnchorKey.value = null;
    }
  }
  startSelectionRectangle(event);
}

function updateSelectionFromDragBox(
  left: number,
  top: number,
  width: number,
  height: number,
): void {
  if (visuallyLocked.value) return;
  const selection = new Set(dragInitialSelection);
  const scrollLeft = containerEl.value?.scrollLeft ?? 0;
  const scrollTop = containerEl.value?.scrollTop ?? 0;
  const adjustedLeft = left + scrollLeft;
  const adjustedTop = top + scrollTop;
  const right = adjustedLeft + width;
  const bottom = adjustedTop + height;
  const items = cachedDragItems ?? captureDragSelectableRects();
  for (const rect of items) {
    const intersects = !(
      rect.right < adjustedLeft ||
      rect.left > right ||
      rect.bottom < adjustedTop ||
      rect.top > bottom
    );
    if (intersects) selection.add(rect.key);
  }
  if (!setsEqual(drive.value.selectedKeys.value, selection)) {
    drive.value.selectedKeys.value = selection;
    selectionAnchorKey.value = null;
  }
}

function onContainerClick(event: MouseEvent): void {
  if (longPressTriggered) {
    longPressTriggered = false;
    return;
  }
  const target = event.target as HTMLElement | null;
  if (target?.closest('.selectable-item, button, .details-pane, .details-resizer, .action-menu')) {
    return;
  }
  const dragged = selectionBox.value.w > 5 || selectionBox.value.h > 5;
  if (!event.defaultPrevented && !dragged) drive.value.clearSelection();
  resetSelectionRectangle();
}

type MenuAction =
  | 'preview'
  | 'download'
  | 'storage-move'
  | 'move'
  | 'share'
  | 'rename'
  | 'toggle-pin'
  | 'properties'
  | 'trash'
  | 'restore'
  | 'permanent-delete'
  | 'open-folder'
  | 'toggle-select';

function runAction(action: MenuAction, event?: MouseEvent): void {
  const entry = menuEntry.value;
  const opener = menuOpener;
  const position = menuPosition.value;
  const restoreMenu = event?.detail === 0 && event.currentTarget === document.activeElement;
  closeMenu();
  if (!entry) return;
  const tile = containerEl.value?.querySelector<HTMLElement>(
    `[data-item-key="${getEntryKey(entry.kind, entry.id)}"]`,
  );
  if (
    [
      'preview',
      'rename',
      'properties',
      'share',
      'move',
      'storage-move',
      'trash',
      'permanent-delete',
    ].includes(action)
  ) {
    tile?.focus({ preventScroll: true });
  }
  switch (action) {
    case 'rename':
      emit('rename', entry);
      break;
    case 'trash':
      emit('trash', entry);
      break;
    case 'restore':
      emit('restore', entry);
      break;
    case 'permanent-delete':
      emit('permanent-delete', entry);
      break;
    case 'move':
      emit('move', entry, opener ?? tile ?? undefined);
      break;
    case 'preview':
      requestPreview(
        entry,
        opener && restoreMenu
          ? {
              element: opener,
              restore: async () => {
                if (visuallyLocked.value || showBulkActions.value) return;
                showEntryMenu(entry, position.x, position.y, opener, true);
                await nextTick();
                menuPanel.value?.querySelector<HTMLElement>('[data-preview-action]')?.focus();
              },
            }
          : opener,
      );
      break;
    case 'download':
      emit('download', entry);
      break;
    case 'share':
      emit('share', entry);
      break;
    case 'toggle-pin':
      if (entry.kind === 'folder') void drive.value.togglePinnedFolder(entry.id);
      break;
    case 'properties':
      if (entry.kind === 'folder') emit('properties', entry, opener ?? tile ?? undefined);
      break;
    case 'storage-move':
      emit('storage-move', entry, opener ?? tile ?? undefined);
      break;
    case 'open-folder':
      openEntry(entry);
      break;
    case 'toggle-select':
      drive.value.toggleSelection(entry.kind, entry.id);
      break;
  }
}

function isPinned(entry: DriveEntry): boolean {
  return pinnedFolderSet.value.has(entry.id);
}

function onWindowKeydown(event: KeyboardEvent): void {
  const target = event.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  ) {
    return;
  }
  if (event.defaultPrevented) return;
  if (target instanceof Element && target.closest('.action-menu, .profile-dropdown')) return;
  if (
    document.querySelector(
      '[aria-modal="true"], .modal-backdrop, .dialog-backdrop, .rename-backdrop, .picker-backdrop, .palette-backdrop, .shortcuts-backdrop, .player-backdrop, .pubshare-backdrop, .unlock-backdrop',
    )
  ) {
    return;
  }

  const modifier = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  const selected = selectedEntries.value;

  if (modifier && key === 'a') {
    event.preventDefault();
    drive.value.selectedKeys.value = new Set(
      entries.value
        .filter((entry) => entry.kind === 'file' || entry.id !== -9999)
        .map((entry) => getEntryKey(entry.kind, entry.id)),
    );
    selectionAnchorKey.value = null;
    return;
  }
  if (event.key === 'Escape') {
    drive.value.clearSelection();
    closeMenu();
    drive.value.detailsPaneOpen.value = false;
    return;
  }
  if (event.key === 'Delete' || event.key === 'Backspace') {
    if (selected.length === 0 || props.readonlyMode) return;
    event.preventDefault();
    if (props.publicMode || isTrash.value) emit('bulk-permanent-delete', selected);
    else if (!props.computerMode) emit('bulk-trash', selected);
    return;
  }
  if (event.key === 'F2') {
    if (selected.length !== 1 || props.readonlyMode || props.computerMode || isTrash.value) return;
    event.preventDefault();
    emit('rename', selected[0]!);
    return;
  }
  if (event.key === 'Enter') {
    if (
      visuallyLocked.value ||
      (target instanceof Element && target.closest('button, a[href], [role="button"]')) ||
      selected.length !== 1
    )
      return;
    event.preventDefault();
    openEntry(selected[0]!);
  }
}

function onDocumentPointerDown(event: PointerEvent): void {
  if (!menuEntry.value && !containerMenuOpen.value) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest('.action-menu')) return;
  closeMenu();
}

function onEntryKeydown(event: KeyboardEvent, entry: DriveEntry): void {
  if (event.target !== event.currentTarget || visuallyLocked.value) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
    event.preventDefault();
    if (event.repeat) return;
    const opener = event.currentTarget as HTMLElement;
    const bounds = opener.getBoundingClientRect();
    showEntryMenu(entry, bounds.left, bounds.bottom, opener, true);
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    if (!event.repeat) openEntry(entry, event);
    return;
  }
  if (event.key === ' ' && entry.id !== -9999) {
    event.preventDefault();
    if (event.repeat) return;
    const key = getEntryKey(entry.kind, entry.id);
    drive.value.toggleSelection(entry.kind, entry.id);
    selectionAnchorKey.value = drive.value.selectedKeys.value.has(key)
      ? key
      : lastSelectionKey(drive.value.selectedKeys.value);
    return;
  }
  if (
    entry.id === -9999 ||
    props.readonlyMode ||
    props.computerMode ||
    drive.value.selectedKeys.value.size > 1
  )
    return;
  if (event.key === 'F2' && !isTrash.value) {
    event.preventDefault();
    emit('rename', entry);
    return;
  }
  if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault();
    if (isTrash.value) emit('permanent-delete', entry);
    else emit('trash', entry);
  }
}

function saveColumnWidths(): void {
  try {
    localStorage.setItem(COLUMN_WIDTHS_STORAGE_KEY, JSON.stringify(columnWidths.value));
  } catch {
    // localStorage indisponível.
  }
}

function startColumnResize(event: PointerEvent, key: ExplorerColumn): void {
  event.preventDefault();
  event.stopPropagation();
  const handle = event.currentTarget as HTMLElement | null;
  const cell = handle?.closest('.col') as HTMLElement | null;
  const header = handle?.closest('.file-list-header') as HTMLElement | null;
  if (!handle || !cell || !header) return;
  const keys: ExplorerColumn[] = isTrash.value
    ? ['name', 'size']
    : ['name', 'type', 'modified', 'size'];
  const cells = Array.from(header.querySelectorAll<HTMLElement>(':scope > .col'));
  const widths = { ...EXPLORER_COLUMN_DEFAULT, name: 0 } as Record<ExplorerColumn, number>;
  keys.forEach((column, index) => {
    const element = cells[index];
    if (element) widths[column] = element.getBoundingClientRect().width;
  });
  columnWidths.value = { ...widths };
  columnDrag = {
    key,
    startX: event.clientX,
    startWidth: cell.getBoundingClientRect().width,
    widths,
  };
  handle.setPointerCapture?.(event.pointerId);
  document.body.classList.add('col-resizing');
}

function moveColumnResize(event: PointerEvent): void {
  if (!columnDrag) return;
  event.preventDefault();
  const delta = event.clientX - columnDrag.startX;
  const min = EXPLORER_COLUMN_MIN[columnDrag.key];
  const width = Math.max(min, Math.min(1200, columnDrag.startWidth + delta));
  columnWidths.value = { ...columnWidths.value, [columnDrag.key]: width };
}

function endColumnResize(event?: PointerEvent): void {
  if (!columnDrag) return;
  columnDrag = null;
  document.body.classList.remove('col-resizing');
  const handle = event?.currentTarget as HTMLElement | null;
  if (event && handle?.hasPointerCapture?.(event.pointerId)) {
    handle.releasePointerCapture(event.pointerId);
  }
  saveColumnWidths();
}

function resetColumnWidth(key: ExplorerColumn, event: MouseEvent): void {
  event.preventDefault();
  event.stopPropagation();
  const next = { ...columnWidths.value };
  if (key === 'name') delete next.name;
  else next[key] = EXPLORER_COLUMN_DEFAULT[key];
  columnWidths.value = next;
  saveColumnWidths();
}

function saveDetailsWidth(): void {
  try {
    localStorage.setItem(DETAILS_WIDTH_STORAGE_KEY, String(detailsPaneWidth.value));
  } catch {
    // localStorage indisponível.
  }
}

function startDetailsResize(event: PointerEvent): void {
  event.preventDefault();
  detailsDrag = { startX: event.clientX, startWidth: detailsPaneWidth.value };
  (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  document.body.classList.add('col-resizing');
}

function moveDetailsResize(event: PointerEvent): void {
  if (!detailsDrag) return;
  event.preventDefault();
  const containerWidth = containerEl.value?.getBoundingClientRect().width ?? window.innerWidth;
  const max = Math.max(DETAILS_MIN_WIDTH, containerWidth - 240);
  detailsPaneWidth.value = Math.min(
    max,
    Math.max(DETAILS_MIN_WIDTH, detailsDrag.startWidth - (event.clientX - detailsDrag.startX)),
  );
}

function endDetailsResize(event?: PointerEvent): void {
  if (!detailsDrag) return;
  detailsDrag = null;
  document.body.classList.remove('col-resizing');
  if (event) {
    const handle = event.currentTarget as HTMLElement | null;
    if (handle?.hasPointerCapture?.(event.pointerId)) handle.releasePointerCapture(event.pointerId);
  }
  saveDetailsWidth();
}

function resetDetailsPaneWidth(event: MouseEvent): void {
  event.preventDefault();
  detailsPaneWidth.value = DETAILS_DEFAULT_WIDTH;
  saveDetailsWidth();
}

drive.value.foldersMode.value = 'mixed';
const detailsOpen = computed(() => drive.value.detailsPaneOpen.value);
const selectedEntries = computed(() => drive.value.selectedEntries.value);
const showBulkActions = computed(
  () =>
    !visuallyLocked.value &&
    !isTrash.value &&
    !props.publicMode &&
    !props.readonlyMode &&
    !props.computerMode &&
    selectedEntries.value.length > 1,
);

const canMoveSelectionBetweenDisks = computed(
  () =>
    showBulkActions.value &&
    Boolean(storageMoveSelection(selectedEntries.value, drive.value.entries.value)),
);
const canMoveMenuEntryBetweenDisks = computed(
  () =>
    menuEntry.value !== null &&
    !props.publicMode &&
    !props.readonlyMode &&
    Boolean(
      storageMoveSelection([menuEntry.value], props.storageCatalog ?? drive.value.entries.value),
    ),
);

const bulkMenuActive = computed(() =>
  Boolean(
    menuEntry.value &&
    selectedEntries.value.length > 1 &&
    (showBulkActions.value || (isTrash.value && !visuallyLocked.value && !props.readonlyMode)) &&
    drive.value.selectedKeys.value.has(getEntryKey(menuEntry.value.kind, menuEntry.value.id)),
  ),
);

function runBulkMenuAction(
  action: 'move' | 'storage-move' | 'rename' | 'download' | 'restore' | 'delete',
): void {
  const selection = [...selectedEntries.value];
  const opener = menuOpener;
  closeMenu();
  switch (action) {
    case 'move':
      emit('bulk-move', selection, opener);
      break;
    case 'storage-move':
      emit('bulk-storage-move', selection, opener);
      break;
    case 'rename':
      emit('bulk-rename', selection, opener);
      break;
    case 'download':
      emit('bulk-download', selection);
      break;
    case 'restore':
      emit('bulk-restore', selection);
      break;
    case 'delete':
      if (isTrash.value) emit('bulk-permanent-delete', selection);
      else emit('bulk-trash', selection);
      break;
  }
}

const detailEntry = computed(() =>
  selectedEntries.value.length === 1 ? selectedEntries.value[0]! : null,
);
const detailsFolderLabel = computed(
  () => drive.value.currentPath.value.at(-1)?.name ?? (isTrash.value ? 'Lixeira' : 'Meu Drive'),
);
const detailsItemCount = computed(() => entries.value.filter((entry) => entry.id !== -9999).length);

function detailsType(entry: DriveEntry): string {
  if (entry.kind !== 'folder' && entry.mimeType) return entry.mimeType;
  return typeLabel(entry);
}

function detailsProvider(entry: DriveEntry): string {
  return entry.storageProvider === 'google_drive' ? 'Google Drive' : 'Nanika (local)';
}

function detailsParent(entry: DriveEntry): string {
  if (entry.parentId === null) return 'Meu Drive';
  const parent =
    folderById.value.get(entry.parentId) ??
    drive.value.trashEntries.value.find(
      (item) => item.kind === 'folder' && item.id === entry.parentId,
    );
  return parent?.decryptedName || 'Pasta protegida';
}

function detailsSize(entry: DriveEntry): string {
  const value = entrySize(entry);
  return visuallyLocked.value ? obfuscateValue(value) : value;
}

function detailsOwner(): string {
  const value = detailEntry.value?.owner ?? 'eu';
  return visuallyLocked.value ? obfuscateValue(value) : value;
}

function detailsModified(): string {
  const value = detailEntry.value?.modifiedAt ?? '—';
  return visuallyLocked.value ? obfuscateValue(value) : value;
}

function closeDetails(): void {
  drive.value.detailsPaneOpen.value = false;
  if (isMobileLayout()) {
    drive.value.clearSelection();
  }
}

function openDetailsEntry(entry: DriveEntry): void {
  if (entry.kind === 'folder' && !isTrash.value) {
    if (isMobileLayout()) {
      drive.value.detailsPaneOpen.value = false;
      drive.value.clearSelection();
    }
    void drive.value.navigateTo(entry.id);
  }
}

function detailsThumbnail(entry: DriveEntry): string {
  return thumbnailFor(entry);
}

let windowObserver: IntersectionObserver | null = null;
watch(windowSentinel, (el) => {
  windowObserver?.disconnect();
  windowObserver = null;
  if (!el) return;
  if (!hasIntersectionObserver()) {
    renderLimit.value = Number.MAX_SAFE_INTEGER;
    return;
  }
  windowObserver = new IntersectionObserver((items) => {
    if (items.some((item) => item.isIntersecting)) {
      loadMoreEntries();
    }
  });
  windowObserver.observe(el);
});

watch(
  () => [
    drive.value.currentFolderId.value,
    drive.value.searchQuery.value,
    drive.value.sortColumn.value,
    drive.value.sortDirection.value,
    drive.value.displayMode.value,
    drive.value.viewMode.value,
  ],
  () => {
    renderLimit.value = hasIntersectionObserver() ? WINDOW_STEP : Number.MAX_SAFE_INTEGER;
  },
);

function onWindowResize(): void {
  const mobile = isMobileLayout();
  isMobileViewport.value = mobile;
  if (mobile && drive.value.selectedKeys.value.size === 0 && drive.value.detailsPaneOpen.value) {
    drive.value.detailsPaneOpen.value = false;
  }
}

onMounted(() => {
  const mobile = isMobileLayout();
  isMobileViewport.value = mobile;
  if (mobile && drive.value.selectedKeys.value.size === 0) {
    drive.value.detailsPaneOpen.value = false;
  }
  document.addEventListener('pointerdown', onDocumentPointerDown);
  window.addEventListener('keydown', onWindowKeydown);
  window.addEventListener('resize', onWindowResize);
});

onUnmounted(() => {
  stopBackgroundPrefetch();
  document.removeEventListener('pointerdown', onDocumentPointerDown);
  window.removeEventListener('keydown', onWindowKeydown);
  window.removeEventListener('resize', onWindowResize);
  cancelLongPress();
  cancelPendingDragSelection();
  cachedDragItems = null;
  windowObserver?.disconnect();
  windowObserver = null;
  document.body.classList.remove('col-resizing');
});

const MAX_CONCURRENT_PREVIEW_DECRYPTS = 4;
let activePreviewDecrypts = 0;
const previewDecryptQueue: Array<() => void> = [];

async function acquirePreviewDecryptSlot(): Promise<void> {
  if (activePreviewDecrypts < MAX_CONCURRENT_PREVIEW_DECRYPTS) {
    activePreviewDecrypts += 1;
    return;
  }
  await new Promise<void>((resolve) => {
    previewDecryptQueue.push(() => {
      activePreviewDecrypts += 1;
      resolve();
    });
  });
}

function releasePreviewDecryptSlot(): void {
  activePreviewDecrypts = Math.max(0, activePreviewDecrypts - 1);
  previewDecryptQueue.shift()?.();
}

function isMediaEntry(entry: DriveEntry): boolean {
  const type = fileType(entry);
  return (
    type === 'image' ||
    type === 'video' ||
    entry.mimeType?.startsWith('image/') === true ||
    entry.mimeType?.startsWith('video/') === true
  );
}

async function prepareInitialThumbnails(): Promise<void> {
  const container = containerEl.value;
  if (
    !container ||
    props.locked ||
    props.publicMode ||
    props.readonlyMode ||
    drive.value.displayMode.value !== 'grid'
  )
    return;

  const viewport = container.getBoundingClientRect();
  const top = Math.max(0, viewport.top);
  const bottom = Math.min(window.innerHeight, viewport.bottom);
  const entriesByKey = new Map(
    visibleEntries.value
      .filter((entry) => entry.kind === 'file' && isMediaEntry(entry))
      .map((entry) => [getEntryKey(entry.kind, entry.id), entry]),
  );
  const firstEntries: DriveEntry[] = [];
  for (const tile of container.querySelectorAll<HTMLElement>('.grid-card[data-item-key]')) {
    const entry = entriesByKey.get(tile.dataset.itemKey ?? '');
    if (!entry) continue;
    const rect = tile.getBoundingClientRect();
    if (rect.bottom <= top || rect.top >= bottom) continue;
    firstEntries.push(entry);
  }

  await Promise.allSettled(
    firstEntries.map(async (entry) => {
      await loadThumbnail(entry, true);

      const src = thumbnailFor(entry);
      if (!src || typeof Image.prototype.decode !== 'function') return;
      const image = new Image();
      image.src = src;
      await image.decode();
    }),
  );
}

defineExpose({ prepareInitialThumbnails });

watchEffect(() => {
  if (props.locked || props.publicMode || props.readonlyMode || props.preparingUnlock) return;
  if (drive.value.displayMode.value === 'list') {
    const selected = detailsOpen.value ? detailEntry.value : null;
    if (selected?.kind === 'file' && isMediaEntry(selected)) {
      void loadThumbnail(selected);
    }
    return;
  }
  for (const entry of visibleEntries.value) {
    if (entry.kind === 'file' && isMediaEntry(entry)) {
      void loadThumbnail(entry);
    }
  }
});

const BACKGROUND_PREFETCH_CONCURRENCY = 2;
let backgroundPrefetchRunId = 0;
let nextEntriesTreeVersion = 1;
const entriesArrayIds = new WeakMap<DriveEntry[], number>();

function getEntriesTreeVersion(list: DriveEntry[]): number {
  let id = entriesArrayIds.get(list);
  if (id === undefined) {
    id = nextEntriesTreeVersion++;
    entriesArrayIds.set(list, id);
  }
  return id;
}

function stopBackgroundPrefetch(): void {
  backgroundPrefetchRunId += 1;
  cancelBackgroundThumbnails();
}

async function startBackgroundHierarchyPrefetch(runId: number): Promise<void> {
  // Yield once so foreground visible files and folder covers queue first.
  await Promise.resolve();

  const isPrefetchActive = (): boolean =>
    runId === backgroundPrefetchRunId &&
    !props.locked &&
    !props.publicMode &&
    !props.readonlyMode &&
    !props.preparingUnlock &&
    !props.computerMode &&
    !isTrash.value &&
    drive.value.displayMode.value === 'grid' &&
    vaultSession.isUnlocked.value;

  if (!isPrefetchActive()) return;

  const currentId = drive.value.currentFolderId.value;
  const visited = new Set<number>();
  if (currentId !== null) visited.add(currentId);

  const queue: Array<{ folder: DriveEntry; depth: number }> = [];
  for (const entry of visibleEntries.value) {
    if (entry.kind === 'folder' && entry.id > 0 && !visited.has(entry.id)) {
      visited.add(entry.id);
      queue.push({ folder: entry, depth: 1 });
    }
  }
  if (queue.length === 0) return;

  const currentFolderMediaCount = visibleEntries.value.filter(
    (entry) => entry.kind === 'file' && isMediaEntry(entry),
  ).length;
  let depth1Loaded = 0;
  let depth1Bytes = 0;

  const canPrefetchDepth = (depth: number): boolean => {
    const stats = getThumbnailCacheStats();
    if (depth === 1) {
      return (
        currentFolderMediaCount + depth1Loaded < stats.maxCount && depth1Bytes < stats.maxBytes
      );
    }
    return !isThumbnailCacheFull();
  };

  while (queue.length > 0 && isPrefetchActive()) {
    const nextDepth = queue[0]!.depth;
    if (!canPrefetchDepth(nextDepth)) break;

    const { folder, depth } = queue.shift()!;
    for (const subfolder of subfolderIndex.value.get(folder.id) ?? []) {
      if (!visited.has(subfolder.id)) {
        visited.add(subfolder.id);
        queue.push({ folder: subfolder, depth: depth + 1 });
      }
    }

    const children = [...(fileIndex.value.byFolder.get(folder.id) ?? [])];
    if (children.length === 0) continue;

    let cursor = 0;
    const workerCount = Math.min(BACKGROUND_PREFETCH_CONCURRENCY, children.length);
    const worker = async (): Promise<void> => {
      while (cursor < children.length) {
        if (!isPrefetchActive() || !canPrefetchDepth(depth)) return;
        const child = children[cursor++]!;
        const existingThumb = thumbnailFor(child);
        if (existingThumb) {
          if (depth === 1) {
            depth1Loaded += 1;
            depth1Bytes += existingThumb.length * 2;
          }
          continue;
        }

        if (!child.decryptedName && !isMediaEntry(child)) {
          const entriesSnapshot = drive.value.entries.value;
          await acquirePreviewDecryptSlot();
          try {
            if (!isPrefetchActive()) return;
            const decrypted = await vaultSession.decryptMetadataName(child.encryptedName);
            child.decryptedName = decrypted;
            if (drive.value.entries.value !== entriesSnapshot) {
              const currentMatch = fileIndex.value.byId.get(child.id);
              if (currentMatch && !currentMatch.decryptedName) {
                currentMatch.decryptedName = decrypted;
              }
            }
          } catch {
            continue;
          } finally {
            releasePreviewDecryptSlot();
          }
        }

        if (!isPrefetchActive() || !canPrefetchDepth(depth) || !isMediaEntry(child)) continue;

        await loadThumbnail(child, 'background');
        if (depth === 1) {
          const loadedThumb = thumbnailFor(child);
          if (loadedThumb) {
            depth1Loaded += 1;
            depth1Bytes += loadedThumb.length * 2;
          }
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }
}

const hierarchyPrefetchKey = computed(() => {
  if (
    props.locked ||
    props.publicMode ||
    props.readonlyMode ||
    props.preparingUnlock ||
    props.computerMode ||
    isTrash.value ||
    drive.value.displayMode.value !== 'grid' ||
    !vaultSession.isUnlocked.value
  ) {
    return '';
  }
  const folderIds = visibleEntries.value
    .filter((entry) => entry.kind === 'folder' && entry.id > 0)
    .map((entry) => entry.id)
    .join(',');
  return [
    getEntriesTreeVersion(drive.value.entries.value),
    drive.value.currentFolderId.value ?? 'root',
    folderIds,
  ].join(':');
});

watch(
  hierarchyPrefetchKey,
  (key) => {
    stopBackgroundPrefetch();
    if (!key) return;
    void startBackgroundHierarchyPrefetch(backgroundPrefetchRunId);
  },
  { immediate: true },
);
</script>

<template>
  <div
    ref="containerEl"
    class="file-list-container"
    :class="{
      'details-open': detailsOpen,
      'drag-selection': dragSelecting,
      'multi-selection': hasMultiSelection,
      'drag-over-root': dragOverRoot,
    }"
    data-testid="drive-file-list"
    :style="{
      '--explorer-columns': columnTemplate,
      '--details-pane-width': `${detailsPaneWidth}px`,
    }"
    @contextmenu="onContainerContextMenu"
    @click="onContainerClick"
    @mousedown="onContainerMouseDown"
    @dragover="onRootDragOver"
    @dragleave="onRootDragLeave"
    @drop="onRootDrop"
  >
    <div v-if="dragError && !visuallyLocked" class="drive-operation-message" role="alert">
      {{ dragError }}
      <button type="button" aria-label="Dispensar mensagem" @click="dragError = null">×</button>
    </div>
    <div
      v-if="dragSelecting"
      class="selection-box"
      :style="selectionBoxStyle"
      aria-hidden="true"
    ></div>

    <div v-if="drive.displayMode.value === 'grid'" class="grid-layout">
      <div class="grid-sort-header">
        <button class="sort-dropdown-btn" @click="setSort(drive.sortColumn.value)">
          {{ sortLabel }}
          <span class="material-symbols-outlined sort-icon-small">{{ sortIcon }}</span>
        </button>
      </div>

      <template v-if="useFolderSections">
        <div v-if="folders.length > 0" class="grid-section">
          <div class="grid-container folders-grid">
            <div
              v-for="entry in folders"
              :key="getEntryKey(entry.kind, entry.id)"
              class="grid-card folder-card selectable-item"
              role="button"
              :tabindex="visuallyLocked ? -1 : 0"
              :aria-label="displayName(entry)"
              :aria-pressed="visuallyLocked ? undefined : isSelected(entry)"
              :aria-disabled="visuallyLocked || undefined"
              :data-item-key="getEntryKey(entry.kind, entry.id)"
              :draggable="canDragEntry(entry) ? 'true' : 'false'"
              :class="{
                selected: isSelected(entry),
                'selection-anchor': isSelectionAnchor(entry),
                dragging: isDragged(entry),
                'drag-over': dragOverKey === getEntryKey(entry.kind, entry.id),
              }"
              @click="onEntryClick(entry, $event)"
              @dblclick="openEntry(entry, $event)"
              @contextmenu="openMenu(entry, $event)"
              @touchstart.passive="onEntryTouchStart(entry, $event)"
              @touchmove.passive="onEntryTouchMove($event)"
              @touchend="onEntryTouchEnd"
              @touchcancel="onEntryTouchEnd"
              @pointerdown="onEntryPointerDown(entry, $event)"
              @pointermove="onEntryPointerMove($event)"
              @pointerup="onEntryPointerUp"
              @pointercancel="onEntryPointerUp"
              @keydown="onEntryKeydown($event, entry)"
              @dragstart="onEntryDragStart($event, entry)"
              @dragover="onEntryDragOver($event, entry)"
              @dragleave="onEntryDragLeave(entry)"
              @drop="onEntryDrop($event, entry)"
              @dragend="onEntryDragEnd"
            >
              <div
                class="default-preview-viewport folder-preview-viewport"
                :class="{
                  'file-card-thumbnail': genericFolderIcon,
                  'is-icon-only': genericFolderIcon,
                }"
                aria-hidden="true"
              >
                <span v-if="genericFolderIcon" class="thumbnail-icon">
                  <FileTypeIcon
                    class="file-icon"
                    :class="iconClass(entry)"
                    :file-type="displayedFileType(entry)"
                    :file-name="visibleIconName(entry)"
                    :fallback-material-icon="iconName(entry)"
                    size="xl"
                  />
                </span>
                <div v-else class="folder-icon-slot">
                  <FileTypeIcon
                    class="file-icon folder-papirus-icon"
                    file-type="folder"
                    :folder-icon="visibleFolderIcon(entry)"
                    fallback-material-icon="folder"
                    size="xl"
                  />
                </div>
              </div>
              <div class="folder-card-content">
                <span class="file-name" :title="displayName(entry)">{{ displayName(entry) }}</span>
              </div>
            </div>
          </div>
        </div>

        <div v-if="files.length > 0" class="grid-section">
          <div class="grid-container files-grid">
            <div
              v-for="entry in files"
              :key="getEntryKey(entry.kind, entry.id)"
              class="grid-card file-card selectable-item"
              role="button"
              :tabindex="visuallyLocked ? -1 : 0"
              :aria-label="displayName(entry)"
              :aria-pressed="visuallyLocked ? undefined : isSelected(entry)"
              :aria-disabled="visuallyLocked || undefined"
              :data-item-key="getEntryKey(entry.kind, entry.id)"
              :draggable="canDragEntry(entry) ? 'true' : 'false'"
              :class="{
                selected: isSelected(entry),
                'selection-anchor': isSelectionAnchor(entry),
                dragging: isDragged(entry),
                'video-card': displayedFileType(entry) === 'video',
                'image-card': displayedFileType(entry) === 'image',
              }"
              @click="onEntryClick(entry, $event)"
              @dblclick="openEntry(entry, $event)"
              @contextmenu="openMenu(entry, $event)"
              @touchstart.passive="onEntryTouchStart(entry, $event)"
              @touchmove.passive="onEntryTouchMove($event)"
              @touchend="onEntryTouchEnd"
              @touchcancel="onEntryTouchEnd"
              @pointerdown="onEntryPointerDown(entry, $event)"
              @pointermove="onEntryPointerMove($event)"
              @pointerup="onEntryPointerUp"
              @pointercancel="onEntryPointerUp"
              @keydown="onEntryKeydown($event, entry)"
              @dragstart="onEntryDragStart($event, entry)"
              @dragend="onEntryDragEnd"
            >
              <div class="file-card-header">
                <div class="folder-card-content">
                  <span class="file-name" :title="displayName(entry)">{{
                    displayName(entry)
                  }}</span>
                </div>
              </div>
              <div
                class="default-preview-viewport file-card-thumbnail"
                :class="{ 'is-icon-only': visuallyLocked || !thumbnailFor(entry) }"
              >
                <span v-if="visuallyLocked || !thumbnailFor(entry)" class="thumbnail-icon">
                  <FileTypeIcon
                    class="file-icon"
                    :class="iconClass(entry)"
                    :file-type="displayedFileType(entry)"
                    :file-name="visibleIconName(entry)"
                    :fallback-material-icon="iconName(entry)"
                    size="xl"
                  />
                </span>
                <img
                  v-else
                  class="file-thumbnail-image"
                  :src="thumbnailFor(entry)"
                  alt=""
                  draggable="false"
                />
              </div>
            </div>
          </div>
        </div>
      </template>

      <div v-else class="grid-section">
        <div class="grid-container mixed-grid">
          <div
            v-for="entry in visibleEntries"
            :key="getEntryKey(entry.kind, entry.id)"
            class="grid-card selectable-item"
            role="button"
            :tabindex="visuallyLocked ? -1 : 0"
            :aria-label="displayName(entry)"
            :aria-pressed="visuallyLocked ? undefined : isSelected(entry)"
            :aria-disabled="visuallyLocked || undefined"
            :data-item-key="getEntryKey(entry.kind, entry.id)"
            :draggable="canDragEntry(entry) ? 'true' : 'false'"
            :class="{
              'file-card': true,
              selected: isSelected(entry),
              'selection-anchor': isSelectionAnchor(entry),
              'mixed-folder-card': entry.kind === 'folder',
              'video-card': entry.kind === 'file' && displayedFileType(entry) === 'video',
              'image-card': entry.kind === 'file' && displayedFileType(entry) === 'image',
              dragging: isDragged(entry),
              'drag-over': dragOverKey === getEntryKey(entry.kind, entry.id),
            }"
            @click="onEntryClick(entry, $event)"
            @dblclick="openEntry(entry, $event)"
            @contextmenu="openMenu(entry, $event)"
            @touchstart.passive="onEntryTouchStart(entry, $event)"
            @touchmove.passive="onEntryTouchMove($event)"
            @touchend="onEntryTouchEnd"
            @touchcancel="onEntryTouchEnd"
            @pointerdown="onEntryPointerDown(entry, $event)"
            @pointermove="onEntryPointerMove($event)"
            @pointerup="onEntryPointerUp"
            @pointercancel="onEntryPointerUp"
            @keydown="onEntryKeydown($event, entry)"
            @dragstart="onEntryDragStart($event, entry)"
            @dragover="onEntryDragOver($event, entry)"
            @dragleave="onEntryDragLeave(entry)"
            @drop="onEntryDrop($event, entry)"
            @dragend="onEntryDragEnd"
          >
            <template v-if="entry.kind === 'folder'">
              <div
                class="default-preview-viewport folder-preview-viewport"
                :class="{
                  'file-card-thumbnail': genericFolderIcon,
                  'is-icon-only': genericFolderIcon,
                }"
                aria-hidden="true"
              >
                <span v-if="genericFolderIcon" class="thumbnail-icon">
                  <FileTypeIcon
                    class="file-icon"
                    :class="iconClass(entry)"
                    :file-type="displayedFileType(entry)"
                    :file-name="visibleIconName(entry)"
                    :fallback-material-icon="iconName(entry)"
                    size="xl"
                  />
                </span>
                <div v-else class="folder-icon-slot">
                  <FileTypeIcon
                    class="file-icon folder-papirus-icon"
                    file-type="folder"
                    :folder-icon="visibleFolderIcon(entry)"
                    fallback-material-icon="folder"
                    size="xl"
                  />
                </div>
              </div>
              <div class="file-card-header">
                <div class="folder-card-content">
                  <span class="file-name" :title="displayName(entry)">{{
                    displayName(entry)
                  }}</span>
                </div>
              </div>
            </template>
            <template v-else>
              <div class="file-card-header">
                <div class="folder-card-content">
                  <span class="file-name" :title="displayName(entry)">{{
                    displayName(entry)
                  }}</span>
                </div>
              </div>
              <div
                class="default-preview-viewport file-card-thumbnail"
                :class="{ 'is-icon-only': visuallyLocked || !thumbnailFor(entry) }"
              >
                <span v-if="visuallyLocked || !thumbnailFor(entry)" class="thumbnail-icon">
                  <FileTypeIcon
                    class="file-icon"
                    :class="iconClass(entry)"
                    :file-type="displayedFileType(entry)"
                    :file-name="visibleIconName(entry)"
                    :fallback-material-icon="iconName(entry)"
                    size="xl"
                  />
                </span>
                <img
                  v-else
                  class="file-thumbnail-image"
                  :src="thumbnailFor(entry)"
                  alt=""
                  draggable="false"
                />
              </div>
            </template>
          </div>
        </div>
      </div>

      <DriveGridEmptyState v-if="isEmptyFolder" :text="emptyStateText" />
      <div
        v-if="visibleEntries.length < entries.length"
        ref="windowSentinel"
        class="list-window-sentinel"
      >
        <button type="button" class="load-more-entries-btn" @click="loadMoreEntries">
          Carregar mais
        </button>
      </div>
    </div>

    <div v-else class="file-list-table" role="table" aria-label="Arquivos">
      <div
        class="file-list-header"
        role="row"
        :class="{ 'compact-columns': isTrash, unlocked: !visuallyLocked }"
      >
        <div
          v-for="column in listColumns"
          :key="column.key"
          class="col"
          :class="`col-${column.key}`"
          role="columnheader"
          :aria-sort="columnSort(column.key)"
        >
          <button type="button" class="sortable-header" @click="setSort(column.key)">
            <span class="col-label">{{ column.label }}</span>
            <span
              v-if="columnSort(column.key)"
              class="material-symbols-outlined sort-icon"
              aria-hidden="true"
            >
              {{ sortIcon }}
            </span>
          </button>
          <span
            class="col-resizer"
            role="separator"
            tabindex="0"
            :aria-label="`Redimensionar coluna ${column.label}`"
            aria-orientation="vertical"
            :aria-valuemin="EXPLORER_COLUMN_MIN[column.key]"
            :aria-valuenow="columnWidth(column.key)"
            :aria-valuemax="1200"
            title="Arraste ou use as setas para redimensionar"
            @keydown="resizeColumnWithKeyboard($event, column.key)"
            @pointerdown="startColumnResize($event, column.key)"
            @pointermove="moveColumnResize"
            @pointerup="endColumnResize"
            @pointercancel="endColumnResize"
            @dblclick="resetColumnWidth(column.key, $event)"
            @click.stop
          ></span>
        </div>
      </div>

      <div class="file-list-body" role="rowgroup">
        <div
          v-for="entry in visibleEntries"
          :key="getEntryKey(entry.kind, entry.id)"
          class="file-row selectable-item"
          :data-item-key="getEntryKey(entry.kind, entry.id)"
          :draggable="canDragEntry(entry) ? 'true' : 'false'"
          :class="{
            'compact-columns': isTrash,
            unlocked: !visuallyLocked,
            selected: isSelected(entry),
            'selection-anchor': isSelectionAnchor(entry),
            dragging: isDragged(entry),
            'drag-over': dragOverKey === getEntryKey(entry.kind, entry.id),
          }"
          tabindex="0"
          role="row"
          :aria-label="displayName(entry)"
          @click="onEntryClick(entry, $event)"
          @dblclick="openEntry(entry, $event)"
          @contextmenu="openMenu(entry, $event)"
          @touchstart.passive="onEntryTouchStart(entry, $event)"
          @touchmove.passive="onEntryTouchMove($event)"
          @touchend="onEntryTouchEnd"
          @touchcancel="onEntryTouchEnd"
          @pointerdown="onEntryPointerDown(entry, $event)"
          @pointermove="onEntryPointerMove($event)"
          @pointerup="onEntryPointerUp"
          @pointercancel="onEntryPointerUp"
          @keydown="onEntryKeydown($event, entry)"
          @dragstart="onEntryDragStart($event, entry)"
          @dragover="onEntryDragOver($event, entry)"
          @dragleave="onEntryDragLeave(entry)"
          @drop="onEntryDrop($event, entry)"
          @dragend="onEntryDragEnd"
        >
          <div class="col col-name" role="cell">
            <FileTypeIcon
              class="file-icon"
              :class="iconClass(entry)"
              :file-type="displayedFileType(entry)"
              :file-name="visibleIconName(entry)"
              :folder-icon="visibleFolderIcon(entry)"
              :fallback-material-icon="iconName(entry)"
              size="sm"
            />
            <span class="file-name" :title="displayName(entry)">{{ displayName(entry) }}</span>
          </div>
          <div v-if="!isTrash" class="col col-type" role="cell">
            {{ typeLabel(entry) }}
          </div>
          <div v-if="!isTrash" class="col col-modified" role="cell">
            {{ entryModified(entry) }}
          </div>
          <div class="col col-size" role="cell">{{ entrySize(entry) }}</div>
        </div>
        <div
          v-if="visibleEntries.length < entries.length"
          ref="windowSentinel"
          class="list-window-sentinel"
        >
          <button type="button" class="load-more-entries-btn" @click="loadMoreEntries">
            Carregar mais
          </button>
        </div>
        <DriveGridEmptyState v-if="isEmptyFolder" :text="emptyStateText" />
      </div>
    </div>

    <div
      v-if="menuEntry"
      ref="menuPanel"
      class="action-menu"
      role="group"
      :aria-label="`Ações de ${displayName(menuEntry)}`"
      tabindex="-1"
      :style="{ top: `${menuPosition.y}px`, left: `${menuPosition.x}px` }"
      @click.stop
      @keydown="onMenuKeydown"
      @contextmenu.prevent
    >
      <button v-if="menuEntry.id === -9999" class="menu-item" @click="runAction('open-folder')">
        Subir uma pasta
      </button>
      <template v-else-if="bulkMenuActive">
        <template v-if="isTrash">
          <button class="menu-item" @click="runBulkMenuAction('restore')">
            Restaurar selecionados
          </button>
          <button class="menu-item danger" @click="runBulkMenuAction('delete')">
            Excluir selecionados permanentemente
          </button>
        </template>
        <template v-else>
          <button class="menu-item" @click="runBulkMenuAction('move')">
            Mover selecionados para pasta
          </button>
          <button
            v-if="canMoveSelectionBetweenDisks"
            class="menu-item"
            @click="runBulkMenuAction('storage-move')"
          >
            Mover selecionados entre discos
          </button>
          <button class="menu-item" @click="runBulkMenuAction('rename')">
            Renomear selecionados
          </button>
          <button class="menu-item" @click="runBulkMenuAction('download')">
            Baixar selecionados
          </button>
          <button class="menu-item danger" @click="runBulkMenuAction('delete')">
            Mover selecionados para a lixeira
          </button>
        </template>
      </template>
      <template v-else>
        <template
          v-if="(menuOpenedFromMobile || readonlyMode) && !isTrash && menuEntry.kind === 'folder'"
        >
          <button class="menu-item" @click="runAction('open-folder')">
            <span class="material-symbols-outlined">folder_open</span>
            Abrir
          </button>
          <div v-if="!readonlyMode" class="menu-divider"></div>
        </template>
        <template v-if="!isTrash">
          <template v-if="menuEntry.kind === 'file'">
            <button
              v-if="previewKind(menuEntry)"
              class="menu-item"
              data-preview-action
              @click="runAction('preview', $event)"
            >
              <span class="material-symbols-outlined">visibility</span>
              Visualizar
            </button>
            <button class="menu-item" @click="runAction('download')">
              <span class="material-symbols-outlined">download</span>
              Baixar
            </button>
          </template>
          <button
            v-if="menuEntry.kind === 'folder' && canDownloadFolder(menuEntry)"
            class="menu-item"
            @click="runAction('download')"
          >
            <span class="material-symbols-outlined">download</span>
            Baixar pasta
          </button>
          <button
            v-if="canMoveMenuEntryBetweenDisks"
            class="menu-item"
            @click="runAction('storage-move')"
          >
            <span class="material-symbols-outlined">drive_file_move</span>
            Mover entre discos...
          </button>
          <button v-if="!readonlyMode" class="menu-item" @click="runAction('move')">
            <span class="material-symbols-outlined">drive_file_move</span>
            Mover para pasta...
          </button>
          <button
            v-if="
              !readonlyMode &&
              (menuEntry.kind === 'file' || publicMode) &&
              (!computerMode || menuEntry.kind === 'file')
            "
            class="menu-item"
            @click="runAction('share')"
          >
            <span class="material-symbols-outlined">share</span>
            {{ menuEntry.kind === 'folder' ? 'Compartilhar pasta' : 'Compartilhar' }}
          </button>
          <button
            v-if="!computerMode && !readonlyMode"
            class="menu-item"
            @click="runAction('rename')"
          >
            <span class="material-symbols-outlined">edit</span>
            Renomear
          </button>
          <button
            v-if="menuEntry.kind === 'folder' && !publicMode && !computerMode && !readonlyMode"
            class="menu-item"
            @click="runAction('toggle-pin')"
          >
            <span class="material-symbols-outlined">push_pin</span>
            {{ isPinned(menuEntry) ? 'Desafixar do acesso rápido' : 'Fixar no acesso rápido' }}
          </button>
          <button
            v-if="menuEntry.kind === 'folder' && !computerMode && !readonlyMode"
            class="menu-item"
            @click="runAction('properties', $event)"
          >
            <span class="material-symbols-outlined">info</span>
            Propriedades
          </button>
          <div v-if="!computerMode && !readonlyMode" class="menu-divider"></div>
          <button
            v-if="!computerMode && !readonlyMode"
            class="menu-item danger"
            @click="runAction('trash')"
          >
            <span class="material-symbols-outlined danger">delete</span>
            {{ publicMode ? 'Excluir' : 'Mover para a lixeira' }}
          </button>
        </template>
        <template v-else>
          <button class="menu-item" @click="runAction('restore')">
            <span class="material-symbols-outlined">restore</span>
            Restaurar
          </button>
          <div class="menu-divider"></div>
          <button class="menu-item danger" @click="runAction('permanent-delete')">
            <span class="material-symbols-outlined danger">delete_forever</span>
            Excluir permanentemente
          </button>
        </template>
      </template>
    </div>

    <div
      v-if="containerMenuOpen"
      class="action-menu"
      :style="{ top: `${containerMenuPosition.y}px`, left: `${containerMenuPosition.x}px` }"
      @click.stop
    >
      <template v-if="visuallyLocked">
        <button class="menu-item" @click="runUnlock">
          <span class="material-symbols-outlined">lock_open</span>
          Desbloquear Cofre
        </button>
      </template>
      <template v-else-if="computerMode">
        <button class="menu-item" @click="runContainerRefresh">
          <span class="material-symbols-outlined">refresh</span>
          Atualizar
        </button>
      </template>
      <template v-else>
        <button class="menu-item" @click="runContainerAction('create-folder')">
          <span class="material-symbols-outlined">create_new_folder</span>
          Nova pasta
        </button>
        <div class="menu-divider"></div>
        <button class="menu-item" @click="runContainerAction('upload-files')">
          <span class="material-symbols-outlined">upload_file</span>
          Upload arquivo
        </button>
        <button class="menu-item" @click="runContainerAction('upload-folder')">
          <span class="material-symbols-outlined">drive_folder_upload</span>
          Importar pasta
        </button>
      </template>
    </div>

    <span
      v-if="detailsOpen"
      class="details-resizer"
      role="separator"
      aria-orientation="vertical"
      title="Arraste para redimensionar os detalhes; clique duplo para restaurar"
      @pointerdown="startDetailsResize"
      @pointermove="moveDetailsResize"
      @pointerup="endDetailsResize"
      @pointercancel="endDetailsResize"
      @dblclick="resetDetailsPaneWidth"
      @click.stop
    ></span>
    <aside v-if="detailsOpen" class="details-pane" aria-label="Detalhes do item">
      <header class="details-pane-header">
        <span>Detalhes</span>
        <button class="details-close" aria-label="Fechar detalhes" @click="closeDetails">
          <span class="material-symbols-outlined">close</span>
        </button>
      </header>

      <template v-if="selectedEntries.length > 1">
        <div class="details-preview details-placeholder-preview">
          <span class="material-symbols-outlined details-placeholder-icon">select_all</span>
        </div>
        <h3 class="details-name">{{ selectedEntries.length }} itens selecionados</h3>
        <div class="details-warning">
          <span class="material-symbols-outlined">info</span>
          <span
            >Selecione um único arquivo para obter mais informações e compartilhar seu conteúdo de
            nuvem.</span
          >
        </div>
        <div
          v-if="showBulkActions"
          class="details-bulk-actions"
          role="group"
          aria-label="Ações da seleção"
        >
          <button
            type="button"
            class="details-action"
            @click="emit('bulk-move', selectedEntries, $event.currentTarget as HTMLElement)"
          >
            <span class="material-symbols-outlined">drive_file_move</span>
            Mover
          </button>
          <button
            v-if="canMoveSelectionBetweenDisks"
            type="button"
            class="details-action"
            @click="emit('bulk-storage-move', selectedEntries, $event.currentTarget as HTMLElement)"
          >
            <span class="material-symbols-outlined">swap_horiz</span>
            Mover entre discos
          </button>
          <button
            type="button"
            class="details-action"
            @click="emit('bulk-rename', selectedEntries, $event.currentTarget as HTMLElement)"
          >
            <span class="material-symbols-outlined">edit</span>
            Renomear
          </button>
          <button
            type="button"
            class="details-action"
            @click="emit('bulk-download', selectedEntries)"
          >
            <span class="material-symbols-outlined">download</span>
            Baixar
          </button>
          <button
            type="button"
            class="details-action danger"
            @click="emit('bulk-trash', selectedEntries)"
          >
            <span class="material-symbols-outlined">delete</span>
            Excluir
          </button>
        </div>
      </template>

      <template v-else-if="detailEntry">
        <div
          v-if="detailEntry.kind === 'folder' && !genericFolderIcon"
          class="details-preview details-placeholder-preview"
        >
          <div class="details-folder-art">
            <div class="folder-icon-slot">
              <FileTypeIcon
                class="file-icon folder-papirus-icon"
                file-type="folder"
                :folder-icon="visibleFolderIcon(detailEntry)"
                fallback-material-icon="folder"
                size="xl"
              />
            </div>
          </div>
        </div>
        <div v-else class="details-preview">
          <img
            v-if="detailEntry.kind === 'file' && !visuallyLocked && detailsThumbnail(detailEntry)"
            draggable="false"
            :src="detailsThumbnail(detailEntry)"
            :alt="displayName(detailEntry)"
          />
          <FileTypeIcon
            v-else
            class="file-icon"
            :class="iconClass(detailEntry)"
            :file-type="displayedFileType(detailEntry)"
            :file-name="visibleIconName(detailEntry)"
            :folder-icon="visibleFolderIcon(detailEntry)"
            :fallback-material-icon="iconName(detailEntry)"
            size="md"
          />
        </div>

        <h3 class="details-name" :title="displayName(detailEntry)">
          {{ displayName(detailEntry) }}
        </h3>
        <div class="details-section-title">Detalhes</div>

        <dl class="details-list">
          <div>
            <dt>Tipo</dt>
            <dd>{{ detailsType(detailEntry) }}</dd>
          </div>
          <div class="details-size">
            <dt>{{ publicMode || readonlyMode ? 'Tamanho' : 'Tamanho armazenado' }}</dt>
            <dd>{{ detailsSize(detailEntry) }}</dd>
          </div>
          <div>
            <dt>Proprietário</dt>
            <dd>{{ detailsOwner() }}</dd>
          </div>
          <div>
            <dt>Modificado</dt>
            <dd>{{ detailsModified() }}</dd>
          </div>
          <div v-if="isTrash && detailEntry.deletedAt">
            <dt>Excluído em</dt>
            <dd>{{ detailEntry.deletedAt }}</dd>
          </div>
          <div>
            <dt>Local</dt>
            <dd>{{ detailsProvider(detailEntry) }}</dd>
          </div>
          <div>
            <dt>Pasta</dt>
            <dd>{{ detailsParent(detailEntry) }}</dd>
          </div>
          <div
            v-if="
              !visuallyLocked &&
              !readonlyMode &&
              !isTrash &&
              (detailEntry.kind === 'file' || publicMode)
            "
          >
            <dt>Compartilhamento</dt>
            <dd>
              {{
                (publicMode ? detailEntry.shareUuid : detailEntry.hasActivePublicShare)
                  ? 'Ativo'
                  : 'Não compartilhado'
              }}
            </dd>
          </div>
        </dl>

        <div v-if="!visuallyLocked" class="details-actions">
          <button v-if="isTrash" class="details-action" @click="emit('restore', detailEntry)">
            Restaurar
          </button>
          <button
            v-if="isTrash"
            class="details-action"
            @click="emit('permanent-delete', detailEntry)"
          >
            Excluir permanentemente
          </button>
          <button
            v-if="detailEntry.kind === 'folder'"
            class="details-action primary"
            @click="openDetailsEntry(detailEntry)"
          >
            <span class="material-symbols-outlined">folder_open</span>
            Abrir
          </button>
          <template v-else>
            <button
              v-if="!isTrash && previewKind(detailEntry)"
              class="details-action primary"
              @click="requestPreview(detailEntry, $event.currentTarget as HTMLElement)"
            >
              <span class="material-symbols-outlined">visibility</span>
              Visualizar
            </button>
            <button class="details-action" @click="emit('download', detailEntry)">
              <span class="material-symbols-outlined">download</span>
              Baixar
            </button>
          </template>
          <button
            v-if="canDownloadFolder(detailEntry)"
            class="details-action"
            @click="emit('download', detailEntry)"
          >
            <span class="material-symbols-outlined">download</span>
            Baixar pasta
          </button>
          <button
            v-if="!isTrash && (detailEntry.kind === 'file' || publicMode)"
            class="details-action"
            @click="emit('share', detailEntry)"
          >
            <span class="material-symbols-outlined">share</span>
            {{ detailEntry.kind === 'folder' ? 'Compartilhar pasta' : 'Compartilhar' }}
          </button>
          <button
            v-if="!isTrash && !computerMode"
            class="details-action"
            @click="emit('rename', detailEntry)"
          >
            <span class="material-symbols-outlined">edit</span>
            Renomear
          </button>
        </div>
      </template>

      <template v-else>
        <div class="details-preview details-placeholder-preview">
          <div class="details-folder-art">
            <div class="folder-icon-slot">
              <FileTypeIcon
                class="file-icon folder-papirus-icon"
                file-type="folder"
                :folder-icon="currentFolderIcon"
                fallback-material-icon="folder"
                size="xl"
              />
            </div>
          </div>
        </div>
        <h3 class="details-name">
          {{ detailsFolderLabel }} ({{ detailsItemCount }}
          {{ detailsItemCount === 1 ? 'item' : 'itens' }})
        </h3>
        <div class="details-warning">
          <span class="material-symbols-outlined">info</span>
          <span
            >Selecione um único arquivo para obter mais informações e compartilhar seu conteúdo de
            nuvem.</span
          >
        </div>
      </template>
    </aside>

    <div class="file-list-view-toggle" role="group" aria-label="Modo de exibição">
      <button
        :class="{ active: drive.displayMode.value === 'list' }"
        title="Modo lista"
        aria-label="Modo lista"
        @click="setDisplayMode('list')"
      >
        <span class="material-symbols-outlined">view_list</span>
      </button>
      <button
        :class="{ active: drive.displayMode.value === 'grid' }"
        title="Modo grade"
        aria-label="Modo grade"
        @click="setDisplayMode('grid')"
      >
        <span class="material-symbols-outlined">grid_view</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.file-list-container {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  box-sizing: border-box;
  position: relative;
  background: var(--default-workspace-bg);
  color: var(--default-workspace-text);
  font-family: 'Segoe UI', sans-serif;
}

.grid-layout {
  flex: 1 1 auto;
  min-height: 0;
  height: auto;
  padding: 8px 12px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow-y: auto;
  overflow-x: hidden;
  align-content: start;
  align-items: stretch;
  box-sizing: border-box;
  background: var(--default-workspace-bg);
}

.grid-sort-header {
  display: flex;
  align-items: center;
  position: relative;
  min-height: 30px;
  margin: 0;
  border-bottom: 1px solid var(--default-workspace-border);
}

.sort-dropdown-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 16px;
  height: 40px;
  border: 1px solid transparent;
  border-radius: 0;
  background: transparent;
  color: var(--default-workspace-muted);
  font-family: inherit;
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
}

.sort-dropdown-btn:hover {
  background: var(--default-context-hover);
  border-color: var(--default-context-border);
  color: var(--default-workspace-text);
}

.sort-icon-small {
  font-size: 16px;
}

.grid-section {
  min-width: 0;
}

.grid-container {
  display: grid;
  gap: 6px;
  width: 100%;
  align-content: start;
  align-items: start;
}

.folders-grid,
.files-grid,
.mixed-grid {
  grid-template-columns: repeat(auto-fill, 160px);
}

.grid-card {
  width: 160px;
  min-width: 0;
  height: auto;
  padding: 6px 6px 5px;
  box-sizing: border-box;
  border: 1px solid transparent;
  border-radius: 0;
  background: transparent;
  position: relative;
  cursor: pointer;
  user-select: none;
  overflow: hidden;
}

.grid-card:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: -2px;
}

.grid-card:hover {
  border-color: var(--default-workspace-border);
  background: var(--default-workspace-hover);
}

.grid-card.selected {
  border-color: var(--default-item-selected-border);
  background: var(--default-item-selected-bg);
}

.multi-selection .grid-card.selected:not(.selection-anchor) {
  border-color: var(--default-workspace-selected-border);
}

.drag-selection .grid-card.selected {
  border-color: var(--default-workspace-selected-border);
}

.folder-card,
.folder-card.mixed-folder-card,
.mixed-folder-card {
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
  align-items: stretch;
  padding: 6px 6px 5px;
}

.mixed-folder-card .file-card-header {
  width: 100%;
  max-width: 100%;
  height: auto;
  min-height: 32px;
  padding: 0 2px;
  justify-content: center;
  align-self: center;
  box-sizing: border-box;
}

.mixed-folder-card .file-card-header .folder-card-content {
  width: 100%;
  height: auto;
  min-height: 0;
  padding: 0;
}

.default-preview-viewport {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 148px;
  height: 83px;
  margin: 0 0 4px;
  box-sizing: border-box;
  overflow: hidden;
  flex: 0 0 83px;
}

.folder-icon-slot {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  background: transparent;
  border: none;
}

.folder-card-content {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  gap: 0;
  width: 100%;
  max-width: 100%;
  height: auto;
  min-height: 32px;
  padding: 0 2px;
  box-sizing: border-box;
  align-self: center;
}

.folder-card-content .file-name {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  max-height: 32px;
  color: var(--default-workspace-text);
  font-size: 12px;
  font-weight: 400;
  line-height: 1.3;
  text-align: center;
  white-space: normal;
  overflow: hidden;
  overflow-wrap: anywhere;
  text-overflow: ellipsis;
}

.file-card {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  height: auto;
}

.file-card-header {
  order: 2;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  width: 100%;
  height: auto;
  min-height: 32px;
  padding: 0 2px;
  box-sizing: border-box;
  flex-shrink: 0;
}

.file-card-header .folder-card-content {
  height: auto;
  min-height: 0;
  padding: 0;
  width: 100%;
}

.file-card-header .file-name {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  color: var(--default-workspace-text);
  font-size: 12px;
  font-weight: 400;
  line-height: 1.3;
  text-align: center;
  white-space: normal;
  max-height: 32px;
  overflow: hidden;
  overflow-wrap: anywhere;
  text-overflow: ellipsis;
}

.file-card-thumbnail {
  order: 1;
  border-radius: 0;
  border: 1px solid var(--default-media-border);
  background-color: var(--default-thumbnail-bg);
}

.file-thumbnail-image {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.file-card-thumbnail.is-icon-only {
  border-color: transparent;
  background-color: transparent;
  box-shadow: none;
}

.folder-preview-viewport.file-card-thumbnail {
  order: 0;
}

.video-card .file-card-thumbnail:not(.is-icon-only) {
  border-color: #707070;
  box-shadow: inset 0 0 0 2px #0d0d0d;
}

.image-card .file-card-thumbnail:not(.is-icon-only) {
  border-color: var(--default-workspace-border);
}

.thumbnail-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  flex: 0 0 auto;
  vertical-align: middle;
  line-height: 1;
}

.thumbnail-icon .file-icon {
  font-size: 24px;
  line-height: 24px;
}

.file-icon {
  font-size: 24px;
  flex: 0 0 auto;
  flex-shrink: 0;
  user-select: none;
  transition: color 250ms cubic-bezier(0.4, 0, 0.2, 1);
}

.file-icon.folder {
  color: var(--default-folder);
  font-variation-settings: 'FILL' 1;
}

.file-icon.pdf,
.file-icon.image,
.file-icon.video {
  color: #ea4335;
}

.file-icon.doc {
  color: #4285f4;
}

.file-icon.spreadsheet {
  color: #34a853;
}

.file-icon.audio {
  color: #ff6d00;
}

.file-icon.default {
  color: #5f6368;
}

.file-icon.unknown {
  color: inherit;
}

.grid-empty-state {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 220px;
  padding: 24px;
  color: var(--default-workspace-muted);
  font-size: 13px;
}

.file-list-table {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.file-list-header {
  display: grid;
  grid-template-columns: var(--explorer-columns, minmax(160px, 1fr) 140px 160px 140px);
  align-items: center;
  height: 30px;
  padding: 0 12px;
  border-bottom: 1px solid var(--default-workspace-border);
  background: var(--default-workspace-surface);
  box-sizing: border-box;
}

.file-list-header.unlocked {
  grid-template-columns: var(--explorer-columns, minmax(160px, 1fr) 140px 160px 140px);
}

.file-list-header.compact-columns,
.file-row.compact-columns {
  grid-template-columns: var(--explorer-columns, minmax(0, 1fr) 140px);
}

.file-list-header .col {
  position: relative;
  align-self: stretch;
  display: flex;
  align-items: center;
  min-width: 0;
}

.file-row > .col {
  position: relative;
  align-self: center;
  display: flex;
  align-items: center;
  min-width: 0;
}

.file-list-header .col:not(:last-child),
.file-row > .col:not(:last-child) {
  padding-right: 12px;
}

.sortable-header {
  display: flex;
  align-items: center;
  gap: 4px;
  background: transparent;
  border: none;
  padding: 0;
  color: var(--default-workspace-muted);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: normal;
  cursor: pointer;
  text-align: left;
  user-select: none;
}

.sortable-header:hover {
  color: var(--default-workspace-text);
}

.sort-icon {
  font-size: 16px;
}

.col-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-list-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  box-sizing: border-box;
  background: var(--default-workspace-bg);
}

.file-row {
  display: grid;
  grid-template-columns: var(--explorer-columns, minmax(160px, 1fr) 140px 160px 140px);
  align-items: center;
  height: 36px;
  padding: 0 12px;
  border-bottom: 1px solid var(--default-workspace-border);
  color: var(--default-workspace-text);
  cursor: pointer;
  outline: none;
  position: relative;
  box-sizing: border-box;
  content-visibility: auto;
  contain-intrinsic-size: auto 36px;
}

.file-row.unlocked {
  grid-template-columns: var(--explorer-columns, minmax(160px, 1fr) 140px 160px 140px);
}

.file-row:hover,
.file-row:active {
  background: var(--default-workspace-hover);
}

.file-row:focus-visible {
  outline: 1px solid var(--default-item-selected-border);
  outline-offset: -1px;
  background: var(--default-item-selected-bg);
}

.file-row.selected {
  background: var(--default-item-selected-bg);
  outline: 1px solid var(--default-item-selected-border);
  outline-offset: -1px;
}

.multi-selection .file-row.selected:not(.selection-anchor),
.drag-selection .file-row.selected {
  outline-color: var(--default-workspace-selected-border);
}

.col-name {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.file-name {
  font-size: 13px;
  color: var(--default-workspace-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.file-list-header .col-type,
.file-list-header .col-modified {
  font-size: 13px;
  color: var(--default-workspace-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.file-list-header .col-modified {
  font-weight: 500;
  line-height: normal;
}

.file-list-header .col-size {
  font-size: 13px;
  font-weight: 500;
}

.file-row .col-type,
.file-row .col-modified {
  font-size: 12.5px;
  color: var(--default-workspace-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.file-row .col-size {
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--default-workspace-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.action-menu {
  position: fixed;
  z-index: 1000;
  display: flex;
  flex-direction: column;
  width: min(220px, calc(100vw - 16px));
  max-height: calc(100dvh - 16px);
  box-sizing: border-box;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 4px;
  background: var(--default-context-bg);
  border: 1px solid var(--default-context-border);
  box-shadow: var(--default-context-shadow);
}

.menu-item {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 30px;
  padding: 5px 10px;
  border: 0;
  background: transparent;
  color: var(--default-workspace-text);
  font:
    12px 'Segoe UI',
    sans-serif;
  text-align: left;
  cursor: pointer;
}

.menu-item:hover {
  background: var(--default-context-hover);
  color: var(--default-workspace-text);
}

.menu-item .material-symbols-outlined {
  font-size: 17px;
  color: var(--default-workspace-muted);
}

.menu-item.danger,
.menu-item .danger {
  color: #f28b82;
}

.menu-divider {
  height: 1px;
  margin: 4px 0;
  background: var(--default-context-border);
}

.details-pane {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: var(--details-pane-width, 300px);
  min-width: 240px;
  max-width: calc(100% - 240px);
  z-index: 20;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 14px 16px;
  box-sizing: border-box;
  overflow-y: auto;
  background: var(--default-workspace-surface);
  border-left: 1px solid var(--default-workspace-border);
  color: var(--default-workspace-text);
}

.details-open .file-list-header,
.details-open .file-list-body,
.details-open .grid-layout {
  margin-right: var(--details-pane-width, 300px);
}

.details-resizer {
  position: absolute;
  top: 0;
  bottom: 0;
  right: calc(var(--details-pane-width, 300px) - 4px);
  z-index: 25;
  width: 8px;
  cursor: col-resize;
  touch-action: none;
  user-select: none;
}

.details-resizer::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 3px;
  width: 1px;
  background: transparent;
}

.details-resizer:hover::after {
  background: var(--default-workspace-muted);
}

.details-pane-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--default-workspace-border);
  font-size: 13px;
  font-weight: 700;
}

.details-close {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  display: inline-flex;
  padding: 2px;
}

.details-close .material-symbols-outlined {
  font-size: 18px;
}

.details-preview {
  height: 220px;
  display: grid;
  place-items: center;
  background: var(--default-thumbnail-bg);
  border: 1px solid var(--default-workspace-border);
  overflow: hidden;
}

.details-preview:not(.details-placeholder-preview) {
  position: relative;
}

.details-preview:not(.details-placeholder-preview) img {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.details-preview .file-icon {
  transform: scale(2.2);
}

.details-name {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  overflow-wrap: anywhere;
}

.details-section-title {
  margin: 16px 0 2px;
  font-size: 13px;
  font-weight: 700;
}

.details-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
  margin: 0;
}

.details-list > div {
  display: grid;
  grid-template-columns: 108px minmax(0, 1fr);
  gap: 8px;
  font-size: 12px;
}

.details-list > .details-size {
  grid-template-columns: minmax(108px, max-content) minmax(0, 1fr);
  white-space: nowrap;
}

.details-list dt {
  color: var(--default-workspace-muted);
}

.details-list dd {
  margin: 0;
  overflow-wrap: anywhere;
  text-align: right;
}

.details-placeholder-preview {
  height: 220px;
  flex: 0 0 220px;
  background: transparent;
  border: 0;
}

.details-folder-art {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 140px;
  height: 100px;
}

.details-folder-art .folder-papirus-icon {
  transform: scale(1.45);
}

.details-placeholder-icon {
  font-size: 56px;
  color: var(--default-workspace-muted);
}

.details-warning {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-top: 8px;
  padding: 10px 12px;
  border: 1px solid var(--default-workspace-border);
  color: var(--default-workspace-muted);
  font-size: 12px;
  line-height: 1.45;
  text-align: left;
}

.details-warning .material-symbols-outlined {
  flex: 0 0 auto;
  margin-top: 1px;
  font-size: 18px;
}

.details-bulk-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
}

.details-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: auto;
  padding-top: 10px;
  border-top: 1px solid var(--default-workspace-border);
}

.details-action {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--default-border-strong);
  border-radius: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.details-action:hover {
  background: var(--default-hover);
}

.details-action.primary {
  border-color: var(--default-border-strong);
  color: var(--default-workspace-text);
}

.details-action.danger {
  color: var(--default-danger, #c62828);
}

.details-action .material-symbols-outlined {
  font-size: 16px;
}

.details-open .file-list-view-toggle {
  right: calc(var(--details-pane-width, 300px) + 12px);
}

.file-list-view-toggle {
  position: absolute;
  right: 12px;
  bottom: 12px;
  z-index: 30;
  display: flex;
  border: 1px solid var(--default-border-strong);
  border-radius: 0;
  overflow: hidden;
  background: var(--default-surface);
}

.file-list-view-toggle button {
  display: flex;
  align-items: center;
  justify-content: center;
  border: 0;
  background: transparent;
  padding: 4px 12px;
  color: var(--default-muted);
  cursor: pointer;
}

.file-list-view-toggle button:hover {
  background: rgba(68, 71, 70, 0.08);
}

.file-list-view-toggle button.active {
  background: var(--default-context-hover);
  color: var(--default-workspace-text);
}

.file-list-view-toggle button:first-child {
  border-right: 1px solid var(--default-border-strong);
}

.file-list-view-toggle .material-symbols-outlined {
  font-size: 20px;
  font-variation-settings:
    'FILL' 0,
    'wght' 300,
    'GRAD' 0,
    'opsz' 20;
}

@media (max-width: 768px) {
  .file-list-container,
  .file-list-container *,
  .grid-sort-header,
  .sort-dropdown-btn,
  .grid-card,
  .file-row {
    -webkit-touch-callout: none;
    -webkit-user-select: none;
    user-select: none;
    -webkit-user-drag: none;
  }

  .grid-card[draggable='true'],
  .file-row[draggable='true'] {
    -webkit-user-drag: none !important;
  }

  .col-type,
  .col-modified,
  .col-owner,
  .col-resizer,
  .details-resizer,
  .col-size-desktop-suffix {
    display: none !important;
  }

  .file-list-header,
  .file-list-header.unlocked,
  .file-row,
  .file-row.unlocked {
    grid-template-columns: minmax(0, 1fr) 86px !important;
    padding: 0 10px !important;
  }

  .file-row {
    min-height: 44px;
    height: auto;
    padding-top: 4px !important;
    padding-bottom: 4px !important;
  }

  .col-name {
    gap: 8px;
  }

  .folders-grid,
  .files-grid,
  .mixed-grid {
    grid-template-columns: repeat(auto-fill, minmax(136px, 1fr));
    justify-items: center;
    gap: 8px;
  }

  .grid-card {
    width: 100%;
    max-width: 180px;
  }

  .default-preview-viewport {
    width: 100%;
    height: auto;
    aspect-ratio: 16 / 9;
    flex: 0 0 auto;
  }

  .action-menu {
    max-width: calc(100vw - 16px);
    max-height: calc(100dvh - 24px);
    overflow-y: auto;
  }

  .menu-item {
    min-height: 40px;
    font-size: 13px;
    padding: 6px 12px;
  }

  .details-open .file-list-header,
  .details-open .file-list-body,
  .details-open .grid-layout {
    margin-right: 0;
  }

  .details-open .file-list-view-toggle {
    right: 12px;
  }

  .details-pane {
    position: absolute;
    inset: 0;
    width: 100% !important;
    max-width: 100% !important;
    min-width: 0;
    z-index: 40;
    padding: 14px 16px calc(20px + env(safe-area-inset-bottom, 0px));
  }
}

.col-resizer {
  position: absolute;
  top: 0;
  right: -4px;
  bottom: 0;
  z-index: 6;
  width: 9px;
  cursor: col-resize;
  touch-action: none;
  user-select: none;
}

.col-resizer::after {
  content: '';
  position: absolute;
  top: 5px;
  bottom: 5px;
  left: 4px;
  width: 1px;
  background: transparent;
}

.col-resizer:focus-visible::after,
.col-resizer:hover::after,
body.col-resizing .col-resizer::after {
  background: #9ca3af;
}

body.col-resizing {
  cursor: col-resize;
  user-select: none;
}

.grid-card.dragging,
.file-row.dragging {
  opacity: 0.45;
}

.grid-card.drag-over,
.file-row.drag-over {
  outline: 2px solid var(--default-accent, #1a73e8);
  outline-offset: -2px;
  background: var(--default-item-selected-bg, #e8f0fe);
}

.file-list-container.drag-over-root {
  box-shadow: inset 0 0 0 2px var(--default-accent, #1a73e8);
}

.grid-card[draggable='true'],
.file-row[draggable='true'] {
  -webkit-user-drag: element;
}

@media (max-width: 768px) {
}
</style>
