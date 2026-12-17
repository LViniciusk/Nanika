import { type DriveEntry, getEntryKey, formatEntryDate, entryTimestamp } from './drive-entry';
export { type DriveEntry, getEntryKey, formatEntryDate, entryTimestamp } from './drive-entry';
import { readTrashPages } from './trash-loader';
import { readCatalogPages } from './catalog-loader';
import { readCatalog, saveCatalog, type Catalog } from './catalog-sync';
import { normalizeSearchText } from '@/shared/utils/search-text';
import { loadGoogleClientId } from '@/shared/config/app-config';
import { trackOperation } from '@/shared/lib/observability/browser-telemetry';
import { ref, shallowRef, triggerRef, computed, watch, type Ref, type ComputedRef } from 'vue';
import {
  driveApi as defaultDriveApi,
  type DriveApi,
  type CatalogBatch,
} from '@/entities/drive-entry/api/drive-api';
import {
  vaultSession as defaultVaultSession,
  type VaultSession,
} from '@/entities/vault/model/vault-session';
import {
  authSession as defaultAuthSession,
  type AuthSession,
} from '@/entities/session/api/auth-session';
import { type AuthState } from '@/entities/session/model/auth-state';
import { encryptName, hashName } from '@/shared/crypto/kasumi-crypto';
import { driveNameKey, normalizeDriveName } from '@/entities/drive-entry/lib/drive-names';
import { decodeDriveFileKey, parseDriveFileSecret } from '@/shared/crypto/drive-file-secret';
import {
  buildGoogleAuthorizationUrl,
  type LinkedGoogleAccount,
} from '@/entities/storage/model/google-drive';
import { clearThumbnails } from '@/entities/drive-entry/lib/thumbnail-loader';
import { clearFdkCache } from '@/entities/drive-entry/lib/fdk-cache';
import {
  sortEntries,
  type FileSortColumn,
  type SortDirection,
  type FoldersMode,
} from '@/entities/drive-entry/lib/file-list-sort';

export interface BreadcrumbItem {
  id: number | null;
  name: string;
}

export interface QuotaState {
  usedBytes: number;
  maxBytes: number;
  usedFiles: number;
  maxFiles: number;
  gdriveUsedBytes: number;
  gdriveMaxBytes: number;
}

export type StorageTargetStatus = 'ready' | 'unavailable' | 'unlinking';

export interface StorageTarget {
  key: string;
  provider: 'local' | 'google_drive';
  label: string;
  externalStorageId: number | null;
  accountEmail?: string;
  accountPicture?: string;
  usedBytes: number | null;
  maxBytes: number | null;
  availableBytes: number | null;
  nanikaUsedBytes: number;
  status: StorageTargetStatus;
}

export interface DriveStateDependencies {
  driveApi?: DriveApi;
  vaultSession?: VaultSession;
  authSession?: AuthSession;
  authState?: AuthState;
}

export interface DriveState {
  readonly entries: Ref<DriveEntry[]>;
  readonly currentEntries: ComputedRef<DriveEntry[]>;
  readonly currentFolderId: Ref<number | null>;
  readonly currentPath: ComputedRef<BreadcrumbItem[]>;
  readonly canGoBack: ComputedRef<boolean>;
  readonly canGoForward: ComputedRef<boolean>;
  readonly canGoUp: ComputedRef<boolean>;
  readonly isLoading: Ref<boolean>;
  readonly error: Ref<string | null>;
  readonly selectedKeys: Ref<Set<string>>;
  readonly displayMode: Ref<'list' | 'grid'>;
  readonly sortColumn: Ref<FileSortColumn>;
  readonly sortDirection: Ref<SortDirection>;
  readonly foldersMode: Ref<FoldersMode>;
  readonly searchQuery: Ref<string>;
  readonly viewMode: Ref<'drive' | 'trash'>;
  readonly detailsPaneOpen: Ref<boolean>;
  readonly quota: Ref<QuotaState>;
  readonly storageTargets: Ref<StorageTarget[]>;
  readonly pinnedFolderIds: Ref<number[]>;
  readonly pinnedFoldersLoading: Ref<boolean>;
  readonly pinnedFoldersError: Ref<string | null>;
  readonly trashEntries: Ref<DriveEntry[]>;
  readonly trashRetentionDays: Ref<number>;
  readonly visibleTrashEntries: ComputedRef<DriveEntry[]>;
  readonly selectedEntries: ComputedRef<DriveEntry[]>;
  readonly storageProvider: Ref<'local' | 'google_drive'>;
  readonly linkedAccounts: Ref<LinkedGoogleAccount[]>;

  setStorageProvider: (provider: 'local' | 'google_drive') => void;
  loadLinkedAccounts: () => Promise<void>;
  linkGoogleDrive: (account?: LinkedGoogleAccount) => Promise<void>;
  unlinkGoogleAccount: (accountId: number, force?: boolean) => Promise<void>;
  loadTree: (initial?: {
    folderId?: number | null;
    ready?: () => Promise<void>;
    silent?: boolean;
  }) => Promise<void>;
  loadQuota: () => Promise<void>;
  loadStorageTargets: () => Promise<void>;
  loadPinnedFolders: () => Promise<void>;
  togglePinnedFolder: (folderId: number) => Promise<void>;
  loadTrash: (options?: { silent?: boolean }) => Promise<void>;
  loadTrashRetention: () => Promise<void>;
  setTrashRetention: (days: number) => Promise<void>;
  setViewMode: (mode: 'drive' | 'trash') => Promise<void>;
  createFolder: (
    name: string,
    parentId?: number | null,
    folderIcon?: string | null,
  ) => Promise<number>;
  updateFolderProperties?: (
    entry: DriveEntry,
    newName: string,
    folderIcon?: string | null,
  ) => Promise<void>;
  renameEntry: (entry: DriveEntry, newName: string) => Promise<void>;
  renameEntries: (items: readonly { entry: DriveEntry; name: string }[]) => Promise<void>;
  moveEntries: (entries: readonly DriveEntry[], targetFolderId: number | null) => Promise<void>;
  trashEntry: (entry: DriveEntry) => Promise<void>;
  trashSelectedEntries: (entries: readonly DriveEntry[]) => Promise<void>;
  restoreEntry: (entry: DriveEntry, newName?: string) => Promise<void>;
  restoreEntries: (entries: readonly DriveEntry[]) => Promise<void>;
  permanentDeleteEntry: (entry: DriveEntry) => Promise<void>;
  permanentDeleteEntries: (entries: readonly DriveEntry[]) => Promise<void>;
  emptyTrash: () => Promise<void>;
  navigateTo: (folderId: number | null) => void | Promise<void>;
  navigateUp: () => void | Promise<void>;
  goBack: () => void | Promise<void>;
  goForward: () => void | Promise<void>;
  setDisplayMode: (mode: 'list' | 'grid') => void;
  setSort: (column: FileSortColumn, direction?: SortDirection) => void;
  setSearchQuery: (query: string) => void;
  toggleDetailsPane: () => void;
  toggleSelection: (kind: 'file' | 'folder', id: number) => void;
  clearSelection: () => void;
  resetToRoot: () => void;
  clearDecryptedPresentationData: () => void;
}

const VIEW_PREFERENCES_KEY = 'nanika:drive-view';

function readViewPreferences(): {
  displayMode: 'list' | 'grid';
  sortColumn: FileSortColumn;
  sortDirection: SortDirection;
} {
  let saved: { displayMode?: unknown; sortColumn?: unknown; sortDirection?: unknown } | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(VIEW_PREFERENCES_KEY) ?? 'null');
  } catch {
    // Recupera os padrões se o armazenamento estiver indisponível.
  }
  const column = saved?.sortColumn;
  return {
    displayMode: saved?.displayMode === 'list' ? 'list' : 'grid',
    sortColumn: column === 'size' || column === 'type' || column === 'modified' ? column : 'name',
    sortDirection: saved?.sortDirection === 'desc' ? 'desc' : 'asc',
  };
}

interface PrivateDriveState extends DriveState {
  publishUploadedFiles: (items: DriveEntry[]) => void;
  assertNameAvailable: (name: string, parentId: number | null) => Promise<void>;
}

export function createDriveState(deps: DriveStateDependencies = {}): PrivateDriveState {
  const driveApi = deps.driveApi ?? defaultDriveApi;
  const vaultSession = deps.vaultSession ?? defaultVaultSession;
  const authSession = deps.authSession ?? defaultAuthSession;

  const entries = shallowRef<DriveEntry[]>([]);
  const currentFolderId = ref<number | null>(null);
  const backHistory = ref<Array<number | null>>([]);
  const forwardHistory = ref<Array<number | null>>([]);

  const isLoading = ref(false);
  const error = ref<string | null>(null);
  const selectedKeys = shallowRef<Set<string>>(new Set());
  const storageProvider = ref<'local' | 'google_drive'>(
    (localStorage.getItem('preferred_storage_provider') as 'local' | 'google_drive') || 'local',
  );
  const linkedAccounts = shallowRef<LinkedGoogleAccount[]>([]);

  const preferences = readViewPreferences();
  const displayMode = ref(preferences.displayMode);
  const sortColumn = ref(preferences.sortColumn);
  const sortDirection = ref(preferences.sortDirection);

  watch(
    [displayMode, sortColumn, sortDirection],
    () => {
      try {
        localStorage.setItem(
          VIEW_PREFERENCES_KEY,
          JSON.stringify({
            displayMode: displayMode.value,
            sortColumn: sortColumn.value,
            sortDirection: sortDirection.value,
          }),
        );
      } catch {
        // Mantém as preferências na aba atual.
      }
    },
    { flush: 'sync' },
  );
  const foldersMode = ref<FoldersMode>('mixed');
  const searchQuery = ref('');
  const viewMode = ref<'drive' | 'trash'>('drive');
  const detailsPaneOpen = ref(false);
  const quota = ref<QuotaState>({
    usedBytes: 0,
    maxBytes: 0,
    usedFiles: 0,
    maxFiles: 0,
    gdriveUsedBytes: 0,
    gdriveMaxBytes: 0,
  });
  const storageTargets = shallowRef<StorageTarget[]>([]);
  const pinnedFolderIds = ref<number[]>([]);
  const pinnedFoldersLoading = ref(false);
  const pinnedFoldersError = ref<string | null>(null);
  const trashEntries = shallowRef<DriveEntry[]>([]);
  const trashRetentionDays = ref(30);

  let decryptedPresentationGeneration = 0;
  let catalog: Catalog | null = null;
  let catalogView: DriveEntry[] | null = null;
  let treeLoadGeneration = 0;
  let uploadsDuringTreeLoad: Set<number> | null = null;
  let navigationGeneration = 0;
  let activeFetchAbortController: AbortController | null = null;
  let activeTrashAbortController: AbortController | null = null;
  const activeCreateFolderControllers = new Set<AbortController>();
  const activeMutationControllers = new Set<AbortController>();
  const decryptedNamesCache = new Map<string, string>();
  let searchNames = new WeakMap<DriveEntry, { name: string; normalized: string; key?: string }>();

  // Global concurrency pool for metadata decryption (shared per DriveState instance)
  const MAX_CONCURRENT_DECRYPTS = 6;
  let activeDecryptCount = 0;
  interface DecryptWaiter {
    generation: number;
    navGen: number;
    resolve: (acquired: boolean) => void;
  }
  const decryptWaitQueue: DecryptWaiter[] = [];

  function cancelAllDecryptWaiters(): void {
    while (decryptWaitQueue.length > 0) {
      const waiter = decryptWaitQueue.shift()!;
      waiter.resolve(false);
    }
  }

  function cancelStaleDecryptWaiters(): void {
    for (let i = decryptWaitQueue.length - 1; i >= 0; i--) {
      const w = decryptWaitQueue[i]!;
      if (w.generation !== decryptedPresentationGeneration || w.navGen !== navigationGeneration) {
        decryptWaitQueue.splice(i, 1);
        w.resolve(false);
      }
    }
  }

  function acquireDecryptSlot(generation: number, navGen: number): Promise<boolean> {
    if (
      generation !== decryptedPresentationGeneration ||
      navGen !== navigationGeneration ||
      !vaultSession.isUnlocked.value
    ) {
      return Promise.resolve(false);
    }
    if (activeDecryptCount < MAX_CONCURRENT_DECRYPTS) {
      activeDecryptCount++;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      decryptWaitQueue.push({ generation, navGen, resolve });
    });
  }

  function releaseDecryptSlot(): void {
    if (activeDecryptCount > 0) {
      activeDecryptCount--;
    }
    while (decryptWaitQueue.length > 0 && activeDecryptCount < MAX_CONCURRENT_DECRYPTS) {
      const next = decryptWaitQueue.shift()!;
      if (
        next.generation === decryptedPresentationGeneration &&
        next.navGen === navigationGeneration &&
        vaultSession.isUnlocked.value
      ) {
        activeDecryptCount++;
        next.resolve(true);
        break;
      } else {
        next.resolve(false);
      }
    }
  }

  function isSessionAndGenerationValid(
    generation: number,
    snapshot: { userId: string | number; jti: string } | null,
    controller?: AbortController,
  ): boolean {
    if (controller?.signal.aborted) return false;
    if (generation !== decryptedPresentationGeneration) return false;
    const now = authSession.getSessionIdentity();
    if (!now || !snapshot) return false;
    return now.userId === snapshot.userId && now.jti === snapshot.jti;
  }

  function isTreeLoadValid(
    loadGeneration: number,
    presentationGeneration: number,
    snapshot: { userId: string | number; jti: string } | null,
    controller: AbortController,
  ): boolean {
    if (loadGeneration !== treeLoadGeneration) return false;
    return isSessionAndGenerationValid(presentationGeneration, snapshot, controller);
  }

  function clearDecryptedPresentationData(): void {
    catalog = null;
    catalogView = null;
    decryptedPresentationGeneration++;
    treeLoadGeneration++;
    navigationGeneration++;
    // Resolve and cancel any waiting decrypt queues without granting slots
    cancelAllDecryptWaiters();
    if (activeFetchAbortController) {
      activeFetchAbortController.abort();
      activeFetchAbortController = null;
    }
    if (activeTrashAbortController) {
      activeTrashAbortController.abort();
      activeTrashAbortController = null;
    }
    for (const ctrl of activeCreateFolderControllers) {
      ctrl.abort();
    }
    activeCreateFolderControllers.clear();
    for (const ctrl of activeMutationControllers) {
      ctrl.abort();
    }
    activeMutationControllers.clear();
    decryptedNamesCache.clear();
    searchNames = new WeakMap();
    clearThumbnails();
    clearFdkCache();

    entries.value = entries.value.map((e) => ({
      ...e,
      decryptedName: null,
      ...(e.folderIcon !== undefined ? { folderIcon: null } : {}),
    }));
    trashEntries.value = trashEntries.value.map((e) => ({
      ...e,
      decryptedName: null,
      ...(e.folderIcon !== undefined ? { folderIcon: null } : {}),
    }));
    selectedKeys.value = new Set();
    isLoading.value = false;
  }

  // Synchronous presentation invalidation hooks
  watch(
    vaultSession.isUnlocked,
    (unlocked) => {
      if (!unlocked) {
        clearDecryptedPresentationData();
      }
    },
    { flush: 'sync' },
  );

  authSession.onSessionInvalidated(() => {
    clearDecryptedPresentationData();
  });

  const canGoBack = computed(() => backHistory.value.length > 0);
  const canGoForward = computed(() => forwardHistory.value.length > 0);
  const canGoUp = computed(() => currentFolderId.value !== null);

  const folderById = computed<Map<number, DriveEntry>>(() => {
    const map = new Map<number, DriveEntry>();
    for (const entry of entries.value) {
      if (entry.kind === 'folder') {
        map.set(entry.id, entry);
      }
    }
    return map;
  });

  const childrenByParentId = computed<Map<number | null, DriveEntry[]>>(() => {
    const map = new Map<number | null, DriveEntry[]>();
    for (const entry of entries.value) {
      if (entry.isHidden) continue;
      let bucket = map.get(entry.parentId);
      if (!bucket) {
        bucket = [];
        map.set(entry.parentId, bucket);
      }
      bucket.push(entry);
    }
    return map;
  });

  const currentPath = computed<BreadcrumbItem[]>(() => {
    const trash = viewMode.value === 'trash';
    const rootItem: BreadcrumbItem = { id: null, name: trash ? 'Lixeira' : 'Meu Drive' };
    const folderId = currentFolderId.value;
    if (folderId === null) {
      return [rootItem];
    }

    const foldersMap = trash
      ? new Map(
          trashEntries.value
            .filter((entry) => entry.kind === 'folder')
            .map((entry) => [entry.id, entry]),
        )
      : folderById.value;
    const ancestors: BreadcrumbItem[] = [];
    const visited = new Set<number>();
    let curr: number | null = folderId;

    while (curr !== null && !visited.has(curr)) {
      visited.add(curr);
      const folder = foldersMap.get(curr);
      if (!folder) break;

      const fallbackName = vaultSession.isUnlocked.value
        ? '[Erro] Nome ilegivel'
        : 'Pasta protegida';
      ancestors.push({
        id: folder.id,
        name: folder.decryptedName || fallbackName,
      });

      curr = trash && folder.isTrashRoot ? null : folder.parentId;
    }

    return [rootItem, ...ancestors.reverse()];
  });

  // Keep normalized names only in the unlocked session and invalidate on rename.
  const normalizedSearchQuery = computed(() => normalizeSearchText(searchQuery.value.trim()));

  function matchesSearch(entry: DriveEntry, query: string): boolean {
    if (!query) return true;
    const name = entry.decryptedName;
    if (!name) return false;
    let saved = searchNames.get(entry);
    if (saved?.name !== name) {
      saved = { name, normalized: normalizeSearchText(name) };
      searchNames.set(entry, saved);
    }
    return saved.normalized.includes(query);
  }

  const currentEntries = computed<DriveEntry[]>(() => {
    const folderId = currentFolderId.value;
    const query = normalizedSearchQuery.value;
    if (query) {
      const allMatching = entries.value.filter((e) => !e.isHidden && matchesSearch(e, query));
      return sortEntries(allMatching, sortColumn.value, sortDirection.value, foldersMode.value);
    }
    const directChildren = childrenByParentId.value.get(folderId) ?? [];
    const sorted = sortEntries(
      directChildren,
      sortColumn.value,
      sortDirection.value,
      foldersMode.value,
    );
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

  // WebAssembly decryption can resolve entirely in microtasks. Share a yield
  // between the workers so scrolling and navigation still get browser turns.
  function decryptBudget(count: number) {
    let start = performance.now();
    let pause: Promise<void> | undefined;
    return () => {
      if (count < 500) return;
      if (!pause && performance.now() - start >= 8) {
        pause = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
          pause = undefined;
          start = performance.now();
        });
      }
      return pause;
    };
  }

  async function prepareMetadata(items: DriveEntry[], valid: () => boolean, publish = true) {
    if (items.length < 256 || !vaultSession.decryptMetadataBatch || typeof Worker === 'undefined')
      return;
    for (let start = 0; start < items.length && valid(); start += 512) {
      const slice = items
        .slice(start, start + 512)
        .filter(
          (item) => item.decryptedName === null && !decryptedNamesCache.has(item.encryptedName),
        );
      if (!slice.length) continue;
      const result = await vaultSession.decryptMetadataBatch(
        slice.map((item) => item.encryptedName),
      );
      if (!result || !valid()) return;
      slice.forEach((item, i) => {
        const value = result[i];
        if (!value) return;
        decryptedNamesCache.set(item.encryptedName, value.name);
        searchNames.set(item, value);
        if (publish) item.decryptedName = value.name;
      });
    }
  }

  async function decryptVisibleOnDemand(): Promise<void> {
    if (!vaultSession.isUnlocked.value) return;

    const generation = decryptedPresentationGeneration;
    const navGen = ++navigationGeneration;
    cancelStaleDecryptWaiters();
    const currId = currentFolderId.value;

    // Target items to decrypt: ONLY non-hidden items in current folder + ancestor folders
    const targets: DriveEntry[] = [...(childrenByParentId.value.get(currId) ?? [])];
    if (currId !== null) {
      const foldersMap = folderById.value;
      let curr: number | null = currId;
      const visited = new Set<number>();
      while (curr !== null && !visited.has(curr)) {
        visited.add(curr);
        const f = foldersMap.get(curr);
        if (!f) break;
        if (!f.isHidden) targets.push(f);
        curr = f.parentId;
      }
    }

    let mutatedFromCache = false;
    const queue: DriveEntry[] = [];
    for (const item of targets) {
      let needsDecrypt = item.decryptedName === null;
      if (item.decryptedName === null) {
        const cached = decryptedNamesCache.get(item.encryptedName);
        if (cached !== undefined) {
          item.decryptedName = cached;
          mutatedFromCache = true;
          needsDecrypt = false;
        }
      }
      let needsIconDecrypt = Boolean(item.encryptedIcon && !item.folderIcon);
      if (needsIconDecrypt && item.encryptedIcon) {
        const cachedIcon = decryptedNamesCache.get(item.encryptedIcon);
        if (cachedIcon !== undefined) {
          item.folderIcon = cachedIcon;
          mutatedFromCache = true;
          needsIconDecrypt = false;
        }
      }
      if (needsDecrypt || needsIconDecrypt) {
        queue.push(item);
      }
    }
    if (mutatedFromCache) {
      triggerRef(entries);
    }

    if (queue.length === 0) return;

    if (queue.length >= 256 && typeof Worker !== 'undefined') {
      const valid = () =>
        generation === decryptedPresentationGeneration &&
        navGen === navigationGeneration &&
        vaultSession.isUnlocked.value;
      await prepareMetadata(queue, valid);
      if (!valid()) return;
      triggerRef(entries);
    }

    let dirtyEntries = false;
    let rafHandle: number | null = null;
    function scheduleEntriesFlush(): void {
      dirtyEntries = true;
      // Re-sorting thousands of names after each partial batch makes the view
      // jump and launches thumbnails for intermediate sort orders.
      if (queue.length >= 500) return;
      if (rafHandle !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        rafHandle = requestAnimationFrame(() => {
          rafHandle = null;
          if (dirtyEntries) {
            dirtyEntries = false;
            triggerRef(entries);
          }
        });
      }
    }

    const checkpoint = decryptBudget(queue.length);
    let cursor = 0;
    async function worker() {
      while (cursor < queue.length) {
        const pause = checkpoint();
        if (pause) await pause;
        if (
          generation !== decryptedPresentationGeneration ||
          navGen !== navigationGeneration ||
          !vaultSession.isUnlocked.value
        ) {
          return;
        }
        const item = queue[cursor++];
        if (!item) continue;
        const needsName = item.decryptedName === null;
        const needsIcon = Boolean(item.encryptedIcon && !item.folderIcon);
        if (!needsName && !needsIcon) continue;

        const acquired = await acquireDecryptSlot(generation, navGen);
        if (!acquired) return;
        try {
          if (
            generation !== decryptedPresentationGeneration ||
            navGen !== navigationGeneration ||
            !vaultSession.isUnlocked.value
          ) {
            return;
          }

          if (needsName) {
            const decrypted = await vaultSession.decryptMetadataName(item.encryptedName);
            if (
              generation === decryptedPresentationGeneration &&
              navGen === navigationGeneration &&
              vaultSession.isUnlocked.value
            ) {
              decryptedNamesCache.set(item.encryptedName, decrypted);
              item.decryptedName = decrypted;
              scheduleEntriesFlush();
            }
          }
          if (needsIcon && item.encryptedIcon) {
            try {
              const decryptedIcon = await vaultSession.decryptMetadataName(item.encryptedIcon);
              if (
                generation === decryptedPresentationGeneration &&
                navGen === navigationGeneration &&
                vaultSession.isUnlocked.value
              ) {
                decryptedNamesCache.set(item.encryptedIcon, decryptedIcon);
                item.folderIcon = decryptedIcon;
                scheduleEntriesFlush();
              }
            } catch {
              // Preserve fallback default folder icon if encrypted icon cannot be decoded.
            }
          }
        } catch {
          if (
            generation === decryptedPresentationGeneration &&
            navGen === navigationGeneration &&
            vaultSession.isUnlocked.value
          ) {
            const errLabel = '[Erro] Nome ilegivel';
            decryptedNamesCache.set(item.encryptedName, errLabel);
            item.decryptedName = errLabel;
            scheduleEntriesFlush();
          }
        } finally {
          releaseDecryptSlot();
        }
      }
    }

    try {
      const workers = Array.from({ length: Math.min(MAX_CONCURRENT_DECRYPTS, queue.length) }, () =>
        worker(),
      );
      await Promise.all(workers);
    } finally {
      if (rafHandle !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafHandle);
        rafHandle = null;
      }
      if (dirtyEntries) {
        dirtyEntries = false;
        triggerRef(entries);
      }
    }
  }

  function navigateTo(folderId: number | null): Promise<void> {
    if (folderId !== null) {
      const exists =
        viewMode.value === 'trash'
          ? trashEntries.value.some((e) => e.kind === 'folder' && e.id === folderId)
          : folderById.value.has(folderId);
      if (!exists) return Promise.resolve();
    }

    if (searchQuery.value) setSearchQuery('');
    if (folderId === currentFolderId.value) return Promise.resolve();

    backHistory.value.push(currentFolderId.value);
    forwardHistory.value = [];
    currentFolderId.value = folderId;
    selectedKeys.value = new Set();
    if (viewMode.value === 'trash') return Promise.resolve();
    return trackOperation('drive_folder', 'private', decryptVisibleOnDemand);
  }

  function navigateUp(): Promise<void> {
    const currId = currentFolderId.value;
    if (currId === null) return Promise.resolve();

    const currentFolder =
      viewMode.value === 'trash'
        ? trashEntries.value.find((e) => e.kind === 'folder' && e.id === currId)
        : folderById.value.get(currId);
    const targetParentId =
      viewMode.value === 'trash' &&
      (currentFolder?.isTrashRoot ||
        !trashEntries.value.some(
          (item) => item.kind === 'folder' && item.id === currentFolder?.parentId,
        ))
        ? null
        : (currentFolder?.parentId ?? null);
    if (targetParentId === currId) return Promise.resolve();

    backHistory.value.push(currId);
    forwardHistory.value = [];
    currentFolderId.value = targetParentId;
    selectedKeys.value = new Set();
    if (viewMode.value === 'trash') return Promise.resolve();
    return decryptVisibleOnDemand();
  }

  function goBack(): Promise<void> {
    if (backHistory.value.length === 0) return Promise.resolve();
    const target = backHistory.value.pop()!;
    forwardHistory.value.push(currentFolderId.value);
    currentFolderId.value = target;
    selectedKeys.value = new Set();
    if (viewMode.value === 'trash') return Promise.resolve();
    return decryptVisibleOnDemand();
  }

  function goForward(): Promise<void> {
    if (forwardHistory.value.length === 0) return Promise.resolve();
    const target = forwardHistory.value.pop()!;
    backHistory.value.push(currentFolderId.value);
    currentFolderId.value = target;
    selectedKeys.value = new Set();
    if (viewMode.value === 'trash') return Promise.resolve();
    return decryptVisibleOnDemand();
  }

  let searchDecryptInFlight = false;

  async function decryptAllForSearch(): Promise<void> {
    if (searchDecryptInFlight || !vaultSession.isUnlocked.value) return;
    const generation = decryptedPresentationGeneration;
    const queue: DriveEntry[] = [];
    let mutatedFromCache = false;
    for (const item of entries.value) {
      if (item.isHidden || item.decryptedName !== null) continue;
      const cached = decryptedNamesCache.get(item.encryptedName);
      if (cached !== undefined) {
        item.decryptedName = cached;
        mutatedFromCache = true;
      } else {
        queue.push(item);
      }
    }
    if (mutatedFromCache) {
      triggerRef(entries);
    }
    if (queue.length === 0) return;

    searchDecryptInFlight = true;
    const checkpoint = decryptBudget(queue.length);
    let cursor = 0;
    try {
      if (queue.length >= 256 && typeof Worker !== 'undefined') {
        await prepareMetadata(
          queue,
          () =>
            generation === decryptedPresentationGeneration &&
            vaultSession.isUnlocked.value &&
            !!normalizedSearchQuery.value,
        );
      }
      const worker = async () => {
        while (cursor < queue.length) {
          const pause = checkpoint();
          if (pause) await pause;
          if (
            generation !== decryptedPresentationGeneration ||
            !vaultSession.isUnlocked.value ||
            normalizedSearchQuery.value.length === 0
          ) {
            return;
          }
          const item = queue[cursor++];
          if (!item || item.decryptedName !== null) continue;
          try {
            const decrypted = await vaultSession.decryptMetadataName(item.encryptedName);
            if (generation === decryptedPresentationGeneration && vaultSession.isUnlocked.value) {
              decryptedNamesCache.set(item.encryptedName, decrypted);
              item.decryptedName = decrypted;
            }
          } catch {
            if (generation === decryptedPresentationGeneration && vaultSession.isUnlocked.value) {
              const errLabel = '[Erro] Nome ilegivel';
              decryptedNamesCache.set(item.encryptedName, errLabel);
              item.decryptedName = errLabel;
            }
          }
        }
      };
      const workers = Array.from({ length: Math.min(MAX_CONCURRENT_DECRYPTS, queue.length) }, () =>
        worker(),
      );
      await Promise.all(workers);
      if (generation === decryptedPresentationGeneration && vaultSession.isUnlocked.value) {
        triggerRef(entries);
      }
    } finally {
      searchDecryptInFlight = false;
    }
  }

  function setSearchQuery(query: string): void {
    if (query !== searchQuery.value) selectedKeys.value = new Set();
    searchQuery.value = query;
    if (query.trim().length > 0 && viewMode.value === 'drive' && vaultSession.isUnlocked.value) {
      void decryptAllForSearch();
    }
  }

  function toggleDetailsPane(): void {
    detailsPaneOpen.value = !detailsPaneOpen.value;
  }

  function setDisplayMode(mode: 'list' | 'grid'): void {
    displayMode.value = mode;
  }

  function setSort(column: FileSortColumn, direction?: SortDirection): void {
    if (direction) {
      sortColumn.value = column;
      sortDirection.value = direction;
    } else if (sortColumn.value === column) {
      sortDirection.value = sortDirection.value === 'asc' ? 'desc' : 'asc';
    } else {
      sortColumn.value = column;
      sortDirection.value = 'asc';
    }
  }

  function toggleSelection(kind: 'file' | 'folder', id: number): void {
    const key = getEntryKey(kind, id);
    const updated = new Set(selectedKeys.value);
    if (updated.has(key)) {
      updated.delete(key);
    } else {
      updated.add(key);
    }
    selectedKeys.value = updated;
  }

  function clearSelection(): void {
    selectedKeys.value = new Set();
  }

  function publishUploadedFiles(items: DriveEntry[]) {
    if (!vaultSession.isUnlocked.value || !items.length) return;
    const seen = new Set(
      entries.value.filter((item) => item.kind === 'file').map((item) => item.id),
    );
    const added: DriveEntry[] = [];
    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (item.decryptedName) decryptedNamesCache.set(item.encryptedName, item.decryptedName);
      uploadsDuringTreeLoad?.add(item.id);
      added.push(item);
    }
    if (added.length) entries.value = [...entries.value, ...added];
  }

  async function loadTree(initial?: {
    folderId?: number | null;
    ready?: () => Promise<void>;
    silent?: boolean;
  }): Promise<void> {
    if (activeFetchAbortController) {
      activeFetchAbortController.abort();
    }
    const controller = new AbortController();
    activeFetchAbortController = controller;

    const loadGen = ++treeLoadGeneration;
    const newUploads = new Set<number>();
    uploadsDuringTreeLoad = newUploads;
    const generation = decryptedPresentationGeneration;
    const sessionSnapshot = authSession.getSessionIdentity();

    if (!initial?.silent) isLoading.value = true;
    error.value = null;

    try {
      const owner = String(sessionSnapshot?.userId);
      let previous = catalog?.owner === owner ? catalog : null;
      if (!previous && sessionSnapshot && typeof indexedDB !== 'undefined') {
        previous = await readCatalog(owner);
        if (!isTreeLoadValid(loadGen, generation, sessionSnapshot, controller)) return;
      }
      const valid = () => isTreeLoadValid(loadGen, generation, sessionSnapshot, controller);
      const ready = initial?.ready;
      const result = await readCatalogPages({
        driveApi,
        owner,
        previous,
        signal: controller.signal,
        valid,
        decryptedNamesCache,
        unlocked: () => vaultSession.isUnlocked.value,
        canReuse: (source) =>
          source === catalog && catalogView === entries.value && !newUploads.size,
        previewFolder: initial?.folderId ?? 0,
        preview: ready
          ? async (folders, first) => {
              entries.value = [
                ...folders,
                ...first.values(),
                ...entries.value.filter(
                  (e) => e.kind === 'file' && newUploads.has(e.id) && !first.has(e.id),
                ),
              ];
              isLoading.value = false;
              await ready();
              if (valid() && vaultSession.isUnlocked.value) await decryptVisibleOnDemand();
            }
          : undefined,
      });
      if (!result || !valid()) return;
      if (result.unchanged) {
        catalog = result.snapshot;
        return;
      }
      const { snapshot, parsed, seenFileIds, persist } = result;
      if (newUploads.size) {
        for (const entry of entries.value) {
          if (entry.kind === 'file' && newUploads.has(entry.id) && !seenFileIds.has(entry.id)) {
            parsed.push(entry);
          }
        }
      }

      if (!isTreeLoadValid(loadGen, generation, sessionSnapshot, controller)) {
        return;
      }

      // Check currentFolderId validity
      if (currentFolderId.value !== null) {
        const stillExists = parsed.some(
          (e) => e.kind === 'folder' && e.id === currentFolderId.value,
        );
        if (!stillExists) {
          currentFolderId.value = null;
          backHistory.value = [];
          forwardHistory.value = [];
        }
      }

      entries.value = parsed;
      catalog = snapshot;
      catalogView = snapshot && !newUploads.size ? parsed : null;
      if (snapshot && persist) void saveCatalog(snapshot, () => catalog === snapshot);

      // If unlocked, decrypt only visible items and path on demand
      if (vaultSession.isUnlocked.value) {
        await decryptVisibleOnDemand();
      }
    } catch (err: unknown) {
      if (!isTreeLoadValid(loadGen, generation, sessionSnapshot, controller)) {
        return;
      }
      error.value = err instanceof Error ? err.message : 'Falha ao carregar arquivos';
    } finally {
      if (uploadsDuringTreeLoad === newUploads) uploadsDuringTreeLoad = null;
      if (loadGen === treeLoadGeneration && generation === decryptedPresentationGeneration) {
        isLoading.value = false;
        if (activeFetchAbortController === controller) {
          activeFetchAbortController = null;
        }
      }
    }
  }

  function setStorageProvider(provider: 'local' | 'google_drive'): void {
    storageProvider.value = provider;
    try {
      localStorage.setItem('preferred_storage_provider', provider);
    } catch {
      // localStorage indisponível.
    }
  }

  async function loadLinkedAccounts(): Promise<void> {
    try {
      const accounts = await driveApi.getLinkedGoogleAccounts();
      linkedAccounts.value = accounts.map((account) => ({
        id: account.id,
        accountEmail: account.account_email,
        accountPicture: account.account_picture,
        rootFolderId: account.root_folder_id,
        status: account.status === 'unlinking' ? 'unlinking' : 'ready',
      }));
    } catch {
      linkedAccounts.value = [];
    }
  }

  async function linkGoogleDrive(account?: LinkedGoogleAccount): Promise<void> {
    const clientId = await loadGoogleClientId();
    if (!clientId) throw new Error('O OAuth do Google está indisponível nesta instância.');

    const response = account
      ? await driveApi.generateGoogleState(undefined, account.id)
      : await driveApi.generateGoogleState();
    window.location.assign(
      buildGoogleAuthorizationUrl(
        clientId,
        window.location.origin,
        response.state,
        account?.accountEmail,
      ),
    );
  }

  async function unlinkGoogleAccount(accountId: number, force = false): Promise<void> {
    await driveApi.unlinkGoogleAccount(accountId, force);
    await loadLinkedAccounts();
    await loadTree();
    await loadQuota();
  }

  async function entryName(entry: DriveEntry): Promise<string> {
    const name = entry.decryptedName ?? decryptedNamesCache.get(entry.encryptedName);
    if (name !== undefined && name !== null) return name;
    return vaultSession.decryptMetadataName(entry.encryptedName);
  }

  // childrenByParentId creates new arrays when the catalog changes. Never reuse a
  // previous snapshot's names after a rename, navigation, lock or refresh.
  const namesBySiblings = new WeakMap<DriveEntry[], Promise<Map<string, Set<string>>>>();
  async function indexSiblingNames(siblings: DriveEntry[]) {
    const index = new Map<string, Set<string>>();
    const generation = decryptedPresentationGeneration;
    let incomplete = false;
    if (siblings.length >= 256 && typeof Worker !== 'undefined') {
      await prepareMetadata(
        siblings,
        () => generation === decryptedPresentationGeneration && vaultSession.isUnlocked.value,
        false,
      );
    }
    for (const sibling of siblings) {
      const name = sibling.decryptedName ?? (await entryName(sibling).catch(() => null));
      if (generation !== decryptedPresentationGeneration)
        throw new Error('VAULT_OPERATION_CANCELLED');
      if (name === null) {
        incomplete = true;
        continue;
      }
      const indexed = searchNames.get(sibling);
      const key =
        indexed?.name === name && indexed.key !== undefined ? indexed.key : driveNameKey(name);
      const ids = index.get(key) ?? new Set<string>();
      ids.add(getEntryKey(sibling.kind, sibling.id));
      index.set(key, ids);
    }
    if (incomplete) namesBySiblings.delete(siblings);
    return index;
  }

  async function assertNameAvailable(
    name: string,
    parentId: number | null,
    current?: DriveEntry,
  ): Promise<void> {
    const key = driveNameKey(name);
    for (;;) {
      const siblings = childrenByParentId.value.get(parentId);
      if (!siblings) return;
      let pending = namesBySiblings.get(siblings);
      if (!pending) {
        pending = indexSiblingNames(siblings);
        namesBySiblings.set(siblings, pending);
      }
      const matches = (await pending).get(key);
      if (childrenByParentId.value.get(parentId) !== siblings) continue;
      if (
        matches &&
        (!current || matches.size > 1 || !matches.has(getEntryKey(current.kind, current.id)))
      ) {
        throw new Error(
          'Já existe um item com esse nome na pasta, ignorando maiúsculas e minúsculas.',
        );
      }
      return;
    }
  }

  async function createFolder(
    value: string,
    targetParentId = currentFolderId.value,
    folderIcon?: string | null,
  ): Promise<number> {
    const name = normalizeDriveName(value);
    const normalizedIcon = folderIcon?.trim() ?? '';
    if (!vaultSession.isUnlocked.value) {
      throw new Error('VAULT_LOCKED');
    }
    const sessionSnapshot = authSession.getSessionIdentity();
    if (!sessionSnapshot) {
      throw new Error('USER_CONTEXT_MISSING');
    }
    const generation = decryptedPresentationGeneration;

    await assertNameAvailable(name, targetParentId);
    if (!isSessionAndGenerationValid(generation, sessionSnapshot)) {
      throw new Error('VAULT_OPERATION_CANCELLED');
    }
    const encryptedName = await vaultSession.encryptMetadataName(name);
    const nameHash = await hashName(name);
    const encryptedIcon = normalizedIcon
      ? await vaultSession.encryptMetadataName(normalizedIcon)
      : undefined;

    if (!isSessionAndGenerationValid(generation, sessionSnapshot)) {
      throw new Error('VAULT_OPERATION_CANCELLED');
    }

    const controller = new AbortController();
    activeCreateFolderControllers.add(controller);

    let res: Awaited<ReturnType<DriveApi['createFolder']>>;
    try {
      res = await driveApi.createFolder({
        encryptedName,
        nameHash,
        parentId: targetParentId,
        ...(encryptedIcon ? { encryptedIcon } : {}),
        signal: controller.signal,
      });
    } finally {
      activeCreateFolderControllers.delete(controller);
    }

    if (!isSessionAndGenerationValid(generation, sessionSnapshot, controller)) {
      throw new Error('VAULT_OPERATION_CANCELLED');
    }

    decryptedNamesCache.set(encryptedName, name);
    if (encryptedIcon && normalizedIcon) {
      decryptedNamesCache.set(encryptedIcon, normalizedIcon);
    }

    const newEntry: DriveEntry = {
      id: res.id,
      kind: 'folder',
      encryptedName,
      decryptedName: name,
      ...(encryptedIcon ? { encryptedIcon, folderIcon: normalizedIcon } : {}),
      parentId: targetParentId,
      sizeBytes: 0,
      modifiedAt: formatEntryDate(res.created_at),
      modifiedAtMs: entryTimestamp(res.created_at),
    };

    if (!entries.value.some((e) => e.kind === 'folder' && e.id === res.id)) {
      entries.value = [...entries.value, newEntry];
    }

    return res.id;
  }

  async function loadQuota(): Promise<void> {
    const generation = decryptedPresentationGeneration;
    try {
      const result = await trackOperation('drive_quota', 'private', () => driveApi.fetchQuota());
      if (generation !== decryptedPresentationGeneration) return;
      quota.value = {
        usedBytes: result.used_bytes,
        maxBytes: result.max_bytes,
        usedFiles: result.used_files ?? 0,
        maxFiles: result.max_files ?? 0,
        gdriveUsedBytes: result.gdrive_used_bytes ?? 0,
        gdriveMaxBytes: result.gdrive_max_bytes ?? 0,
      };
    } catch {
      // Mantém a última cota conhecida quando o endpoint falha.
    }
  }

  let storageTargetsRequest = 0;

  async function loadStorageTargets(): Promise<void> {
    const request = ++storageTargetsRequest;
    const generation = decryptedPresentationGeneration;
    try {
      const targets = await trackOperation('drive_targets', 'private', () =>
        driveApi.fetchStorageTargets(),
      );
      if (request !== storageTargetsRequest || generation !== decryptedPresentationGeneration)
        return;
      const unique = [...new Map(targets.map((target) => [target.key, target])).values()];
      storageTargets.value = unique.map((target) => ({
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
      if (
        storageProvider.value === 'local' &&
        !unique.some((target) => target.provider === 'local')
      ) {
        setStorageProvider('google_drive');
      }
    } catch {
      // Mantém a última lista conhecida; o shell usa a cota como fallback.
    }
  }

  async function loadPinnedFolders(): Promise<void> {
    pinnedFoldersLoading.value = true;
    pinnedFoldersError.value = null;
    try {
      const folders = await driveApi.fetchPinnedFolders();
      pinnedFolderIds.value = [...folders]
        .sort((a, b) => a.position - b.position)
        .map((folder) => folder.folder_id);
    } catch {
      pinnedFoldersError.value = 'Não foi possível carregar as pastas fixadas.';
    } finally {
      pinnedFoldersLoading.value = false;
    }
  }

  async function togglePinnedFolder(folderId: number): Promise<void> {
    try {
      if (pinnedFolderIds.value.includes(folderId)) {
        await driveApi.unpinFolder(folderId);
        pinnedFolderIds.value = pinnedFolderIds.value.filter((id) => id !== folderId);
      } else {
        await driveApi.pinFolder(folderId);
        if (!pinnedFolderIds.value.includes(folderId)) {
          pinnedFolderIds.value = [...pinnedFolderIds.value, folderId];
        }
      }
      pinnedFoldersError.value = null;
    } catch {
      pinnedFoldersError.value = 'Não foi possível atualizar as pastas fixadas.';
    }
  }

  function resetToRoot(): void {
    currentFolderId.value = null;
    selectedKeys.value = new Set();
    backHistory.value = [];
    forwardHistory.value = [];
  }

  async function loadTrash(options?: { silent?: boolean }): Promise<void> {
    if (activeTrashAbortController) {
      activeTrashAbortController.abort();
    }
    const controller = new AbortController();
    activeTrashAbortController = controller;
    const generation = decryptedPresentationGeneration;
    const sessionSnapshot = authSession.getSessionIdentity();

    if (!options?.silent) isLoading.value = true;
    error.value = null;

    try {
      const valid = () => isSessionAndGenerationValid(generation, sessionSnapshot, controller);
      const parsed = await readTrashPages({
        driveApi,
        vaultSession,
        decryptedNamesCache,
        signal: controller.signal,
        valid,
        currentFolder: () => currentFolderId.value,
        silent: options?.silent,
        prepareMetadata,
        publish: (rows) => {
          trashEntries.value = rows;
          isLoading.value = false;
        },
      });
      if (!parsed || !valid()) return;
      if (
        viewMode.value === 'trash' &&
        currentFolderId.value !== null &&
        !parsed.some((entry) => entry.kind === 'folder' && entry.id === currentFolderId.value)
      ) {
        currentFolderId.value = null;
      }
    } catch (err: unknown) {
      if (!isSessionAndGenerationValid(generation, sessionSnapshot, controller)) return;
      error.value = err instanceof Error ? err.message : 'Falha ao carregar a lixeira';
    } finally {
      if (
        generation === decryptedPresentationGeneration &&
        activeTrashAbortController === controller
      ) {
        isLoading.value = false;
        activeTrashAbortController = null;
      }
    }
  }

  async function setViewMode(mode: 'drive' | 'trash'): Promise<void> {
    if (viewMode.value === mode) return;
    viewMode.value = mode;
    resetToRoot();
    if (mode === 'trash') {
      await loadTrash();
    } else {
      await decryptVisibleOnDemand();
    }
  }

  function operationContext(): {
    generation: number;
    snapshot: { userId: string | number; jti: string };
  } {
    const snapshot = authSession.getSessionIdentity();
    if (!snapshot) throw new Error('USER_CONTEXT_MISSING');
    return { generation: decryptedPresentationGeneration, snapshot };
  }

  function vaultOperationContext(): ReturnType<typeof operationContext> {
    if (!vaultSession.isUnlocked.value) throw new Error('VAULT_LOCKED');
    return operationContext();
  }

  async function runMutation<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    generation: number,
    snapshot: { userId: string | number; jti: string },
  ): Promise<T> {
    if (!isSessionAndGenerationValid(generation, snapshot)) {
      throw new Error('VAULT_OPERATION_CANCELLED');
    }
    const controller = new AbortController();
    activeMutationControllers.add(controller);
    try {
      const result = await operation(controller.signal);
      if (!isSessionAndGenerationValid(generation, snapshot, controller)) {
        throw new Error('VAULT_OPERATION_CANCELLED');
      }
      return result;
    } finally {
      activeMutationControllers.delete(controller);
    }
  }

  function replaceEntry(
    collection: Ref<DriveEntry[]>,
    entry: DriveEntry,
    updates: Partial<DriveEntry>,
  ): void {
    collection.value = collection.value.map((item) =>
      item.kind === entry.kind && item.id === entry.id ? { ...item, ...updates } : item,
    );
  }

  function removeEntries(
    collection: Ref<DriveEntry[]>,
    entriesToRemove: readonly DriveEntry[],
    trashRoots?: 'preserve' | 'detach',
  ): void {
    const keys = new Set(entriesToRemove.map((entry) => getEntryKey(entry.kind, entry.id)));
    const children = new Map<number, DriveEntry[]>();
    for (const entry of collection.value) {
      if (entry.parentId === null) continue;
      const siblings = children.get(entry.parentId) ?? [];
      siblings.push(entry);
      children.set(entry.parentId, siblings);
    }
    const folderIds = entriesToRemove
      .filter((entry) => entry.kind === 'folder')
      .map((entry) => entry.id);
    const removedFolders = new Set(folderIds);
    for (const folderId of folderIds) {
      for (const child of children.get(folderId) ?? []) {
        if (trashRoots && child.isTrashRoot) continue;
        keys.add(getEntryKey(child.kind, child.id));
        if (child.kind === 'folder' && !removedFolders.has(child.id)) {
          folderIds.push(child.id);
          removedFolders.add(child.id);
        }
      }
    }
    collection.value = collection.value.flatMap((entry) => {
      if (keys.has(getEntryKey(entry.kind, entry.id))) return [];
      if (
        trashRoots === 'detach' &&
        entry.parentId !== null &&
        removedFolders.has(entry.parentId)
      ) {
        return [{ ...entry, parentId: null }];
      }
      return [entry];
    });
  }

  async function encryptPublicName(entry: DriveEntry, name: string): Promise<string | undefined> {
    if (entry.kind !== 'file' || !entry.encryptedFdk) return undefined;
    const wrappedKey = await vaultSession
      .decryptMetadataName(entry.encryptedFdk)
      .catch((error: unknown) => {
        if (entry.hasActivePublicShare) throw error;
        return '';
      });
    const secret = parseDriveFileSecret(wrappedKey);
    if (!secret) {
      if (entry.hasActivePublicShare) throw new Error('Chave de criptografia do arquivo inválida.');
      return undefined;
    }
    const bytes = decodeDriveFileKey(secret.base64Key);
    try {
      return await encryptName(name, bytes);
    } finally {
      bytes.fill(0);
    }
  }

  async function renameEntry(entry: DriveEntry, newName: string): Promise<void> {
    const name = normalizeDriveName(newName);
    const { generation, snapshot } = vaultOperationContext();

    await assertNameAvailable(name, entry.parentId, entry);
    if (!isSessionAndGenerationValid(generation, snapshot)) {
      throw new Error('VAULT_OPERATION_CANCELLED');
    }
    const encryptedName = await vaultSession.encryptMetadataName(name);
    const nameHash = await hashName(name);
    const encryptedNameFdk = await encryptPublicName(entry, name);
    if (!isSessionAndGenerationValid(generation, snapshot)) {
      throw new Error('VAULT_OPERATION_CANCELLED');
    }

    const result = await runMutation(
      (signal) =>
        entry.kind === 'folder'
          ? driveApi.updateFolder(entry.id, {
              encryptedName,
              nameHash,
              previousEncryptedName: entry.encryptedName,
              signal,
            })
          : driveApi.updateFile(entry.id, {
              encryptedName,
              nameHash,
              previousEncryptedName: entry.encryptedName,
              ...(encryptedNameFdk !== undefined && { encryptedNameFdk }),
              signal,
            }),
      generation,
      snapshot,
    );

    decryptedNamesCache.set(encryptedName, name);
    replaceEntry(entries, entry, {
      encryptedName,
      decryptedName: name,
      modifiedAt: formatEntryDate(result?.updated_at) ?? entry.modifiedAt,
      modifiedAtMs: entryTimestamp(result?.updated_at) ?? entry.modifiedAtMs,
    });
  }

  async function updateFolderProperties(
    entry: DriveEntry,
    newName: string,
    folderIcon?: string | null,
  ): Promise<void> {
    if (entry.kind !== 'folder') return;
    const currentName = entry.decryptedName ?? entry.encryptedName;
    const name = newName === currentName ? currentName : normalizeDriveName(newName);
    const { generation, snapshot } = vaultOperationContext();
    const nameChanged = driveNameKey(name) !== driveNameKey(currentName);

    let encryptedName = entry.encryptedName;
    let nameHash: string | undefined;
    if (nameChanged) {
      await assertNameAvailable(name, entry.parentId, entry);
      if (!isSessionAndGenerationValid(generation, snapshot)) {
        throw new Error('VAULT_OPERATION_CANCELLED');
      }
      encryptedName = await vaultSession.encryptMetadataName(name);
      nameHash = await hashName(name);
    }

    const normalizedIcon = folderIcon?.trim() ?? '';
    const encryptedIcon = normalizedIcon
      ? await vaultSession.encryptMetadataName(normalizedIcon)
      : null;
    if (!isSessionAndGenerationValid(generation, snapshot)) {
      throw new Error('VAULT_OPERATION_CANCELLED');
    }

    const result = await runMutation(
      (signal) =>
        driveApi.updateFolder(entry.id, {
          ...(nameChanged
            ? { encryptedName, nameHash, previousEncryptedName: entry.encryptedName }
            : {}),
          encryptedIcon,
          signal,
        }),
      generation,
      snapshot,
    );

    if (nameChanged) decryptedNamesCache.set(encryptedName, name);
    if (encryptedIcon && normalizedIcon) decryptedNamesCache.set(encryptedIcon, normalizedIcon);
    replaceEntry(entries, entry, {
      ...(nameChanged ? { encryptedName, decryptedName: name } : {}),
      encryptedIcon,
      folderIcon: normalizedIcon || null,
      modifiedAt: formatEntryDate(result?.updated_at) ?? entry.modifiedAt,
      modifiedAtMs: entryTimestamp(result?.updated_at) ?? entry.modifiedAtMs,
    });
  }

  // Each request commits atomically. Only publish confirmed slices.
  async function mutateSelection<T>(
    items: readonly T[],
    context: ReturnType<typeof operationContext>,
    prepare: (slice: readonly T[]) => Promise<CatalogBatch>,
    publish: (slice: readonly T[], body: CatalogBatch, results: { updated_at?: string }[]) => void,
  ) {
    const { generation, snapshot } = context;
    let committed = 0;
    try {
      while (committed < items.length) {
        if (!isSessionAndGenerationValid(generation, snapshot))
          throw new Error('VAULT_OPERATION_CANCELLED');
        const slice = items.slice(committed, committed + 100);
        const body = await prepare(slice);
        const result = await runMutation(
          (signal) => driveApi.mutateBatch(body, signal),
          generation,
          snapshot,
        );
        publish(slice, body, result);
        committed += slice.length;
      }
    } catch (error) {
      if (!committed || !isSessionAndGenerationValid(generation, snapshot)) throw error;
      const detail = error instanceof Error ? error.message : 'Falha ao processar o lote.';
      throw new Error(`${committed} de ${items.length} itens confirmados. ${detail}`, {
        cause: error,
      });
    }
  }

  function patchSelection(
    body: CatalogBatch,
    results: { updated_at?: string }[],
    names?: readonly { name: string }[],
  ) {
    const changes = new Map<string, Partial<DriveEntry>>();
    body.items.forEach((item, i) => {
      const date = results[i]?.updated_at;
      const patch: Partial<DriveEntry> = date
        ? { modifiedAt: formatEntryDate(date), modifiedAtMs: entryTimestamp(date) }
        : {};
      if (item.encrypted_name && names) {
        const name = names[i]!.name;
        decryptedNamesCache.set(item.encrypted_name, name);
        patch.encryptedName = item.encrypted_name;
        patch.decryptedName = name;
      } else patch.parentId = body.target ?? null;
      changes.set(getEntryKey(item.kind, item.id), patch);
    });
    entries.value = entries.value.map((entry) => {
      const patch = changes.get(getEntryKey(entry.kind, entry.id));
      return patch ? { ...entry, ...patch } : entry;
    });
  }

  async function renameEntries(
    items: readonly { entry: DriveEntry; name: string }[],
  ): Promise<void> {
    if (!items.length) return;
    if (items.length === 1) return renameEntry(items[0]!.entry, items[0]!.name);
    const context = vaultOperationContext();
    // Validate the whole batch before the first request so a bad name cannot
    // leave the batch partially applied.
    const prepared = items.map((item) => ({
      entry: item.entry,
      name: normalizeDriveName(item.name),
    }));
    const seen = new Set<string>();
    for (const item of prepared) {
      const key = driveNameKey(item.name);
      if (seen.has(key)) throw new Error('Nomes duplicados no mesmo lote');
      seen.add(key);
    }
    for (const item of prepared)
      await assertNameAvailable(item.name, item.entry.parentId, item.entry);
    await mutateSelection(
      prepared,
      context,
      async (slice) => {
        const body: CatalogBatch = { action: 'rename', items: [] };
        for (const { entry, name } of slice) {
          if (!isSessionAndGenerationValid(context.generation, context.snapshot))
            throw new Error('VAULT_OPERATION_CANCELLED');
          body.items.push({
            kind: entry.kind,
            id: entry.id,
            previous_encrypted_name: entry.encryptedName,
            encrypted_name: await vaultSession.encryptMetadataName(name),
            name_hash: await hashName(name),
            encrypted_name_fdk: await encryptPublicName(entry, name),
          });
        }
        return body;
      },
      (slice, body, results) => patchSelection(body, results, slice),
    );
  }

  async function moveEntries(
    entriesToMove: readonly DriveEntry[],
    targetFolderId: number | null,
  ): Promise<void> {
    if (entriesToMove.length === 0) return;
    const { generation, snapshot } = vaultOperationContext();

    const folders = folderById.value;
    const targetChain = new Set<number>();
    let cursor = targetFolderId;
    while (cursor !== null && !targetChain.has(cursor)) {
      targetChain.add(cursor);
      cursor = folders.get(cursor)?.parentId ?? null;
    }
    const moving = entriesToMove.filter(
      (entry) => entry.id > 0 && entry.parentId !== targetFolderId,
    );
    const targetNames = new Set<string>();
    for (const entry of moving) {
      if (entry.kind === 'folder' && targetChain.has(entry.id)) {
        throw new Error('Não é possível mover uma pasta para dentro de si mesma');
      }
      const name = await entryName(entry);
      const key = driveNameKey(name);
      if (targetNames.has(key)) throw new Error('Nomes duplicados no mesmo lote');
      targetNames.add(key);
      await assertNameAvailable(name, targetFolderId);
    }

    if (moving.length > 1) {
      return mutateSelection(
        moving,
        { generation, snapshot },
        async (slice) => ({
          action: 'move',
          target: targetFolderId,
          items: slice.map((entry) => ({
            kind: entry.kind,
            id: entry.id,
            previous_encrypted_name: entry.encryptedName,
          })),
        }),
        (_, body, results) => patchSelection(body, results),
      );
    }
    for (const entry of moving) {
      const result = await runMutation(
        (signal) =>
          entry.kind === 'folder'
            ? driveApi.updateFolder(entry.id, { parentId: targetFolderId, signal })
            : driveApi.updateFile(entry.id, { folderId: targetFolderId, signal }),
        generation,
        snapshot,
      );
      replaceEntry(entries, entry, {
        parentId: targetFolderId,
        modifiedAt: formatEntryDate(result?.updated_at) ?? entry.modifiedAt,
        modifiedAtMs: entryTimestamp(result?.updated_at) ?? entry.modifiedAtMs,
      });
    }
  }

  async function trashEntry(entry: DriveEntry): Promise<void> {
    const { generation, snapshot } = operationContext();
    await runMutation(
      (signal) =>
        entry.kind === 'folder'
          ? driveApi.trashFolder(entry.id, signal)
          : driveApi.trashFile(entry.id, signal),
      generation,
      snapshot,
    );
    removeEntries(entries, [entry]);
    selectedKeys.value = new Set();
  }

  async function trashSelectedEntries(entriesToTrash: readonly DriveEntry[]): Promise<void> {
    if (entriesToTrash.length === 0) return;
    const { generation, snapshot } = operationContext();
    const fileIds = entriesToTrash
      .filter((entry) => entry.kind === 'file')
      .map((entry) => entry.id);
    const folderIds = entriesToTrash
      .filter((entry) => entry.kind === 'folder')
      .map((entry) => entry.id);

    await runMutation(
      async (signal) => {
        if (fileIds.length > 0) await driveApi.batchTrashFiles(fileIds, signal);
        if (folderIds.length > 0) await driveApi.batchTrashFolders(folderIds, signal);
      },
      generation,
      snapshot,
    );

    removeEntries(entries, entriesToTrash);
    selectedKeys.value = new Set();
  }

  async function restoreEntry(entry: DriveEntry, newName?: string): Promise<void> {
    if (newName === undefined) return restoreEntries([entry]);

    const { generation, snapshot } = vaultOperationContext();
    const name = normalizeDriveName(newName);
    const parentId =
      entry.kind === 'file' || (entry.parentId !== null && folderById.value.has(entry.parentId))
        ? entry.parentId
        : null;
    await assertNameAvailable(name, parentId);
    const encryptedNameFdk = await encryptPublicName(entry, name);
    const replacement = {
      encryptedName: await vaultSession.encryptMetadataName(name),
      nameHash: await hashName(name),
      ...(encryptedNameFdk !== undefined && { encryptedNameFdk }),
    };
    await runMutation(
      (signal) =>
        entry.kind === 'folder'
          ? driveApi.restoreFolder(entry.id, signal, replacement)
          : driveApi.restoreFile(entry.id, signal, replacement),
      generation,
      snapshot,
    );
    await refreshAfterRestore([entry]);
  }

  async function restoreEntries(entriesToRestore: readonly DriveEntry[]): Promise<void> {
    if (entriesToRestore.length === 0) return;
    const { generation, snapshot } = operationContext();
    const ordered = [
      ...entriesToRestore.filter((entry) => entry.kind === 'folder'),
      ...entriesToRestore.filter((entry) => entry.kind === 'file'),
    ];
    const restored: DriveEntry[] = [];
    try {
      if (ordered.length > 1) {
        await mutateSelection(
          ordered,
          { generation, snapshot },
          async (slice) => ({
            action: 'restore',
            items: slice.map(({ kind, id }) => ({ kind, id })),
          }),
          (slice) => {
            restored.push(...slice);
          },
        );
        return;
      }
      for (const entry of ordered) {
        await runMutation(
          (signal) =>
            entry.kind === 'folder'
              ? driveApi.restoreFolder(entry.id, signal)
              : driveApi.restoreFile(entry.id, signal),
          generation,
          snapshot,
        );
        restored.push(entry);
      }
    } finally {
      if (restored.length && isSessionAndGenerationValid(generation, snapshot)) {
        await refreshAfterRestore(restored);
      }
    }
  }

  async function refreshAfterRestore(entriesToRestore: readonly DriveEntry[]): Promise<void> {
    activeTrashAbortController?.abort();
    removeEntries(trashEntries, entriesToRestore, 'preserve');
    selectedKeys.value = new Set();
    if (viewMode.value === 'trash') {
      await Promise.all([loadTrash({ silent: true }), loadTree({ silent: true })]);
    } else await loadTree();
  }

  async function permanentDeleteEntry(entry: DriveEntry): Promise<void> {
    const { generation, snapshot } = operationContext();
    await runMutation(
      (signal) =>
        entry.kind === 'folder'
          ? driveApi.hardDeleteFolder(entry.id, signal)
          : driveApi.hardDeleteFile(entry.id, signal),
      generation,
      snapshot,
    );
    removeEntries(trashEntries, [entry], 'detach');
    if (activeTrashAbortController) await loadTrash({ silent: true });
    selectedKeys.value = new Set();
    if (entry.kind === 'folder') await loadPinnedFolders();
  }

  async function permanentDeleteEntries(entriesToDelete: readonly DriveEntry[]): Promise<void> {
    if (entriesToDelete.length === 0) return;
    const { generation, snapshot } = operationContext();
    const fileIds = entriesToDelete
      .filter((entry) => entry.kind === 'file')
      .map((entry) => entry.id);
    const folderIds = entriesToDelete
      .filter((entry) => entry.kind === 'folder')
      .map((entry) => entry.id);

    await runMutation(
      async (signal) => {
        if (fileIds.length > 0) await driveApi.batchPermanentDeleteFiles(fileIds, signal);
        if (folderIds.length > 0) await driveApi.batchPermanentDeleteFolders(folderIds, signal);
      },
      generation,
      snapshot,
    );

    removeEntries(trashEntries, entriesToDelete, 'detach');
    if (activeTrashAbortController) await loadTrash({ silent: true });
    selectedKeys.value = new Set();
    if (folderIds.length > 0) await loadPinnedFolders();
  }

  async function loadTrashRetention(): Promise<void> {
    try {
      const result = await driveApi.getTrashRetention();
      trashRetentionDays.value = result.days;
    } catch {
      // Mantém 30 dias quando o servidor não responde.
    }
  }

  async function setTrashRetention(days: number): Promise<void> {
    const result = await driveApi.setTrashRetention(days);
    trashRetentionDays.value = result.days;
  }

  async function emptyTrash(): Promise<void> {
    const { generation, snapshot } = operationContext();
    await runMutation((signal) => driveApi.emptyTrash(signal), generation, snapshot);
    activeTrashAbortController?.abort();
    trashEntries.value = [];
    selectedKeys.value = new Set();
    await loadPinnedFolders();
  }

  return {
    entries,
    currentEntries,
    currentFolderId,
    currentPath,
    canGoBack,
    canGoForward,
    canGoUp,
    isLoading,
    error,
    selectedKeys,
    displayMode,
    sortColumn,
    sortDirection,
    foldersMode,
    searchQuery,
    viewMode,
    detailsPaneOpen,
    quota,
    storageTargets,
    pinnedFolderIds,
    pinnedFoldersLoading,
    pinnedFoldersError,
    trashEntries,
    trashRetentionDays,
    visibleTrashEntries,
    selectedEntries,
    storageProvider,
    linkedAccounts,

    setStorageProvider,
    loadLinkedAccounts,
    linkGoogleDrive,
    unlinkGoogleAccount,
    loadTree,
    publishUploadedFiles,
    loadQuota,
    loadStorageTargets,
    loadPinnedFolders,
    togglePinnedFolder,
    loadTrash,
    loadTrashRetention,
    setTrashRetention,
    setViewMode,
    createFolder,
    updateFolderProperties,
    assertNameAvailable,
    renameEntry,
    renameEntries,
    moveEntries,
    trashEntry,
    trashSelectedEntries: trashSelectedEntries,
    restoreEntry,
    restoreEntries,
    permanentDeleteEntry,
    permanentDeleteEntries,
    emptyTrash,
    navigateTo,
    navigateUp,
    goBack,
    goForward,
    setDisplayMode,
    setSort,
    setSearchQuery,
    toggleDetailsPane,
    toggleSelection,
    clearSelection,
    resetToRoot,
    clearDecryptedPresentationData,
  };
}

export const driveState = createDriveState();
