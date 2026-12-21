import { computed, ref, shallowRef, watch, type Ref } from 'vue';
import type { DriveEntry, DriveState } from '@/entities/drive-entry/model/drive-state';

interface Layout {
  height: number;
  columns: number;
  row: number;
  gap: number;
  header: number;
  sectionGap: number;
}

// Keep the native scrollbar, including rows above and below the mounted slice.
// Each grid section starts a new row even when the preceding row is incomplete.
export function rowWindow(count: number, layout: Layout, top: number) {
  const { height, columns, row, gap } = layout;
  const stride = row + gap;
  const rows = Math.ceil(count / columns);
  const extent = Math.max(0, rows * stride - gap);
  const overscan = Math.max(2, Math.ceil(220 / stride));
  const first = Math.max(0, Math.min(rows, Math.floor(top / stride) - overscan));
  const last = Math.min(rows, Math.max(0, Math.ceil((top + height) / stride) + overscan));
  const start = Math.min(count, first * columns);
  const end = Math.min(count, last * columns);
  const before = Math.min(extent, first * stride);
  const after = Math.max(0, extent - before - Math.max(0, (last - first) * stride - gap));
  return { start, end, before, after, extent };
}

export function useExplorerWindow(entries: Ref<DriveEntry[]>, drive: Readonly<Ref<DriveState>>) {
  const split = computed(() => drive.value.foldersMode.value === 'top');
  const grid = computed(() => drive.value.displayMode.value === 'grid');
  const scroller = shallowRef<HTMLElement | null>(null);
  const scrollTop = ref(0);
  const geometry = shallowRef<Layout>({
    height: 720,
    columns: 6,
    row: 132,
    gap: 6,
    header: 48,
    sectionGap: 10,
  });
  const layout = computed(() =>
    grid.value
      ? geometry.value
      : {
          ...geometry.value,
          columns: 1,
          row: geometry.value.row < 80 ? geometry.value.row : 36,
          gap: 0,
          header: 0,
        },
  );
  const groups = computed(() => {
    if (!split.value || !grid.value) return { folders: [], files: entries.value };
    const folders: DriveEntry[] = [],
      files: DriveEntry[] = [];
    for (const entry of entries.value) (entry.kind === 'folder' ? folders : files).push(entry);
    return { folders, files };
  });
  const ranges = computed(
    (previous?: { folders: ReturnType<typeof rowWindow>; files: ReturnType<typeof rowWindow> }) => {
      const metrics = layout.value;
      const top = scrollTop.value - metrics.header;
      const folders = rowWindow(groups.value.folders.length, metrics, top);
      const files = rowWindow(
        groups.value.files.length,
        metrics,
        top - folders.extent - (folders.extent ? metrics.sectionGap : 0),
      );
      if (
        previous &&
        [folders, files].every((range, i) => {
          const last = i ? previous.files : previous.folders;
          return (
            range.start === last.start &&
            range.end === last.end &&
            range.extent === last.extent &&
            range.before === last.before &&
            range.after === last.after
          );
        })
      )
        return previous;
      return { folders, files };
    },
  );
  const folders = computed(() =>
    groups.value.folders.slice(ranges.value.folders.start, ranges.value.folders.end),
  );
  const files = computed(() =>
    groups.value.files.slice(ranges.value.files.start, ranges.value.files.end),
  );
  const visibleEntries = computed(() =>
    folders.value.length ? [...folders.value, ...files.value] : files.value,
  );
  const orderedEntries = computed(() =>
    groups.value.folders.length
      ? [...groups.value.folders, ...groups.value.files]
      : groups.value.files,
  );
  function gridStyle(group: 'folders' | 'files') {
    const { before, extent } = ranges.value[group];
    return {
      height: extent + 'px',
      paddingTop: before + 'px',
      gridAutoRows: layout.value.row + 'px',
    };
  }
  function onScroll() {
    scrollTop.value = Math.max(0, scroller.value?.scrollTop ?? 0);
  }
  function measure() {
    const el = scroller.value;
    if (!el || !el.clientHeight) return;
    const section = el.querySelector<HTMLElement>('.grid-container');
    const item = el.querySelector<HTMLElement>('.selectable-item');
    if (!item || (grid.value && !section)) return;
    const styles = section && getComputedStyle(section);
    const row = item.getBoundingClientRect().height;
    if (!row) return;
    geometry.value = {
      height: el.clientHeight,
      columns: styles ? styles.gridTemplateColumns.split(' ').length : 1,
      gap: styles ? parseFloat(styles.rowGap) || 0 : 0,
      row,
      header: section
        ? section.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop
        : 0,
      sectionGap: parseFloat(getComputedStyle(el).rowGap) || 0,
    };
    onScroll();
  }
  function resetWindow() {
    if (scroller.value) scroller.value.scrollTop = 0;
    scrollTop.value = 0;
  }
  watch(
    () => [
      drive.value.currentFolderId.value,
      drive.value.searchQuery.value,
      drive.value.sortColumn.value,
      drive.value.sortDirection.value,
      drive.value.foldersMode.value,
      drive.value.displayMode.value,
      drive.value.viewMode.value,
    ],
    () => {
      resetWindow();
    },
  );

  watch(
    scroller,
    (el, _, cleanup) => {
      if (!el) return;
      const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
      observer?.observe(el);
      window.addEventListener('resize', measure);
      measure();
      cleanup(() => {
        window.removeEventListener('resize', measure);
        observer?.disconnect();
      });
    },
    { flush: 'post' },
  );
  watch([() => entries.value.length, split, grid], measure, { flush: 'post' });
  return {
    useFolderSections: split,
    gridMode: grid,
    scroller,
    onScroll,
    groups,
    folders,
    files,
    orderedEntries,
    visibleEntries,
    gridStyle,
    ranges,
  };
}
