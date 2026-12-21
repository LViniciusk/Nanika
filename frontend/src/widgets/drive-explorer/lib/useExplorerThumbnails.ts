import { computed, onUnmounted, watch, type Ref } from 'vue';
import {
  getEntryKey,
  type DriveEntry,
  type DriveState,
} from '@/entities/drive-entry/model/drive-state';
import { fileType } from '@/entities/drive-entry/lib/file-list-sort';
import {
  cancelBackgroundThumbnails,
  getThumbnailCacheStats,
  isThumbnailCacheFull,
  loadThumbnail,
} from '@/entities/drive-entry/lib/thumbnail-loader';
import { vaultSession } from '@/entities/vault/model/vault-session';

type Value<T> = Readonly<Ref<T>>;
interface Options {
  props: {
    locked?: boolean;
    publicMode?: boolean;
    readonlyMode?: boolean;
    preparingUnlock?: boolean;
    computerMode?: boolean;
  };
  drive: Value<DriveState>;
  containerEl: Value<HTMLElement | null>;
  visuallyLocked: Value<boolean>;
  gridMode: Value<boolean>;
  isTrash: Value<boolean>;
  visibleEntries: Value<DriveEntry[]>;
  detailsOpen: Value<boolean>;
  detailEntry: Value<DriveEntry | null | undefined>;
  thumbnailFor: (entry: DriveEntry) => string;
  notify: (entries: DriveEntry[]) => void;
}

export function useExplorerThumbnails({
  props,
  drive,
  containerEl,
  visuallyLocked,
  gridMode,
  isTrash,
  visibleEntries,
  detailsOpen,
  detailEntry,
  thumbnailFor,
  notify,
}: Options) {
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

  // Keep overlapping tiles on scroll and release only this view's obsolete reads.
  let thumbnailQueue: DriveEntry[] = [];
  const loadingThumbnails = new Map<number, AbortController>();
  function releaseOutsideWindow(visible: Set<number>) {
    for (const [id, controller] of loadingThumbnails) {
      if (visible.has(id)) continue;
      loadingThumbnails.delete(id);
      controller.abort();
    }
  }
  function drainThumbnailWindow() {
    while (loadingThumbnails.size < 4 && thumbnailQueue.length) {
      const entry = thumbnailQueue.shift()!;
      if (loadingThumbnails.has(entry.id)) continue;
      const controller = new AbortController();
      loadingThumbnails.set(entry.id, controller);
      void loadThumbnail(entry, 'normal', controller.signal).finally(() => {
        if (loadingThumbnails.get(entry.id) !== controller) return;
        loadingThumbnails.delete(entry.id);
        drainThumbnailWindow();
      });
    }
  }
  const thumbnailWindow = computed(() => {
    if (visuallyLocked.value) return [];
    if (gridMode.value) return visibleEntries.value;
    const detail = detailsOpen.value ? detailEntry.value : null;
    return detail ? [detail] : [];
  });
  watch(
    thumbnailWindow,
    (items) => {
      if (props.publicMode || props.readonlyMode) {
        thumbnailQueue = [];
        releaseOutsideWindow(new Set());
        notify(items);
        return;
      }
      thumbnailQueue = items.filter((entry) => entry.kind === 'file' && isMediaEntry(entry));
      releaseOutsideWindow(new Set(thumbnailQueue.map((entry) => entry.id)));
      drainThumbnailWindow();
    },
    { immediate: true },
  );
  onUnmounted(() => {
    stopBackgroundPrefetch();
    thumbnailQueue = [];
    releaseOutsideWindow(new Set());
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
    let inspected = 0;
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

    for (let position = 0; position < queue.length && isPrefetchActive(); position++) {
      if (inspected >= getThumbnailCacheStats().maxCount) break;
      const nextDepth = queue[position]!.depth;
      if (!canPrefetchDepth(nextDepth)) break;

      const { folder, depth } = queue[position]!;
      for (const subfolder of subfolderIndex.value.get(folder.id) ?? []) {
        if (queue.length >= getThumbnailCacheStats().maxCount) break;
        if (!visited.has(subfolder.id)) {
          visited.add(subfolder.id);
          queue.push({ folder: subfolder, depth: depth + 1 });
        }
      }

      const children = fileIndex.value.byFolder.get(folder.id) ?? [];
      if (children.length === 0) continue;

      let cursor = 0;
      const workerCount = Math.min(BACKGROUND_PREFETCH_CONCURRENCY, children.length);
      const worker = async (): Promise<void> => {
        while (cursor < children.length) {
          if (!isPrefetchActive() || !canPrefetchDepth(depth)) return;
          // Even thousands of non-media or missing thumbnails must not trigger
          // an unlimited scan. Entering the folder starts a fresh window.
          if (++inspected > getThumbnailCacheStats().maxCount) return;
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
              if (!isPrefetchActive()) return;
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

  return { prepareInitialThumbnails };
}
