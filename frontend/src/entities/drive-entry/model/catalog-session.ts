import { ref, type ComputedRef } from 'vue';
import { getEntryKey, type DriveEntry } from './drive-entry';
import type { DriveState, DriveStateDependencies } from './drive-state';
import { readCatalogPages } from './catalog-loader';
import { readCatalog, saveCatalog, type Catalog } from './catalog-sync';

type Snapshot = { userId: string | number; jti: string } | null;
type Dependencies = Required<
  Pick<DriveStateDependencies, 'driveApi' | 'authSession' | 'vaultSession'>
> &
  Pick<
    DriveState,
    | 'entries'
    | 'trashEntries'
    | 'currentFolderId'
    | 'viewMode'
    | 'isLoading'
    | 'error'
    | 'selectedKeys'
    | 'selectedEntries'
  > & {
    folderById: ComputedRef<Map<number, DriveEntry>>;
    normalizedSearchQuery: ComputedRef<string>;
    decryptedNamesCache: Map<string, string>;
    generation: () => number;
    resetNavigation: () => void;
    clearDecryptedPresentationData: () => void;
    isSessionAndGenerationValid: (
      generation: number,
      snapshot: Snapshot,
      controller?: AbortController,
    ) => boolean;
    decryptVisibleOnDemand: () => Promise<void>;
    decryptAllForSearch: () => Promise<void>;
  };

// Owns one account's pending request, folder scope, snapshot and published view.
// The store remains responsible for presentation and clearing decrypted data.
export function createCatalogSession({
  driveApi,
  vaultSession,
  authSession,
  entries,
  trashEntries,
  currentFolderId,
  viewMode,
  isLoading,
  error,
  selectedKeys,
  selectedEntries,
  decryptedNamesCache,
  folderById,
  normalizedSearchQuery,
  clearDecryptedPresentationData,
  isSessionAndGenerationValid,
  decryptVisibleOnDemand,
  decryptAllForSearch,
  generation: currentGeneration,
  resetNavigation,
}: Dependencies) {
  let catalog: Catalog | null = null;
  const catalogProgress = ref<string | null>(null);
  const catalogComplete = ref(true);
  let visibleScope: number | undefined;
  let pendingScope: number | undefined;
  let missingBookmark: number | undefined;
  let completeRequest: Promise<boolean> | undefined;
  let catalogView: DriveEntry[] | null = null;
  let viewUnlocked = false;
  let viewSession: Snapshot = null;
  let treeLoadGeneration = 0;
  let uploadsDuringTreeLoad: Set<number> | null = null;
  let activeFetchAbortController: AbortController | null = null;

  function isTreeLoadValid(
    loadGeneration: number,
    presentationGeneration: number,
    snapshot: Snapshot,
    controller: AbortController,
  ): boolean {
    if (loadGeneration !== treeLoadGeneration) return false;
    return isSessionAndGenerationValid(presentationGeneration, snapshot, controller);
  }

  function invalidate() {
    catalog = null;
    catalogProgress.value = null;
    completeRequest = undefined;
    pendingScope = undefined;
    catalogView = null;
    treeLoadGeneration++;
    if (activeFetchAbortController) {
      activeFetchAbortController.abort();
      activeFetchAbortController = null;
    }
    uploadsDuringTreeLoad = null;
  }

  function requiresFetch(next: number) {
    return (
      (pendingScope !== undefined && pendingScope !== next) ||
      (!catalogComplete.value &&
        visibleScope !== undefined &&
        visibleScope !== next &&
        pendingScope !== next)
    );
  }

  function covers(parentId: number | null) {
    return catalogComplete.value || visibleScope === (parentId ?? 0);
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

  async function resolveFolder(folderId: number) {
    if (folderById.value.has(folderId)) return true;
    if (catalogComplete.value || missingBookmark === folderId) return false;
    await loadTree({ folderId, silent: true });
    return !error.value && folderById.value.has(folderId);
  }

  function ensureFullCatalog(): Promise<boolean> {
    if (catalogComplete.value) return Promise.resolve(true);
    if (completeRequest) return completeRequest;
    const generation = currentGeneration();
    const request = loadTree({ complete: true, silent: true })
      .then(() => generation === currentGeneration() && catalogComplete.value && !error.value)
      .finally(() => {
        if (completeRequest === request) completeRequest = undefined;
      });
    completeRequest = request;
    return request;
  }

  async function loadTree(initial?: Parameters<DriveState['loadTree']>[0]): Promise<void> {
    const sessionSnapshot = authSession.getSessionIdentity();
    if (
      viewSession &&
      (viewSession.userId !== sessionSnapshot?.userId || viewSession.jti !== sessionSnapshot.jti)
    ) {
      clearDecryptedPresentationData();
      entries.value = [];
      trashEntries.value = [];
      if (viewSession.userId !== sessionSnapshot?.userId) {
        visibleScope = undefined;
        missingBookmark = undefined;
        catalogComplete.value = true;
        resetNavigation();
      }
    }
    viewSession = sessionSnapshot;
    if (activeFetchAbortController) {
      activeFetchAbortController.abort();
    }
    const controller = new AbortController();
    activeFetchAbortController = controller;

    const loadGen = ++treeLoadGeneration;
    const newUploads = new Set<number>();
    uploadsDuringTreeLoad = newUploads;
    const generation = currentGeneration();

    if (!initial?.silent) isLoading.value = true;
    error.value = null;

    try {
      const owner = String(sessionSnapshot?.userId);
      const requested = initial?.ready || initial?.folderId !== undefined;
      const scope = initial?.complete
        ? undefined
        : requested
          ? (initial?.folderId ?? 0)
          : initial?.silent
            ? visibleScope
            : undefined;
      pendingScope = scope;
      catalogProgress.value = initial?.complete
        ? 'Carregando o catálogo completo… Resultados e seleção parciais.'
        : null;
      let previous = catalog?.owner === owner && catalog.scope === scope ? catalog : null;
      if (!previous && sessionSnapshot && typeof indexedDB !== 'undefined') {
        previous = await readCatalog(owner, scope, controller.signal);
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
        reusableView: (source) =>
          source === catalog &&
          catalogView === entries.value &&
          viewUnlocked === vaultSession.isUnlocked.value &&
          !newUploads.size
            ? catalogView
            : null,
        previewFolder: initial?.folderId ?? 0,
        folderScope: scope,
        progress: (count) => {
          if (valid() && (scope !== undefined || initial?.complete)) {
            catalogProgress.value =
              scope !== undefined
                ? 'Carregando a pasta… Seleção limitada aos itens exibidos (' + count + ').'
                : 'Carregando o catálogo completo… Resultados e seleção parciais (' + count + ').';
          }
        },
        preview:
          ready || (scope !== undefined && !initial?.silent)
            ? async (folders, first, actualScope) => {
                visibleScope = actualScope;
                missingBookmark = actualScope === 0 && scope ? scope : undefined;
                catalogComplete.value = false;
                entries.value = [
                  ...folders,
                  ...first.values(),
                  ...entries.value.filter(
                    (e) => e.kind === 'file' && newUploads.has(e.id) && !first.has(e.id),
                  ),
                ];
                isLoading.value = false;
                await ready?.();
                if (valid() && vaultSession.isUnlocked.value) await decryptVisibleOnDemand();
              }
            : undefined,
      });
      if (!result || !valid()) return;
      visibleScope = result.snapshot?.scope ?? ('scope' in result ? result.scope : undefined);
      missingBookmark = visibleScope === 0 && scope ? scope : undefined;
      catalogComplete.value =
        visibleScope === undefined || (visibleScope === 0 && result.snapshot?.folders.length === 0);
      if (result.unchanged) {
        catalog = result.snapshot;
        return;
      }
      const { snapshot, parsed, seenFileIds, persist } = result;
      if (newUploads.size) {
        const seen =
          seenFileIds ?? new Set(parsed.filter((e) => e.kind === 'file').map((e) => e.id));
        for (const entry of entries.value) {
          if (entry.kind === 'file' && newUploads.has(entry.id) && !seen.has(entry.id)) {
            parsed.push(entry);
          }
        }
      }

      if (!isTreeLoadValid(loadGen, generation, sessionSnapshot, controller)) {
        return;
      }

      // The trash has an independent hierarchy.
      if (viewMode.value !== 'trash' && currentFolderId.value !== null) {
        const stillExists = parsed.some(
          (e) => e.kind === 'folder' && e.id === currentFolderId.value,
        );
        if (!stillExists) {
          resetNavigation();
        }
      }

      entries.value = parsed;
      if (
        viewMode.value !== 'trash' &&
        selectedKeys.value.size &&
        selectedEntries.value.length !== selectedKeys.value.size
      ) {
        selectedKeys.value = new Set(selectedEntries.value.map((e) => getEntryKey(e.kind, e.id)));
      }
      catalog = snapshot;
      catalogView = snapshot && !newUploads.size ? parsed : null;
      viewUnlocked = vaultSession.isUnlocked.value;
      if (snapshot && persist && sessionSnapshot)
        void saveCatalog(snapshot, () => isSessionAndGenerationValid(generation, sessionSnapshot));

      if (vaultSession.isUnlocked.value) {
        await decryptVisibleOnDemand();
        if (valid() && normalizedSearchQuery.value && viewMode.value === 'drive') {
          if (!catalogComplete.value) await ensureFullCatalog();
          else await decryptAllForSearch();
        }
      }
    } catch (err: unknown) {
      if (!isTreeLoadValid(loadGen, generation, sessionSnapshot, controller)) {
        return;
      }
      error.value = err instanceof Error ? err.message : 'Falha ao carregar arquivos';
    } finally {
      if (uploadsDuringTreeLoad === newUploads) uploadsDuringTreeLoad = null;
      if (loadGen === treeLoadGeneration && generation === currentGeneration()) {
        isLoading.value = false;
        catalogProgress.value = null;
        pendingScope = undefined;
        if (activeFetchAbortController === controller) {
          activeFetchAbortController = null;
        }
      }
    }
  }

  return {
    catalogProgress,
    catalogComplete,
    loadTree,
    resolveFolder,
    ensureFullCatalog,
    publishUploadedFiles,
    invalidate,
    requiresFetch,
    covers,
  };
}
