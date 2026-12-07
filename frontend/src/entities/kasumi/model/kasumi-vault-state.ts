import { normalizeSearchText } from '@/shared/utils/search-text';
import { computed, ref, type ComputedRef, type Ref } from 'vue';
import { ApiError } from '@/shared/api/api-client';
import { withDeadlineSignal } from '@/shared/lib/transfers/transfer-limits';
import { decryptAndParseCommit } from './commit-reader';
import { decryptKasumiBytes, decryptKasumiFirstBlock } from './file-crypto';
import {
  kasumiApi,
  type KasumiApi,
  type KasumiConfigResponse,
  type KasumiVaultRecord,
} from '@/entities/kasumi/api/kasumi-api';
import type { KasumiKdfWorkerRequest, KasumiKdfWorkerResponse } from './kasumi-kdf.worker';
import { readVideoThumbnailCache, writeVideoThumbnailCache } from './kasumi-thumbnail-cache';
import {
  blake3Hash,
  commitObjectPath,
  contentIdentifier,
  deriveMasterKeyFromPassword,
  deriveRemoteLayout,
  packIdentifier,
  parseHeadMarker,
} from './key-derivation';
import { decryptAndVerifyPack, hashesEqual } from './pack-reader';
import {
  FilePurpose,
  KASUMI_CHUNK_SIZE,
  KasumiBridgeError,
  type ChunkedFileEntry,
  type KasumiCommit,
  type KasumiNodeRow,
  type PackedBlobEntry,
  type VerifiedPack,
} from './types';

export type KasumiStorageKind = 'dir' | 'packed' | 'chunked' | 'loose';

export interface KasumiTreeEntry {
  name: string;
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  isDirectory: boolean;
  storageKind: KasumiStorageKind;
  row: KasumiNodeRow;
}

export interface KasumiBreadcrumb {
  name: string;
  path: string;
}

export interface KasumiTransferProgress {
  fileName: string;
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  etaSeconds: number | null;
  completedChunks: number;
  totalChunks: number;
}

export interface ReadFileOptions {
  signal?: AbortSignal;
  onProgress?: (progress: KasumiTransferProgress) => void;
  silent?: boolean;
}

export interface KasumiVaultSessionOptions {
  api?: KasumiApi;
  packCacheLimit?: number;
  chunkConcurrency?: number;
  useWorkerKdf?: boolean;
}

export async function deriveKasumiMasterKeyAsync(
  password: string,
  saltPassword: string,
  useWorker = true,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  if (!useWorker || typeof Worker === 'undefined') {
    return deriveMasterKeyFromPassword(password, saltPassword);
  }

  return new Promise<Uint8Array>((resolve, reject) => {
    const worker = new Worker(new URL('./kasumi-kdf.worker.ts', import.meta.url), {
      type: 'module',
    });

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      cleanup();
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    worker.onmessage = (event: MessageEvent<KasumiKdfWorkerResponse>) => {
      cleanup();
      if (event.data.success && event.data.key) {
        resolve(event.data.key);
      } else {
        reject(
          new KasumiBridgeError(
            'INVALID_KEY',
            event.data.error || 'Não foi possível derivar a chave do cofre.',
          ),
        );
      }
    };

    worker.onerror = () => {
      cleanup();
      reject(new KasumiBridgeError('INVALID_KEY', 'Não foi possível derivar a chave do cofre.'));
    };

    worker.postMessage({ password, saltPassword } satisfies KasumiKdfWorkerRequest);
  });
}

function rowBaseName(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? path : path.slice(idx + 1);
}

function rowParentPath(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? '' : path.slice(0, idx);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
}

export interface KasumiVaultSession {
  readonly config: Ref<KasumiConfigResponse | null>;
  readonly vaults: Ref<KasumiVaultRecord[]>;
  readonly activeVault: Ref<KasumiVaultRecord | null>;
  readonly unlocked: Ref<boolean>;
  readonly loading: Ref<boolean>;
  readonly unlocking: Ref<boolean>;
  readonly error: Ref<string | null>;
  readonly activeCommit: Ref<KasumiCommit | null>;
  readonly currentPath: Ref<string>;
  readonly searchQuery: Ref<string>;
  readonly transferProgress: Ref<KasumiTransferProgress | null>;
  readonly currentEntries: ComputedRef<KasumiTreeEntry[]>;
  readonly allEntries: ComputedRef<KasumiTreeEntry[]>;
  readonly breadcrumbs: ComputedRef<KasumiBreadcrumb[]>;
  loadConfig: () => Promise<KasumiConfigResponse>;
  loadVaults: () => Promise<KasumiVaultRecord[]>;
  linkVault: (folder: string, name?: string, iconColor?: string) => Promise<KasumiVaultRecord>;
  deleteVault: (vaultId: number) => Promise<void>;
  unlockWithPassword: (
    vault: KasumiVaultRecord,
    password: string,
    saltPassword: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  lock: () => void;
  navigateTo: (path: string) => void;
  navigateUp: () => void;
  setSearchQuery: (query: string) => void;
  getFolderEntries: (path: string) => readonly KasumiTreeEntry[];
  readFileBytes: (row: KasumiNodeRow, options?: ReadFileOptions) => Promise<Uint8Array>;
  readFileBlob: (row: KasumiNodeRow, mimeType?: string, options?: ReadFileOptions) => Promise<Blob>;
  getChunkedFileEntry: (hashHex: string) => ChunkedFileEntry | null;
  readCachedThumbnail: (hashHex: string, signal: AbortSignal) => Promise<string | null>;
  cacheThumbnail: (hashHex: string, thumbnail: string) => Promise<void>;
  readVideoPrefix: (row: KasumiNodeRow, signal: AbortSignal) => Promise<Uint8Array>;
  readVideoThumbnailChunk: (
    entry: ChunkedFileEntry,
    index: number,
    signal: AbortSignal,
  ) => Promise<Uint8Array>;
  readFastCdcChunk: (
    entry: ChunkedFileEntry,
    chunkIndex: number,
    signal?: AbortSignal,
  ) => Promise<Uint8Array>;
}

export function createKasumiVaultSession(
  options: KasumiVaultSessionOptions = {},
): KasumiVaultSession {
  const api = options.api ?? kasumiApi;
  const packCacheLimit = Math.max(1, options.packCacheLimit ?? 10);
  const chunkConcurrency = Math.max(1, options.chunkConcurrency ?? 4);
  const useWorkerKdf = options.useWorkerKdf ?? true;

  const config = ref<KasumiConfigResponse | null>(null);
  const vaults = ref<KasumiVaultRecord[]>([]);
  const activeVault = ref<KasumiVaultRecord | null>(null);
  const unlocked = ref(false);
  const loading = ref(false);
  const unlocking = ref(false);
  const error = ref<string | null>(null);
  const activeCommit = ref<KasumiCommit | null>(null);
  const currentPath = ref('');
  const searchQuery = ref('');
  const transferProgress = ref<KasumiTransferProgress | null>(null);
  const treeVersion = ref(0);

  let activeMasterKey: Uint8Array | null = null;
  let activeUnlock: AbortController | null = null;
  let packedByBlobHash = new Map<string, PackedBlobEntry>();
  let chunkedByFileHash = new Map<string, ChunkedFileEntry>();
  let childrenByParent = new Map<string, KasumiTreeEntry[]>();
  let allEntries: KasumiTreeEntry[] = [];
  const packCache = new Map<string, VerifiedPack>();
  const fastCdcChunkCacheLimit = 8;
  const fastCdcChunkCacheByteLimit = 16 * 1024 * 1024;
  const fastCdcChunkCache = new Map<string, Uint8Array>();
  let fastCdcChunkCacheBytes = 0;

  function wipePackCache(): void {
    for (const pack of packCache.values()) {
      pack.plaintext.fill(0);
    }
    packCache.clear();
  }

  function wipeFastCdcChunkCache(): void {
    for (const chunk of fastCdcChunkCache.values()) {
      chunk.fill(0);
    }
    fastCdcChunkCache.clear();
    fastCdcChunkCacheBytes = 0;
  }

  function wipeActiveKey(): void {
    if (activeMasterKey) {
      activeMasterKey.fill(0);
      activeMasterKey = null;
    }
  }

  function lock(): void {
    activeUnlock?.abort();
    wipeActiveKey();
    wipePackCache();
    wipeFastCdcChunkCache();
    packedByBlobHash = new Map();
    chunkedByFileHash = new Map();
    childrenByParent = new Map();
    allEntries = [];
    treeVersion.value += 1;
    activeCommit.value = null;
    activeVault.value = null;
    unlocked.value = false;
    currentPath.value = '';
    searchQuery.value = '';
    transferProgress.value = null;
    error.value = null;
  }

  function indexCommit(commit: KasumiCommit): void {
    const nextPacked = new Map<string, PackedBlobEntry>();
    for (const entry of commit.storage.packedBlobs) {
      nextPacked.set(entry.blobHashHex, entry);
    }

    const nextChunked = new Map<string, ChunkedFileEntry>();
    for (const entry of commit.storage.chunkedFiles) {
      nextChunked.set(entry.fileHashHex, entry);
    }

    const nextChildren = new Map<string, KasumiTreeEntry[]>();
    const nextAll: KasumiTreeEntry[] = [];

    for (const row of commit.tree.rows) {
      if (row.path === '') continue;
      let storageKind: KasumiStorageKind = 'loose';
      if (row.isDirectory) {
        storageKind = 'dir';
      } else if (nextPacked.has(row.hashHex)) {
        storageKind = 'packed';
      } else if (nextChunked.has(row.hashHex)) {
        storageKind = 'chunked';
      }

      const treeEntry: KasumiTreeEntry = {
        name: rowBaseName(row.path),
        path: row.path,
        sizeBytes: Number(row.size),
        mtimeMs: Number(row.mtimeNs / 1_000_000n),
        isDirectory: row.isDirectory,
        storageKind,
        row,
      };
      nextAll.push(treeEntry);

      const parent = rowParentPath(row.path);
      const bucket = nextChildren.get(parent);
      if (bucket) {
        bucket.push(treeEntry);
      } else {
        nextChildren.set(parent, [treeEntry]);
      }
    }

    const sorter = (a: KasumiTreeEntry, b: KasumiTreeEntry) => {
      if (a.isDirectory !== b.isDirectory) {
        return a.isDirectory ? -1 : 1;
      }
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    };

    for (const list of nextChildren.values()) {
      list.sort(sorter);
    }
    nextAll.sort(sorter);

    packedByBlobHash = nextPacked;
    chunkedByFileHash = nextChunked;
    childrenByParent = nextChildren;
    allEntries = nextAll;
    treeVersion.value += 1;
  }

  async function openVaultWithKey(
    vault: KasumiVaultRecord,
    masterKey: Uint8Array,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const layout = deriveRemoteLayout(masterKey);
    const missingSnapshot =
      'Nenhum snapshot do Kasumi foi encontrado. Confira a pasta vinculada, a sincronização, a frase e o salt do cofre.';
    const headEntries = await api
      .listObjects(vault.id, layout.headsPrefix, signal)
      .catch((cause: unknown) => {
        if (cause instanceof ApiError && cause.status === 404) throw new Error(missingSnapshot);
        throw cause;
      });
    signal.throwIfAborted();
    const refs = headEntries
      .filter((entry) => !entry.is_folder)
      .map((entry) => parseHeadMarker(layout, entry.path))
      .filter((refItem): refItem is NonNullable<typeof refItem> => refItem !== null);

    if (refs.length === 0) {
      throw new Error(missingSnapshot);
    }

    let bestCommit: KasumiCommit | null = null;
    const commitConcurrency = 3;
    for (let offset = 0; offset < refs.length; offset += commitConcurrency) {
      const candidates = await Promise.allSettled(
        refs.slice(offset, offset + commitConcurrency).map(async (refItem) => {
          const encryptedCommit = await api.fetchObjectBytes(
            vault.id,
            commitObjectPath(layout, refItem),
            signal,
          );
          signal.throwIfAborted();
          return decryptAndParseCommit(encryptedCommit, masterKey, refItem.commitId);
        }),
      );
      for (const candidate of candidates) {
        if (candidate.status === 'rejected') throw candidate.reason;
        const parsed = candidate.value;
        if (
          !bestCommit ||
          parsed.height > bestCommit.height ||
          (parsed.height === bestCommit.height && parsed.createdAtSec > bestCommit.createdAtSec)
        ) {
          bestCommit = parsed;
        }
      }
    }

    if (!bestCommit) {
      throw new Error('Não foi possível decifrar nenhum commit HEAD.');
    }

    signal.throwIfAborted();
    wipeActiveKey();
    wipePackCache();
    wipeFastCdcChunkCache();
    activeMasterKey = new Uint8Array(masterKey);

    activeVault.value = vault;
    activeCommit.value = bestCommit;
    indexCommit(bestCommit);
    currentPath.value = '';
    searchQuery.value = '';
    unlocked.value = true;
    void api.listObjects(vault.id, '').catch(() => undefined);
  }

  async function unlockWithPassword(
    vault: KasumiVaultRecord,
    password: string,
    saltPassword: string,
    callerSignal?: AbortSignal,
  ): Promise<void> {
    callerSignal?.throwIfAborted();
    activeUnlock?.abort();
    const controller = new AbortController();
    activeUnlock = controller;
    const abort = () => controller.abort();
    callerSignal?.addEventListener('abort', abort, { once: true });
    const { signal } = controller;
    let key: Uint8Array | undefined;
    unlocking.value = true;
    error.value = null;
    try {
      key = await deriveKasumiMasterKeyAsync(password, saltPassword, useWorkerKdf, signal);
      await openVaultWithKey(vault, key, signal);
    } catch (err: unknown) {
      if (!signal.aborted) error.value = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      key?.fill(0);
      callerSignal?.removeEventListener('abort', abort);
      if (activeUnlock === controller) {
        activeUnlock = null;
        unlocking.value = false;
      }
    }
  }

  async function loadConfig(): Promise<KasumiConfigResponse> {
    const res = await api.getConfig();
    config.value = res;
    return res;
  }

  async function loadVaults(): Promise<KasumiVaultRecord[]> {
    loading.value = true;
    error.value = null;
    try {
      const list = await api.listVaults();
      vaults.value = list;
      return list;
    } catch (err: unknown) {
      error.value = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function linkVault(
    folder: string,
    name?: string,
    iconColor?: string,
  ): Promise<KasumiVaultRecord> {
    const trimmedColor = iconColor?.trim();
    const created = trimmedColor
      ? await api.linkVault(folder, name, trimmedColor)
      : await api.linkVault(folder, name);
    vaults.value = [...vaults.value, created];
    return created;
  }

  async function deleteVault(vaultId: number): Promise<void> {
    await api.deleteVault(vaultId);
    vaults.value = vaults.value.filter((v) => v.id !== vaultId);
    if (activeVault.value?.id === vaultId) {
      lock();
    }
  }

  function navigateTo(path: string): void {
    currentPath.value = path;
  }

  function navigateUp(): void {
    if (currentPath.value === '') return;
    currentPath.value = rowParentPath(currentPath.value);
  }

  function setSearchQuery(query: string): void {
    searchQuery.value = query;
  }

  function getCachedPack(packHashHex: string): VerifiedPack | null {
    const found = packCache.get(packHashHex);
    if (!found) return null;
    packCache.delete(packHashHex);
    packCache.set(packHashHex, found);
    return found;
  }

  function storeCachedPack(packHashHex: string, pack: VerifiedPack): void {
    if (packCache.has(packHashHex)) {
      packCache.delete(packHashHex);
    } else if (packCache.size >= packCacheLimit) {
      const oldestKey = packCache.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = packCache.get(oldestKey);
        oldest?.plaintext.fill(0);
        packCache.delete(oldestKey);
      }
    }
    packCache.set(packHashHex, pack);
  }

  function emitProgress(
    progress: KasumiTransferProgress,
    onProgress?: (p: KasumiTransferProgress) => void,
    silent = false,
  ): void {
    if (!silent) {
      transferProgress.value = progress;
    }
    onProgress?.(progress);
  }

  async function readFileBytes(
    row: KasumiNodeRow,
    readOptions: ReadFileOptions = {},
  ): Promise<Uint8Array> {
    if (!activeMasterKey || !activeVault.value || !activeCommit.value) {
      throw new KasumiBridgeError('INVALID_KEY', 'Kasumi vault is locked.');
    }
    if (row.isDirectory) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'Cannot read directory bytes.');
    }
    throwIfAborted(readOptions.signal);

    const masterKey = activeMasterKey;
    const vaultId = activeVault.value.id;
    const fileName = rowBaseName(row.path);
    const totalBytes = Number(row.size);
    const startedAt = Date.now();

    const packedEntry = packedByBlobHash.get(row.hashHex);
    if (packedEntry) {
      let verified = getCachedPack(packedEntry.packHashHex);
      if (!verified) {
        const packPath = packIdentifier(masterKey, packedEntry.packHash);
        const encryptedPack = await api.fetchObjectBytes(vaultId, packPath, readOptions.signal);
        throwIfAborted(readOptions.signal);
        if (activeMasterKey !== masterKey) throw new DOMException('Vault changed', 'AbortError');
        verified = await decryptAndVerifyPack(encryptedPack, masterKey, packedEntry.packHash);
        if (readOptions.signal?.aborted || activeMasterKey !== masterKey) {
          verified.plaintext.fill(0);
          throw new DOMException('Pack read cancelled', 'AbortError');
        }
        storeCachedPack(packedEntry.packHashHex, verified);
      }

      const memberBytes = verified.getMemberBytes(row.hashHex);
      if (!memberBytes) {
        throw new KasumiBridgeError(
          'HASH_MISMATCH',
          `Member ${row.hashHex} missing inside KPAK ${packedEntry.packHashHex}.`,
        );
      }

      const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
      emitProgress(
        {
          fileName,
          loadedBytes: totalBytes,
          totalBytes,
          percent: 100,
          speedBytesPerSec: totalBytes / elapsedSec,
          etaSeconds: 0,
          completedChunks: 1,
          totalChunks: 1,
        },
        readOptions.onProgress,
        readOptions.silent,
      );
      return new Uint8Array(memberBytes);
    }

    const chunkedEntry = chunkedByFileHash.get(row.hashHex);
    if (chunkedEntry) {
      const chunks = chunkedEntry.chunks;
      const totalChunks = chunks.length;
      const output = new Uint8Array(Number(chunkedEntry.fileSize));
      const offsets: number[] = new Array(totalChunks);
      let cursor = 0;
      for (let i = 0; i < totalChunks; i += 1) {
        offsets[i] = cursor;
        cursor += chunks[i]!.size;
      }

      let nextIndex = 0;
      let loadedBytes = 0;
      let completedChunks = 0;

      emitProgress(
        {
          fileName,
          loadedBytes: 0,
          totalBytes: output.length,
          percent: 0,
          speedBytesPerSec: 0,
          etaSeconds: null,
          completedChunks: 0,
          totalChunks,
        },
        readOptions.onProgress,
        readOptions.silent,
      );

      const worker = async () => {
        while (true) {
          throwIfAborted(readOptions.signal);
          const idx = nextIndex;
          nextIndex += 1;
          if (idx >= totalChunks) break;

          const slice = chunks[idx]!;
          const chunkPath = contentIdentifier(masterKey, slice.hash);
          const encryptedChunk = await api.fetchObjectBytes(vaultId, chunkPath, readOptions.signal);
          const plainChunk = await decryptKasumiBytes(
            encryptedChunk,
            masterKey,
            FilePurpose.Content,
          );

          if (
            plainChunk.length !== slice.size ||
            !hashesEqual(blake3Hash(plainChunk), slice.hash)
          ) {
            throw new KasumiBridgeError('HASH_MISMATCH', `FastCDC chunk ${idx} hash mismatch.`);
          }

          output.set(plainChunk, offsets[idx]!);
          completedChunks += 1;
          loadedBytes += slice.size;

          const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
          const speed = loadedBytes / elapsedSec;
          const remaining = output.length - loadedBytes;
          emitProgress(
            {
              fileName,
              loadedBytes,
              totalBytes: output.length,
              percent: output.length > 0 ? Math.min(100, (loadedBytes / output.length) * 100) : 100,
              speedBytesPerSec: speed,
              etaSeconds: speed > 0 ? remaining / speed : null,
              completedChunks,
              totalChunks,
            },
            readOptions.onProgress,
            readOptions.silent,
          );
        }
      };

      const workerCount = Math.min(chunkConcurrency, totalChunks);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      if (!hashesEqual(blake3Hash(output), row.hash)) {
        throw new KasumiBridgeError('HASH_MISMATCH', 'Reassembled FastCDC file BLAKE3 mismatch.');
      }
      return output;
    }

    // Loose content object (256 KiB - 8 MiB)
    const contentPath = contentIdentifier(masterKey, row.hash);
    const encrypted = await api.fetchObjectBytes(vaultId, contentPath, readOptions.signal);
    const plaintext = await decryptKasumiBytes(encrypted, masterKey, FilePurpose.Content);
    if (BigInt(plaintext.length) !== row.size || !hashesEqual(blake3Hash(plaintext), row.hash)) {
      throw new KasumiBridgeError('HASH_MISMATCH', 'Loose object BLAKE3 mismatch.');
    }

    const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
    emitProgress(
      {
        fileName,
        loadedBytes: totalBytes,
        totalBytes,
        percent: 100,
        speedBytesPerSec: totalBytes / elapsedSec,
        etaSeconds: 0,
        completedChunks: 1,
        totalChunks: 1,
      },
      readOptions.onProgress,
      readOptions.silent,
    );
    return plaintext;
  }

  async function readFileBlob(
    row: KasumiNodeRow,
    mimeType = 'application/octet-stream',
    readOptions: ReadFileOptions = {},
  ): Promise<Blob> {
    const bytes = await readFileBytes(row, readOptions);
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    return new Blob([copy.buffer], { type: mimeType });
  }

  function getChunkedFileEntry(hashHex: string): ChunkedFileEntry | null {
    return chunkedByFileHash.get(hashHex) ?? null;
  }

  async function readCachedThumbnail(hashHex: string, signal: AbortSignal): Promise<string | null> {
    const masterKey = activeMasterKey;
    const vault = activeVault.value;
    if (!masterKey || !vault || signal.aborted) return null;
    return readVideoThumbnailCache(
      masterKey,
      vault,
      hashHex,
      () => !signal.aborted && activeMasterKey === masterKey,
    );
  }

  async function cacheThumbnail(hashHex: string, thumbnail: string): Promise<void> {
    const masterKey = activeMasterKey;
    const vault = activeVault.value;
    if (!masterKey || !vault) return;
    await writeVideoThumbnailCache(
      masterKey,
      vault,
      hashHex,
      thumbnail,
      () => activeMasterKey === masterKey,
    );
  }

  async function readVideoPrefix(row: KasumiNodeRow, signal: AbortSignal): Promise<Uint8Array> {
    if (!activeMasterKey || !activeVault.value) {
      throw new KasumiBridgeError('INVALID_KEY', 'Cofre Kasumi está bloqueado.');
    }
    throwIfAborted(signal);
    if (packedByBlobHash.has(row.hashHex) || row.size === 0n) return new Uint8Array(0);

    const masterKey = activeMasterKey;
    const vaultId = activeVault.value.id;
    const chunk = getChunkedFileEntry(row.hashHex)?.chunks[0];
    const cached = chunk && fastCdcChunkCache.get(`${row.hashHex}:0`);
    if (cached) return cached.slice(0, KASUMI_CHUNK_SIZE);

    const hash = chunk?.hash ?? row.hash;
    const objectSize = chunk ? BigInt(chunk.size) : row.size;
    const encrypted = await api.fetchObjectPrefix(
      vaultId,
      contentIdentifier(masterKey, hash),
      signal,
    );
    throwIfAborted(signal);
    if (activeMasterKey !== masterKey) throw new DOMException('Vault changed', 'AbortError');
    // A partial object is authenticated block by block. Keep it out of the playback cache,
    // which holds complete chunks verified against their content hashes.
    const prefix = await decryptKasumiFirstBlock(encrypted, masterKey, objectSize);
    if (signal.aborted || activeMasterKey !== masterKey) {
      prefix.fill(0);
      throw new DOMException('Preview cancelled', 'AbortError');
    }
    if (BigInt(prefix.length) === objectSize && !hashesEqual(blake3Hash(prefix), hash)) {
      prefix.fill(0);
      throw new KasumiBridgeError('HASH_MISMATCH', 'Video preview object BLAKE3 mismatch.');
    }
    return prefix;
  }

  async function readFastCdcChunk(
    entry: ChunkedFileEntry,
    chunkIndex: number,
    signal?: AbortSignal,
    cacheResult = true,
  ): Promise<Uint8Array> {
    if (!activeMasterKey || !activeVault.value) {
      throw new KasumiBridgeError('INVALID_KEY', 'Cofre Kasumi está bloqueado.');
    }
    if (chunkIndex < 0 || chunkIndex >= entry.chunks.length) {
      throw new RangeError(`Indice de chunk FastCDC invalido: ${chunkIndex}`);
    }
    throwIfAborted(signal);

    const cacheKey = `${entry.fileHashHex}:${chunkIndex}`;
    const cached = fastCdcChunkCache.get(cacheKey);
    if (cached) {
      if (cacheResult) {
        fastCdcChunkCache.delete(cacheKey);
        fastCdcChunkCache.set(cacheKey, cached);
      }
      return new Uint8Array(cached);
    }

    const masterKey = activeMasterKey;
    const vaultId = activeVault.value.id;
    const slice = entry.chunks[chunkIndex]!;
    const chunkPath = contentIdentifier(masterKey, slice.hash);
    const encryptedChunk = await api.fetchObjectBytes(vaultId, chunkPath, signal);
    throwIfAborted(signal);
    if (activeMasterKey !== masterKey) throw new DOMException('Vault changed', 'AbortError');
    const plainChunk = await decryptKasumiBytes(encryptedChunk, masterKey, FilePurpose.Content);
    if (signal?.aborted || activeMasterKey !== masterKey) {
      plainChunk.fill(0);
      throw new DOMException('Chunk read cancelled', 'AbortError');
    }

    if (plainChunk.length !== slice.size || !hashesEqual(blake3Hash(plainChunk), slice.hash)) {
      throw new KasumiBridgeError('HASH_MISMATCH', `FastCDC chunk ${chunkIndex} hash mismatch.`);
    }

    if (
      !cacheResult ||
      plainChunk.byteLength > fastCdcChunkCacheByteLimit ||
      fastCdcChunkCache.has(cacheKey)
    ) {
      return plainChunk;
    }
    while (
      fastCdcChunkCache.size >= fastCdcChunkCacheLimit ||
      fastCdcChunkCacheBytes + plainChunk.byteLength > fastCdcChunkCacheByteLimit
    ) {
      const first = fastCdcChunkCache.entries().next();
      if (first.done) break;
      const [oldestKey, evicted] = first.value;
      fastCdcChunkCacheBytes -= evicted.byteLength;
      evicted.fill(0);
      fastCdcChunkCache.delete(oldestKey);
    }
    fastCdcChunkCache.set(cacheKey, new Uint8Array(plainChunk));
    fastCdcChunkCacheBytes += plainChunk.byteLength;
    return plainChunk;
  }

  async function readVideoThumbnailChunk(
    entry: ChunkedFileEntry,
    index: number,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    const deadline = withDeadlineSignal(signal, 10_000);
    try {
      return await readFastCdcChunk(entry, index, deadline.signal, false);
    } finally {
      deadline.cleanup();
    }
  }

  function getFolderEntries(path: string): KasumiTreeEntry[] {
    void treeVersion.value;
    return unlocked.value ? (childrenByParent.get(path) ?? []) : [];
  }

  const currentEntries = computed<KasumiTreeEntry[]>(() => {
    void treeVersion.value;
    if (!unlocked.value) return [];
    const q = normalizeSearchText(searchQuery.value.trim());
    if (q !== '') {
      return allEntries.filter(
        (entry) =>
          normalizeSearchText(entry.name).includes(q) ||
          normalizeSearchText(entry.path).includes(q),
      );
    }
    return getFolderEntries(currentPath.value);
  });

  const allEntriesRef = computed<KasumiTreeEntry[]>(() => {
    void treeVersion.value;
    if (!unlocked.value) return [];
    return allEntries;
  });

  const breadcrumbs = computed<KasumiBreadcrumb[]>(() => {
    const list: KasumiBreadcrumb[] = [
      { name: activeVault.value?.name || 'Kasumi Vault', path: '' },
    ];
    if (currentPath.value === '') {
      return list;
    }
    const parts = currentPath.value.split('/');
    let acc = '';
    for (const part of parts) {
      acc = acc === '' ? part : `${acc}/${part}`;
      list.push({ name: part, path: acc });
    }
    return list;
  });

  return {
    config,
    vaults,
    activeVault,
    unlocked,
    loading,
    unlocking,
    error,
    activeCommit,
    currentPath,
    searchQuery,
    transferProgress,
    currentEntries,
    allEntries: allEntriesRef,
    breadcrumbs,
    loadConfig,
    loadVaults,
    linkVault,
    deleteVault,
    unlockWithPassword,
    lock,
    navigateTo,
    navigateUp,
    setSearchQuery,
    getFolderEntries,
    readFileBytes,
    readFileBlob,
    getChunkedFileEntry,
    readCachedThumbnail,
    cacheThumbnail,
    readVideoPrefix,
    readVideoThumbnailChunk,
    readFastCdcChunk,
  };
}

export const kasumiVaultSession = createKasumiVaultSession();
