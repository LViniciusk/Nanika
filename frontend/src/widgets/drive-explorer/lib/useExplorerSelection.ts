import { computed, ref, onUnmounted, watch, type Ref } from 'vue';
import {
  getEntryKey,
  type DriveState,
  type DriveEntry,
} from '@/entities/drive-entry/model/drive-state';
import { useDragRectangle, canStartDragRectangle } from '@/shared/ui/useDragRectangle';

interface SelectionOptions {
  drive: Readonly<Ref<DriveState>>;
  visuallyLocked: Readonly<Ref<boolean>>;
  containerEl: Ref<HTMLElement | null>;
  scroller: Ref<HTMLElement | null>;
  orderedEntries: Readonly<Ref<DriveEntry[]>>;
  visibleEntries: Readonly<Ref<DriveEntry[]>>;
}

export function useExplorerSelection({
  drive,
  visuallyLocked,
  containerEl,
  scroller,
  orderedEntries,
  visibleEntries,
}: SelectionOptions) {
  const selectionAnchorKey = ref<string | null>(null);
  let dragInitialSelection = new Set<string>();
  // Selection follows the entire logical order, including unmounted rows.
  // Build the index lazily and reuse it on repeated Shift selections.
  const orderedKeys = computed(() => {
    const keys: string[] = [];
    for (const entry of orderedEntries.value) {
      if (entry.id !== -9999) keys.push(getEntryKey(entry.kind, entry.id));
    }
    return keys;
  });
  const positions = computed(() => {
    const index = new Map<string, number>();
    orderedKeys.value.forEach((key, i) => index.set(key, i));
    return index;
  });
  function selectAll() {
    if (visuallyLocked.value) return;
    drive.value.selectedKeys.value = new Set(orderedKeys.value);
    selectionAnchorKey.value = null;
  }
  function toggleWithKeyboard(entry: DriveEntry) {
    if (visuallyLocked.value || entry.id === -9999) return;
    const key = getEntryKey(entry.kind, entry.id);
    drive.value.toggleSelection(entry.kind, entry.id);
    selectionAnchorKey.value = drive.value.selectedKeys.value.has(key)
      ? key
      : lastSelectionKey(drive.value.selectedKeys.value);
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
    if (visuallyLocked.value || entry.id === -9999) return;
    const key = getEntryKey(entry.kind, entry.id);
    if (event?.shiftKey && selectionAnchorKey.value) {
      const keys = orderedKeys.value;
      const startIdx = positions.value.get(selectionAnchorKey.value);
      const endIdx = positions.value.get(key);
      if (startIdx !== undefined && endIdx !== undefined) {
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
    const scrollLeft = scroller.value?.scrollLeft ?? 0;
    const scrollTop = scroller.value?.scrollTop ?? 0;
    containerEl.value?.querySelectorAll<HTMLElement>('.selectable-item').forEach((item) => {
      const key = item.dataset['itemKey'];
      if (!key || key === 'folder--9999') return;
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
    stop: stopSelectionRectangle,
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
      dragInitialSelection.clear();
    },
  );

  function onContainerMouseDown(event: MouseEvent): void {
    if (!canStartDragRectangle(event)) return;
    const target = event.target as Element | null;
    if (
      target?.closest('.selectable-item, button, .details-pane, .details-resizer, .action-menu')
    ) {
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
    const scrollLeft = scroller.value?.scrollLeft ?? 0;
    const scrollTop = scroller.value?.scrollTop ?? 0;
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

  function onBackgroundClick(event: MouseEvent) {
    const target = event.target as HTMLElement | null;
    if (
      target?.closest('.selectable-item, button, .details-pane, .details-resizer, .action-menu')
    ) {
      return;
    }
    const dragged = selectionBox.value.w > 5 || selectionBox.value.h > 5;
    if (!event.defaultPrevented && !dragged) drive.value.clearSelection();
    resetSelectionRectangle();
  }

  watch([scroller, visibleEntries], () => {
    cachedDragItems = null;
  });

  function resetGesture() {
    cancelPendingDragSelection();
    cachedDragItems = null;
    dragInitialSelection.clear();
    selectionAnchorKey.value = null;
    stopSelectionRectangle();
    resetSelectionRectangle();
  }

  watch(
    [
      drive,
      () => drive.value.currentFolderId.value,
      () => drive.value.viewMode.value,
      visuallyLocked,
    ],
    resetGesture,
  );
  onUnmounted(resetGesture);
  return {
    isSelected,
    isSelectionAnchor,
    selectEntry,
    selectAll,
    toggleWithKeyboard,
    dragSelecting,
    selectionBoxStyle,
    onContainerMouseDown,
    onBackgroundClick,
  };
}
