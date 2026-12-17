import { ref, computed, onUnmounted, type Ref } from 'vue';
export type ExplorerColumn = 'name' | 'type' | 'modified' | 'size';
export const EXPLORER_COLUMN_MIN: Record<ExplorerColumn, number> = {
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
export function useExplorerColumns(
  isTrash: Readonly<Ref<boolean>>,
  containerEl: Ref<HTMLElement | null>,
) {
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
  function columnWidth(key: ExplorerColumn): number {
    return Math.round(
      columnWidths.value[key] ??
        (key === 'name' ? EXPLORER_COLUMN_MIN.name : EXPLORER_COLUMN_DEFAULT[key]),
    );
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
      if (handle?.hasPointerCapture?.(event.pointerId))
        handle.releasePointerCapture(event.pointerId);
    }
    saveDetailsWidth();
  }

  function resetDetailsPaneWidth(event: MouseEvent): void {
    event.preventDefault();
    detailsPaneWidth.value = DETAILS_DEFAULT_WIDTH;
    saveDetailsWidth();
  }

  onUnmounted(() => {
    if (columnDrag || detailsDrag) document.body.classList.remove('col-resizing');
  });
  return {
    columnTemplate,
    detailsPaneWidth,
    columnWidth,
    resizeColumnWithKeyboard,
    startColumnResize,
    moveColumnResize,
    endColumnResize,
    resetColumnWidth,
    startDetailsResize,
    moveDetailsResize,
    endDetailsResize,
    resetDetailsPaneWidth,
  };
}
