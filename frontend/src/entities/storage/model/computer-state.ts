import { computed, isRef, ref, watch, type ComputedRef, type Ref } from 'vue';
import { driveApi } from '@/entities/drive-entry/api/drive-api';
import type { StorageTreeResponse } from '@/entities/drive-entry/api/drive-api';
import {
  entryTimestamp,
  formatEntryDate,
  type DriveEntry,
  type StorageTarget,
} from '@/entities/drive-entry/model/drive-state';
import { vaultSession } from '@/entities/vault/model/vault-session';
import { previewKind } from '@/entities/drive-entry/lib/preview-kind';
import { formatBytes } from '@/shared/utils/format-bytes';

export interface ComputerPathSegment {
  id: number | string | null;
  name: string;
  encryptedName?: string;
}

interface ComputerLocation {
  target: StorageTarget | null;
  folderId: number | null;
  folders: readonly ComputerPathSegment[];
}

interface ComputerHistory {
  push: (targetKey: string | null, folderId: number | null) => void;
  back: () => void;
  forward: () => void;
  canGoBack: ComputedRef<boolean>;
  canGoForward: ComputedRef<boolean>;
}

type ComputerRouteResult = 'not-found' | 'invalid-folder' | void;

const PAGE_SIZE = 50;

export interface ComputerState {
  targets: Ref<StorageTarget[]>;
  selectedTarget: Ref<StorageTarget | null>;
  currentFolderId: Ref<number | null>;
  files: Ref<DriveEntry[]>;
  folderPreviewFiles: Ref<DriveEntry[]>;
  loading: Ref<boolean>;
  error: Ref<string | null>;
  hasMore: Ref<boolean>;
  canGoBack: ComputedRef<boolean>;
  canGoForward: ComputedRef<boolean>;
  canGoUp: ComputedRef<boolean>;
  currentPath: ComputedRef<ComputerPathSegment[]>;
  loadTargets: (options?: { force?: boolean }) => Promise<void>;
  openTarget: (target: StorageTarget) => Promise<void>;
  openFolder: (folder: DriveEntry) => Promise<void>;
  showRoot: () => Promise<void>;
  openHome: (options?: { refreshTargets?: boolean }) => Promise<void>;
  openRoute: (targetKey: string, folderId: number | null) => Promise<ComputerRouteResult>;
  goBack: () => Promise<void>;
  goForward: () => Promise<void>;
  goUp: () => Promise<void>;
  loadMore: () => Promise<void>;
  navigateAddress: (value: string) => Promise<void>;
  navigateBreadcrumb: (id: number | string | null) => Promise<void>;
  refresh: (options?: { silent?: boolean }) => Promise<void>;
}

export function createComputerState(
  options: {
    catalog?: Readonly<Ref<DriveEntry[]>>;
    history?: ComputerHistory;
  } = {},
): ComputerState {
  const targets = ref<StorageTarget[]>([]);
  const selectedTarget = ref<StorageTarget | null>(null);
  const currentFolderId = ref<number | null>(null);
  const files = ref<DriveEntry[]>([]);
  const folderPreviewFiles = ref<DriveEntry[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const hasMore = ref(false);
  const fileOffset = ref(0);
  const folderPath = ref<ComputerPathSegment[]>([]);
  const backHistory = ref<ComputerLocation[]>([]);
  const forwardHistory = ref<ComputerLocation[]>([]);
  const foldersById = computed(
    () =>
      new Map(
        (options.catalog?.value ?? [])
          .filter((entry) => entry.kind === 'folder')
          .map((entry) => [entry.id, entry]),
      ),
  );
  let targetsLoaded = false;
  let targetsRequest: Promise<void> | null = null;
  let targetsRequestId = 0;
  let pageRequestId = 0;
  let locationRequestId = 0;
  const MAX_CONCURRENT_NAME_DECRYPTS = 6;
  const decryptedNamesCache = new Map<string, string>();

  if (isRef(vaultSession.isUnlocked)) {
    watch(
      vaultSession.isUnlocked,
      (unlocked) => {
        if (unlocked) return;
        decryptedNamesCache.clear();
        pageRequestId += 1;
        loading.value = false;
        const redactPath = (segments: readonly ComputerPathSegment[]) =>
          segments.map((segment) => ({
            ...segment,
            name: segment.encryptedName ?? segment.name,
          }));
        folderPath.value = redactPath(folderPath.value);
        backHistory.value = backHistory.value.map((entry) => ({
          ...entry,
          folders: redactPath(entry.folders),
        }));
        forwardHistory.value = forwardHistory.value.map((entry) => ({
          ...entry,
          folders: redactPath(entry.folders),
        }));
        files.value = files.value.map((entry) => ({
          ...entry,
          decryptedName: null,
          ...(entry.encryptedIcon ? { folderIcon: null } : {}),
        }));
        folderPreviewFiles.value = [];
      },
      { flush: 'sync' },
    );
  }

  async function decryptNameCached(encryptedName: string): Promise<string | null> {
    if (!vaultSession.isUnlocked.value) {
      decryptedNamesCache.clear();
      return null;
    }
    const cached = decryptedNamesCache.get(encryptedName);
    if (cached !== undefined) return cached;
    const decrypted = await vaultSession.decryptMetadataName(encryptedName);
    if (!vaultSession.isUnlocked.value) {
      decryptedNamesCache.clear();
      return null;
    }
    decryptedNamesCache.set(encryptedName, decrypted);
    return decrypted;
  }

  async function mapWithConcurrency<T, R>(
    items: readonly T[],
    concurrency: number,
    mapper: (item: T) => Promise<R>,
  ): Promise<R[]> {
    if (items.length === 0) return [];
    const results = new Array<R>(items.length);
    let nextIndex = 0;
    const workerCount = Math.min(concurrency, items.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await mapper(items[index]!);
      }
    });
    await Promise.all(workers);
    return results;
  }

  const canGoBack = options.history?.canGoBack ?? computed(() => backHistory.value.length > 0);
  const canGoForward =
    options.history?.canGoForward ?? computed(() => forwardHistory.value.length > 0);
  const canGoUp = computed(() => selectedTarget.value !== null);
  const currentPath = computed<ComputerPathSegment[]>(() => {
    const base: ComputerPathSegment[] = [
      { id: null, name: 'Nanika' },
      { id: 'computer', name: 'Este Computador' },
    ];
    const target = selectedTarget.value;
    if (!target) return base;
    return [...base, { id: target.key, name: target.label }, ...folderPath.value];
  });

  async function loadTargets(options: { force?: boolean; silent?: boolean } = {}): Promise<void> {
    if (!options.force && targetsLoaded) return;
    if (!options.force && targetsRequest) return targetsRequest;
    const requestId = ++targetsRequestId;
    if (!options.silent) loading.value = true;
    error.value = null;
    const request = (async () => {
      try {
        const response = await driveApi.fetchStorageTargets();
        if (requestId !== targetsRequestId) return;
        const unique = [...new Map(response.map((target) => [target.key, target])).values()];
        targets.value = unique.map((target) => ({
          key: target.key,
          provider: target.provider,
          label: target.label,
          externalStorageId: target.external_storage_id,
          accountEmail: target.account_email,
          accountPicture: target.account_picture,
          usedBytes: target.used_bytes,
          maxBytes: target.max_bytes,
          availableBytes: target.available_bytes,
          nanikaUsedBytes: target.nanika_used_bytes,
          status: target.status,
        }));
        targetsLoaded = true;
      } catch {
        if (requestId === targetsRequestId) {
          error.value = 'Não foi possível carregar os dispositivos e unidades.';
        }
      } finally {
        if (requestId === targetsRequestId) {
          loading.value = false;
          targetsRequest = null;
        }
      }
    })();
    targetsRequest = request;
    return request;
  }

  function location(): ComputerLocation {
    return {
      target: selectedTarget.value,
      folderId: currentFolderId.value,
      folders: folderPath.value,
    };
  }

  function pushHistory(): void {
    if (!options.history) backHistory.value = [...backHistory.value, location()];
  }

  async function restore(entry: ComputerLocation | undefined): Promise<void> {
    if (!entry) return;
    selectedTarget.value = entry.target;
    currentFolderId.value = entry.folderId;
    folderPath.value = [...entry.folders];
    files.value = [];
    folderPreviewFiles.value = [];
    hasMore.value = false;
    if (!entry.target) {
      pageRequestId += 1;
      loading.value = false;
      error.value = null;
      return;
    }
    await refresh();
  }

  async function changeLocation(entry: ComputerLocation): Promise<void> {
    locationRequestId += 1;
    pushHistory();
    forwardHistory.value = [];
    const loading = restore(entry);
    options.history?.push(entry.target?.key ?? null, entry.folderId);
    await loading;
  }

  async function openTarget(target: StorageTarget): Promise<void> {
    if (target.status !== 'ready') return;
    await changeLocation({ target, folderId: null, folders: [] });
  }

  async function openFolder(folder: DriveEntry): Promise<void> {
    if (folder.kind !== 'folder' || !selectedTarget.value) return;
    await changeLocation({
      target: selectedTarget.value,
      folderId: folder.id,
      folders: [...folderPath.value, folderSegment(folder)],
    });
  }

  async function showRoot(): Promise<void> {
    if (selectedTarget.value) await changeLocation({ target: null, folderId: null, folders: [] });
    if (!targetsLoaded) await loadTargets();
  }

  async function openHome(options: { refreshTargets?: boolean } = {}): Promise<void> {
    locationRequestId += 1;
    backHistory.value = [];
    forwardHistory.value = [];
    await restore({ target: null, folderId: null, folders: [] });
    if (options.refreshTargets !== false) await loadTargets({ force: true });
  }

  function folderSegment(folder: DriveEntry): ComputerPathSegment {
    return {
      id: folder.id,
      name: folder.decryptedName ?? folder.encryptedName,
      encryptedName: folder.encryptedName,
    };
  }

  async function openRoute(
    targetKey: string,
    folderId: number | null,
  ): Promise<ComputerRouteResult> {
    const requestId = ++locationRequestId;
    if (selectedTarget.value?.key === targetKey && currentFolderId.value === folderId) return;
    await loadTargets();
    if (requestId !== locationRequestId || !targetsLoaded) return;
    const target = targets.value.find((item) => item.key === targetKey && item.status === 'ready');
    if (!target) return 'not-found';

    const folders: ComputerPathSegment[] = [];
    const visited = new Set<number>();
    for (let id = folderId; id !== null;) {
      const folder = foldersById.value.get(id);
      if (!folder || visited.has(id)) return 'invalid-folder';
      visited.add(id);
      folders.push(folderSegment(folder));
      id = folder.parentId;
    }
    await restore({ target, folderId, folders: folders.reverse() });
  }

  async function goBack(): Promise<void> {
    if (options.history) {
      if (canGoBack.value) options.history.back();
      return;
    }
    const history = backHistory.value;
    if (history.length === 0) return;
    forwardHistory.value = [...forwardHistory.value, location()];
    backHistory.value = history.slice(0, -1);
    await restore(history[history.length - 1]);
  }

  async function goForward(): Promise<void> {
    if (options.history) {
      if (canGoForward.value) options.history.forward();
      return;
    }
    const history = forwardHistory.value;
    if (history.length === 0) return;
    backHistory.value = [...backHistory.value, location()];
    forwardHistory.value = history.slice(0, -1);
    await restore(history[history.length - 1]);
  }

  async function goUp(): Promise<void> {
    if (!selectedTarget.value) return;
    const path = folderPath.value;
    if (path.length === 0) {
      await showRoot();
      return;
    }
    await changeLocation({
      target: selectedTarget.value,
      folderId: path.length > 1 ? Number(path[path.length - 2]!.id) : null,
      folders: path.slice(0, -1),
    });
  }

  async function loadMore(): Promise<void> {
    if (!hasMore.value || loading.value) return;
    await loadPage(fileOffset.value, true);
  }

  async function navigateAddress(value: string): Promise<void> {
    const names = value
      .split(/[>/\\]/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (names[0]?.toLowerCase() === 'nanika') names.shift();
    if (names[0]?.toLowerCase() === 'este computador') names.shift();
    if (names.length === 0) {
      await openHome();
      return;
    }
    const target = targets.value.find(
      (item) => item.label.toLowerCase() === names[0]!.toLowerCase(),
    );
    if (!target || target.status !== 'ready') return;
    await openTarget(target);
    for (const name of names.slice(1)) {
      const folder = files.value.find(
        (item) =>
          item.kind === 'folder' &&
          (item.decryptedName ?? item.encryptedName).toLowerCase() === name.toLowerCase(),
      );
      if (!folder) return;
      await openFolder(folder);
    }
  }

  async function navigateBreadcrumb(id: number | string | null): Promise<void> {
    if (id === null || id === 'computer') {
      await showRoot();
      return;
    }
    const target = selectedTarget.value;
    if (!target) return;
    if (id === target.key) {
      await openTarget(target);
      return;
    }
    const index = folderPath.value.findIndex((segment) => segment.id === id);
    if (typeof id === 'number' && index >= 0 && id !== currentFolderId.value) {
      await changeLocation({ target, folderId: id, folders: folderPath.value.slice(0, index + 1) });
    }
  }

  async function refresh(options: { silent?: boolean } = {}): Promise<void> {
    if (!selectedTarget.value) {
      await loadTargets({ force: true, silent: options.silent });
      return;
    }
    const path = folderPath.value;
    const page = loadPage(0, false, Boolean(options.silent));
    if (
      vaultSession.isUnlocked.value &&
      path.some((segment) => segment.encryptedName && segment.name === segment.encryptedName)
    ) {
      const names = await Promise.all(
        path.map((segment) =>
          segment.encryptedName ? decryptNameCached(segment.encryptedName).catch(() => null) : null,
        ),
      );
      if (vaultSession.isUnlocked.value && folderPath.value === path) {
        folderPath.value = path.map((segment, index) => ({
          ...segment,
          name: names[index] ?? segment.name,
        }));
      }
    }
    await page;
  }

  const FOLDER_PREVIEW_CONCURRENCY = 3;

  async function mapPage(
    page: StorageTreeResponse,
    target: StorageTarget,
  ): Promise<{ entries: DriveEntry[]; folders: DriveEntry[] }> {
    const folders: DriveEntry[] = await mapWithConcurrency(
      page.folders,
      MAX_CONCURRENT_NAME_DECRYPTS,
      async (folder) => {
        const encryptedIcon = foldersById.value.get(folder.id)?.encryptedIcon;
        const decryptedName = await decryptNameCached(folder.encrypted_name);
        const folderIcon = encryptedIcon
          ? await decryptNameCached(encryptedIcon).catch(() => null)
          : null;
        return {
          id: folder.id,
          kind: 'folder' as const,
          encryptedName: folder.encrypted_name,
          decryptedName,
          ...(encryptedIcon ? { encryptedIcon, folderIcon } : {}),
          parentId: folder.parent_id,
          sizeBytes: 0,
          storageProvider: target.provider,
          externalStorageId: target.externalStorageId,
          modifiedAt: formatEntryDate(folder.updated_at),
          modifiedAtMs: entryTimestamp(folder.updated_at),
        };
      },
    );
    const mappedFiles: DriveEntry[] = await mapWithConcurrency(
      page.files,
      MAX_CONCURRENT_NAME_DECRYPTS,
      async (file) => ({
        id: file.id,
        kind: 'file' as const,
        encryptedName: file.encrypted_name,
        decryptedName: await decryptNameCached(file.encrypted_name),
        parentId: file.folder_id,
        sizeBytes: file.size_bytes,
        sizeFormatted: formatBytes(file.size_bytes),
        mimeType: file.mime_type,
        storageProvider: file.storage_provider ?? target.provider,
        externalStorageId: file.external_storage_id ?? target.externalStorageId,
        encryptedFdk: file.encrypted_fdk,
        hasActivePublicShare: file.has_active_public_share,
        isHidden: file.is_hidden,
        owner: 'eu',
        modifiedAt: formatEntryDate(file.updated_at),
        modifiedAtMs: entryTimestamp(file.updated_at),
      }),
    );
    return { entries: [...folders, ...mappedFiles], folders };
  }

  function isMediaMime(mimeType?: string): boolean {
    const mime = mimeType?.toLowerCase() ?? '';
    return (mime.startsWith('image/') && !mime.includes('svg')) || mime.startsWith('video/');
  }

  async function loadFolderPreviews(
    folders: DriveEntry[],
    target: StorageTarget,
    requestId: number,
  ): Promise<void> {
    for (let start = 0; start < folders.length; start += FOLDER_PREVIEW_CONCURRENCY) {
      if (requestId !== pageRequestId || selectedTarget.value?.key !== target.key) return;
      const batch = folders.slice(start, start + FOLDER_PREVIEW_CONCURRENCY);
      const batchPreviews = await Promise.all(
        batch.map(async (folder): Promise<DriveEntry[]> => {
          try {
            const childPage = await driveApi.fetchStorageTree(
              target.provider,
              target.externalStorageId,
              folder.id,
              20,
              0,
            );
            const visibleChildren = childPage.files.filter((file) => !file.is_hidden);
            const mediaByMime = visibleChildren.filter((file) => isMediaMime(file.mime_type));
            const candidates =
              mediaByMime.length > 0
                ? mediaByMime
                : visibleChildren.filter((file) => {
                    const mime = file.mime_type?.toLowerCase() ?? '';
                    return !mime || mime === 'application/octet-stream';
                  });
            const mapped = await mapWithConcurrency(
              candidates,
              MAX_CONCURRENT_NAME_DECRYPTS,
              async (file): Promise<DriveEntry> => ({
                id: file.id,
                kind: 'file' as const,
                encryptedName: file.encrypted_name,
                decryptedName:
                  mediaByMime.length > 0 ? null : await decryptNameCached(file.encrypted_name),
                parentId: file.folder_id,
                sizeBytes: file.size_bytes,
                isHidden: file.is_hidden,
                mimeType: file.mime_type,
                storageProvider: file.storage_provider ?? target.provider,
                externalStorageId: file.external_storage_id ?? target.externalStorageId,
                encryptedFdk: file.encrypted_fdk,
              }),
            );
            return mapped.filter((file) => {
              const kind = previewKind(file);
              return kind === 'image' || kind === 'video';
            });
          } catch {
            return [];
          }
        }),
      );
      if (requestId !== pageRequestId || selectedTarget.value?.key !== target.key) return;
      const flattened = batchPreviews.flat();
      if (flattened.length > 0) {
        folderPreviewFiles.value = [...folderPreviewFiles.value, ...flattened];
      }
    }
  }

  async function loadPage(offset: number, append = false, silent = false): Promise<void> {
    const target = selectedTarget.value;
    if (!target) return;
    const requestId = ++pageRequestId;
    if (!silent) loading.value = true;
    error.value = null;
    try {
      const page = await driveApi.fetchStorageTree(
        target.provider,
        target.externalStorageId,
        currentFolderId.value,
        PAGE_SIZE,
        offset,
      );
      const mapped = await mapPage(page, target);
      if (requestId !== pageRequestId || selectedTarget.value?.key !== target.key) return;
      if (append) {
        const existingKeys = new Set(files.value.map((entry) => `${entry.kind}-${entry.id}`));
        const nextEntries = mapped.entries.filter((entry) => {
          const key = `${entry.kind}-${entry.id}`;
          if (entry.kind === 'folder' && existingKeys.has(key)) return false;
          return !existingKeys.has(key);
        });
        files.value = [...files.value, ...nextEntries];
        const newFolders = nextEntries.filter((entry) => entry.kind === 'folder');
        if (newFolders.length > 0) {
          void loadFolderPreviews(newFolders, target, requestId);
        }
      } else {
        files.value = mapped.entries;
        folderPreviewFiles.value = [];
        if (mapped.folders.length > 0) {
          void loadFolderPreviews(mapped.folders, target, requestId);
        }
      }
      fileOffset.value = offset + page.files.length;
      hasMore.value = page.has_more;
    } catch {
      if (requestId !== pageRequestId) return;
      error.value = 'Não foi possível abrir esta unidade.';
    } finally {
      if (requestId === pageRequestId) loading.value = false;
    }
  }

  return {
    targets,
    selectedTarget,
    currentFolderId,
    files,
    folderPreviewFiles,
    loading,
    error,
    hasMore,
    canGoBack,
    canGoForward,
    canGoUp,
    currentPath,
    loadTargets,
    openTarget,
    openFolder,
    showRoot,
    openHome,
    openRoute,
    goBack,
    goForward,
    goUp,
    loadMore,
    navigateAddress,
    navigateBreadcrumb,
    refresh,
  };
}
