import * as cipherCache from './cipher-cache';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/shared/api/api-client';
import {
  CommitOriginOperation,
  FilePurpose,
  KASU_TREE_MAGIC,
  KCOM_FORMAT_VERSION,
  KCOM_MAGIC,
  KPAK_ENTRY_SIZE,
  KPAK_HEADER_SIZE,
  KPAK_MAGIC,
  KPAK_VERSION,
  KasumiBridgeError,
} from './types';
import { encryptKasumiBytes } from './file-crypto';
import * as keyDerivation from './key-derivation';
import { compareHashes, computePackHash } from './pack-reader';
import type {
  KasumiApi,
  KasumiRemoteEntry,
  KasumiVaultRecord,
} from '@/entities/kasumi/api/kasumi-api';
import { createKasumiVaultSession, type KasumiTransferProgress } from './kasumi-vault-state';

const {
  blake3Hash,
  bytesToHex,
  commitIdentifier,
  commitObjectPath,
  contentIdentifier,
  decodeMasterKeyHex,
  deriveRemoteLayout,
  packIdentifier,
} = keyDerivation;

const MASTER_KEY_HEX = '00112233445566778899aabbccddeeff0123456789abcdef0011223344556677';
const MASTER_KEY = decodeMasterKeyHex(MASTER_KEY_HEX);
const PHRASE = 'frase de teste do cofre';
const SALT = 'salt de teste do cofre';

beforeEach(() => {
  vi.spyOn(keyDerivation, 'deriveMasterKeyFromPassword').mockImplementation(() =>
    MASTER_KEY.slice(),
  );
});
afterEach(() => vi.restoreAllMocks());

class WireWriter {
  private parts: Uint8Array[] = [];
  writeBytes(bytes: Uint8Array): void {
    this.parts.push(bytes);
  }
  writeU8(v: number): void {
    this.parts.push(new Uint8Array([v & 0xff]));
  }
  writeU32(v: number): void {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, true);
    this.parts.push(b);
  }
  writeU64(v: bigint): void {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, v, true);
    this.parts.push(b);
  }
  writeI64(v: bigint): void {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, v, true);
    this.parts.push(b);
  }
  writeString(s: string): void {
    const raw = new TextEncoder().encode(s);
    this.writeU32(raw.length);
    this.writeBytes(raw);
  }
  finish(): Uint8Array {
    const total = this.parts.reduce((acc, p) => acc + p.length, 0);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of this.parts) {
      out.set(p, pos);
      pos += p.length;
    }
    return out;
  }
}

interface TreeNode {
  name: string;
  hash: Uint8Array;
  size: bigint;
  isDirectory: boolean;
  children?: TreeNode[];
}

function encodeTree(root: TreeNode, height: bigint): Uint8Array {
  const w = new WireWriter();
  w.writeBytes(KASU_TREE_MAGIC);
  w.writeU64(height);
  const emit = (node: TreeNode) => {
    w.writeString(node.name);
    w.writeBytes(node.hash);
    w.writeU64(node.size);
    w.writeI64(1_700_000_000_000_000_000n);
    w.writeU8(node.isDirectory ? 1 : 0);
    const children = node.children ?? [];
    w.writeU32(children.length);
    for (const child of children) emit(child);
  };
  emit(root);
  return w.finish();
}

function buildPackPlaintext(items: Uint8Array[]): {
  plaintext: Uint8Array;
  packHash: Uint8Array;
} {
  const entries = items
    .map((bytes) => ({ bytes, hash: blake3Hash(bytes) }))
    .sort((a, b) => compareHashes(a.hash, b.hash));

  const packHash = computePackHash(
    entries.map((e) => ({ hash: e.hash, hashHex: bytesToHex(e.hash), size: e.bytes.length })),
  );

  const dataOffset = KPAK_HEADER_SIZE + entries.length * KPAK_ENTRY_SIZE;
  const payloadSize = entries.reduce((acc, e) => acc + e.bytes.length, 0);
  const plaintext = new Uint8Array(dataOffset + payloadSize);
  const view = new DataView(plaintext.buffer);
  plaintext.set(KPAK_MAGIC, 0);
  plaintext[4] = KPAK_VERSION;
  view.setUint32(5, entries.length, true);

  let cursor = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const off = KPAK_HEADER_SIZE + i * KPAK_ENTRY_SIZE;
    plaintext.set(entry.hash, off);
    view.setUint32(off + 32, cursor, true);
    view.setUint32(off + 36, entry.bytes.length, true);
    plaintext.set(entry.bytes, dataOffset + cursor);
    cursor += entry.bytes.length;
  }

  return { plaintext, packHash };
}

function encodeCommit(params: {
  height: bigint;
  createdAtSec: bigint;
  tree: TreeNode;
  packedBlobs: Array<{ blobHash: Uint8Array; size: bigint; packHash: Uint8Array }>;
  chunkedFiles: Array<{
    fileHash: Uint8Array;
    fileSize: bigint;
    chunks: Array<{ hash: Uint8Array; size: number }>;
  }>;
}): Uint8Array {
  const treeBytes = encodeTree(params.tree, params.height);
  const w = new WireWriter();
  w.writeBytes(KCOM_MAGIC);
  w.writeU8(KCOM_FORMAT_VERSION);
  w.writeU64(params.height);
  w.writeI64(params.createdAtSec);
  w.writeU32(0); // 0 parents
  w.writeU64(BigInt(treeBytes.length));
  w.writeBytes(treeBytes);

  const sortedPacked = [...params.packedBlobs].sort((a, b) =>
    compareHashes(a.blobHash, b.blobHash),
  );
  w.writeU32(sortedPacked.length);
  for (const p of sortedPacked) {
    w.writeBytes(p.blobHash);
    w.writeU64(p.size);
    w.writeBytes(p.packHash);
  }

  const sortedChunked = [...params.chunkedFiles].sort((a, b) =>
    compareHashes(a.fileHash, b.fileHash),
  );
  w.writeU32(sortedChunked.length);
  for (const cf of sortedChunked) {
    w.writeBytes(cf.fileHash);
    w.writeU64(cf.fileSize);
    w.writeU32(cf.chunks.length);
    for (const c of cf.chunks) {
      w.writeBytes(c.hash);
      w.writeU32(c.size);
    }
  }

  w.writeU8(CommitOriginOperation.Sync);
  w.writeBytes(new Uint8Array(16).fill(0x22));
  w.writeString('test-box');
  return w.finish();
}

async function buildMockVaultFixture() {
  const layout = deriveRemoteLayout(MASTER_KEY);
  const objects = new Map<string, Uint8Array>();

  const smallA = new Uint8Array([10, 20, 30, 40, 50]);
  const smallB = new Uint8Array([60, 70, 80, 90]);
  const smallAHash = blake3Hash(smallA);
  const smallBHash = blake3Hash(smallB);
  const pack = buildPackPlaintext([smallA, smallB]);
  const packId = packIdentifier(MASTER_KEY, pack.packHash);
  objects.set(packId, await encryptKasumiBytes(pack.plaintext, MASTER_KEY, FilePurpose.Pack));

  const looseData = new Uint8Array(128).fill(0x42);
  const looseHash = blake3Hash(looseData);
  const looseId = contentIdentifier(MASTER_KEY, looseHash);
  objects.set(looseId, await encryptKasumiBytes(looseData, MASTER_KEY, FilePurpose.Content));

  const chunk1 = new Uint8Array(64).fill(0x11);
  const chunk2 = new Uint8Array(64).fill(0x22);
  const chunk3 = new Uint8Array(32).fill(0x33);
  const fullBig = new Uint8Array(chunk1.length + chunk2.length + chunk3.length);
  fullBig.set(chunk1, 0);
  fullBig.set(chunk2, chunk1.length);
  fullBig.set(chunk3, chunk1.length + chunk2.length);
  const bigHash = blake3Hash(fullBig);

  const c1Hash = blake3Hash(chunk1);
  const c2Hash = blake3Hash(chunk2);
  const c3Hash = blake3Hash(chunk3);
  const c1Id = contentIdentifier(MASTER_KEY, c1Hash);
  const c2Id = contentIdentifier(MASTER_KEY, c2Hash);
  const c3Id = contentIdentifier(MASTER_KEY, c3Hash);
  objects.set(c1Id, await encryptKasumiBytes(chunk1, MASTER_KEY, FilePurpose.Content));
  objects.set(c2Id, await encryptKasumiBytes(chunk2, MASTER_KEY, FilePurpose.Content));
  objects.set(c3Id, await encryptKasumiBytes(chunk3, MASTER_KEY, FilePurpose.Content));

  // Older commit (height = 1) with empty root
  const oldRaw = encodeCommit({
    height: 1n,
    createdAtSec: 100n,
    tree: { name: '', hash: new Uint8Array(32).fill(1), size: 0n, isDirectory: true },
    packedBlobs: [],
    chunkedFiles: [],
  });
  const oldId = commitIdentifier(MASTER_KEY, oldRaw);
  const oldCipherHex = '11'.repeat(32);
  objects.set(
    commitObjectPath(layout, { commitId: oldId, ciphertextId: oldCipherHex }),
    await encryptKasumiBytes(oldRaw, MASTER_KEY, FilePurpose.History),
  );

  // Latest commit (height = 2) with folders + all 3 storage types
  const newRaw = encodeCommit({
    height: 2n,
    createdAtSec: 200n,
    tree: {
      name: '',
      hash: new Uint8Array(32).fill(2),
      size: BigInt(smallA.length + smallB.length + looseData.length + fullBig.length),
      isDirectory: true,
      children: [
        {
          name: 'configs',
          hash: new Uint8Array(32).fill(3),
          size: BigInt(smallA.length + smallB.length),
          isDirectory: true,
          children: [
            { name: 'a.bin', hash: smallAHash, size: BigInt(smallA.length), isDirectory: false },
            { name: 'b.bin', hash: smallBHash, size: BigInt(smallB.length), isDirectory: false },
          ],
        },
        { name: 'loose.bin', hash: looseHash, size: BigInt(looseData.length), isDirectory: false },
        { name: 'big.bin', hash: bigHash, size: BigInt(fullBig.length), isDirectory: false },
      ],
    },
    packedBlobs: [
      { blobHash: smallAHash, size: BigInt(smallA.length), packHash: pack.packHash },
      { blobHash: smallBHash, size: BigInt(smallB.length), packHash: pack.packHash },
    ],
    chunkedFiles: [
      {
        fileHash: bigHash,
        fileSize: BigInt(fullBig.length),
        chunks: [
          { hash: c1Hash, size: chunk1.length },
          { hash: c2Hash, size: chunk2.length },
          { hash: c3Hash, size: chunk3.length },
        ],
      },
    ],
  });
  const newId = commitIdentifier(MASTER_KEY, newRaw);
  const newCipherHex = '22'.repeat(32);
  objects.set(
    commitObjectPath(layout, { commitId: newId, ciphertextId: newCipherHex }),
    await encryptKasumiBytes(newRaw, MASTER_KEY, FilePurpose.History),
  );

  const headEntries: KasumiRemoteEntry[] = [
    {
      name: `${oldId}-${oldCipherHex}`,
      path: `${layout.headsPrefix}${oldId}-${oldCipherHex}`,
      size_bytes: 0,
      is_folder: false,
    },
    {
      name: `${newId}-${newCipherHex}`,
      path: `${layout.headsPrefix}${newId}-${newCipherHex}`,
      size_bytes: 0,
      is_folder: false,
    },
  ];

  const fetchedPaths: string[] = [];
  const vault: KasumiVaultRecord = {
    id: 7,
    name: 'My Kasumi Vault',
    root_folder_id: '1AbCDefGhIjkLmNoPqRsTuVwXyZ123456',
    created_at: '2026-11-24T00:00:00Z',
  };

  const api: KasumiApi = {
    async getConfig() {
      return { enabled: true, configured: true, service_account_email: 'sa@test.iam' };
    },
    async listVaults() {
      return [vault];
    },
    async linkVault() {
      return vault;
    },
    async deleteVault() {},
    async warmObjects() {},
    async listObjects(_vaultId, prefix = '') {
      if (prefix === layout.headsPrefix) return headEntries;
      return [];
    },
    async fetchObjectBytes(_vaultId, path) {
      fetchedPaths.push(path);
      const found = objects.get(path);
      if (!found) throw new Error(`Missing mock object: ${path}`);
      return new Uint8Array(found);
    },
    async fetchObjectPrefix(_vaultId, path) {
      fetchedPaths.push(path);
      const found = objects.get(path);
      if (!found) throw new Error(`Missing mock object: ${path}`);
      return new Uint8Array(found);
    },
  };

  return {
    api,
    vault,
    objects,
    fetchedPaths,
    packId,
    c1Id,
    c2Id,
    expected: { smallA, smallB, looseData, fullBig },
  };
}

describe('kasumi-bridge kasumi-vault-state', () => {
  it('discards a delayed snapshot after cancellation and can unlock again', async () => {
    const { api, vault } = await buildMockVaultFixture();
    const list = api.listObjects.bind(api);
    let releaseList!: () => void;
    const delayed = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    const listSpy = vi.spyOn(api, 'listObjects').mockImplementationOnce(async (...args) => {
      await delayed;
      return list(...args);
    });
    const session = createKasumiVaultSession({ api, useWorkerKdf: false });
    const controller = new AbortController();
    const cancelled = session.unlockWithPassword(vault, PHRASE, SALT, controller.signal);
    const rejected = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(listSpy).toHaveBeenCalledTimes(1));
    controller.abort();
    expect(listSpy.mock.calls[0]![2]?.aborted).toBe(true);
    releaseList();
    await rejected;
    expect(session.unlocked.value).toBe(false);
    expect(session.activeCommit.value).toBeNull();
    expect(session.error.value).toBeNull();

    await session.unlockWithPassword(vault, PHRASE, SALT);
    expect(session.unlocked.value).toBe(true);
  });

  it('describes an absent snapshot without calling a missing prefix a missing vault', async () => {
    const { api, vault } = await buildMockVaultFixture();
    vi.spyOn(api, 'listObjects').mockRejectedValueOnce(
      new ApiError(404, { error: 'Prefixo ausente' }),
    );
    const session = createKasumiVaultSession({ api, useWorkerKdf: false });
    await expect(session.unlockWithPassword(vault, PHRASE, SALT)).rejects.toThrow(
      'Nenhum snapshot do Kasumi foi encontrado',
    );
    expect(session.unlocked.value).toBe(false);
  });

  it('unlocks highest-height HEAD commit, navigates tree, and caches KPAK packs via LRU', async () => {
    const fixture = await buildMockVaultFixture();
    const warm = vi.spyOn(fixture.api, 'warmObjects');
    const list = vi.spyOn(fixture.api, 'listObjects');
    const session = createKasumiVaultSession({
      api: fixture.api,
      useWorkerKdf: false,
      chunkConcurrency: 4,
    });

    // Regression check: reading currentEntries while locked must not freeze it at []
    expect(session.currentEntries.value).toEqual([]);

    await session.unlockWithPassword(fixture.vault, PHRASE, SALT);
    expect(session.unlocked.value).toBe(true);
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0]![1]).toBeTruthy();
    expect(warm.mock.calls[0]![1].objects).toEqual(
      expect.arrayContaining([fixture.packId, fixture.c1Id]),
    );
    expect(warm.mock.calls[0]![1].objects.every((id) => /^[a-f0-9]{64}$/.test(id))).toBe(true);
    expect(session.activeCommit.value?.height).toBe(2n);
    expect(session.currentEntries.value.map((e) => e.name)).toEqual([
      'configs',
      'big.bin',
      'loose.bin',
    ]);
    expect(session.currentEntries.value.map((e) => e.storageKind)).toEqual([
      'dir',
      'chunked',
      'loose',
    ]);

    // A scroll jump replaces the initial window. A second event inside
    // the debounce interval must replace the first hint rather than queue it.
    const [folder, big, loose] = session.currentEntries.value;
    vi.useFakeTimers();
    try {
      session.warmWindow([big!]);
      session.warmWindow([loose!]);
      await vi.advanceTimersByTimeAsync(101);
      expect(warm).toHaveBeenCalledTimes(2);
      expect(warm.mock.calls.at(-1)![1].objects).toEqual([
        contentIdentifier(MASTER_KEY, loose!.row.hash),
      ]);
      session.warmWindow([folder!]);
    } finally {
      vi.useRealTimers();
    }

    // Navigate into configs folder
    session.navigateTo('configs');
    expect(warm.mock.calls[2]![1].objects).toEqual([fixture.packId]);
    expect(session.breadcrumbs.value.map((b) => b.name)).toEqual(['My Kasumi Vault', 'configs']);
    expect(session.currentEntries.value.map((e) => e.name)).toEqual(['a.bin', 'b.bin']);
    expect(session.currentEntries.value.map((e) => e.storageKind)).toEqual(['packed', 'packed']);

    // Reading two files from the same KPAK pack should fetch the pack only ONCE
    fixture.fetchedPaths.length = 0;
    const rowA = session.currentEntries.value[0]!.row;
    const rowB = session.currentEntries.value[1]!.row;
    const bytesA = await session.readFileBytes(rowA);
    const bytesB = await session.readFileBytes(rowB);
    expect(bytesA).toEqual(fixture.expected.smallA);
    expect(bytesB).toEqual(fixture.expected.smallB);
    expect(fixture.fetchedPaths).toEqual([fixture.packId]);

    // Search filters across entire tree
    session.setSearchQuery('loose');
    expect(session.currentEntries.value.map((e) => e.path)).toEqual(['loose.bin']);
    session.setSearchQuery('');
    session.navigateUp();
    expect(session.currentPath.value).toBe('');

    session.lock();
    expect(warm.mock.calls.at(-1)![1]).toMatchObject({ objects: [], sequence: 5 });
    expect(session.unlocked.value).toBe(false);
    expect(session.currentEntries.value).toEqual([]);
    await expect(session.readFileBytes(rowA)).rejects.toMatchObject({ code: 'INVALID_KEY' });
  });

  it('downloads loose objects and parallel FastCDC multi-chunk files with progress & BLAKE3 checks', async () => {
    const fixture = await buildMockVaultFixture();
    const session = createKasumiVaultSession({
      api: fixture.api,
      useWorkerKdf: false,
      chunkConcurrency: 4,
    });

    await session.unlockWithPassword(fixture.vault, PHRASE, SALT);
    const looseRow = session.currentEntries.value.find((e) => e.name === 'loose.bin')!.row;
    const bigRow = session.currentEntries.value.find((e) => e.name === 'big.bin')!.row;

    const looseBytes = await session.readFileBytes(looseRow);
    expect(looseBytes).toEqual(fixture.expected.looseData);

    const progressEvents: KasumiTransferProgress[] = [];
    const bigBytes = await session.readFileBytes(bigRow, {
      onProgress: (p) => progressEvents.push(p),
    });
    expect(bigBytes).toEqual(fixture.expected.fullBig);
    expect(progressEvents.length).toBeGreaterThanOrEqual(3);
    const last = progressEvents[progressEvents.length - 1]!;
    expect(last.completedChunks).toBe(3);
    expect(last.totalChunks).toBe(3);
    expect(last.percent).toBe(100);

    const saved: Uint8Array[] = [];
    const sink = {
      write: vi.fn(async (bytes: BufferSource | Blob) => {
        saved.push((bytes as Uint8Array).slice());
      }),
      close: vi.fn(async () => {}),
      abort: vi.fn(async () => {}),
    };
    await session.saveChunkedFile(bigRow, sink);
    expect(sink.close).toHaveBeenCalledOnce();
    expect(saved.flatMap((bytes) => Array.from(bytes))).toEqual(
      Array.from(fixture.expected.fullBig),
    );
    // Tamper one FastCDC chunk in storage and verify failure
    const corrupted = new Uint8Array(fixture.objects.get(fixture.c2Id)!);
    corrupted[corrupted.length - 1]! ^= 0xff;
    fixture.objects.set(fixture.c2Id, corrupted);
    await expect(session.readFileBytes(bigRow)).rejects.toBeInstanceOf(KasumiBridgeError);
    await expect(session.saveChunkedFile(bigRow, sink)).rejects.toBeInstanceOf(KasumiBridgeError);
    expect(sink.abort).toHaveBeenCalledOnce();
    expect(sink.close).toHaveBeenCalledOnce();
  });

  it('authenticates a playback chunk for the thumbnail and retries corrupted cache entries', async () => {
    const fixture = await buildMockVaultFixture();
    const session = createKasumiVaultSession({ api: fixture.api, useWorkerKdf: false });
    await session.unlockWithPassword(fixture.vault, PHRASE, SALT);
    const row = session.currentEntries.value.find((item) => item.name === 'big.bin')!.row;
    const signal = new AbortController().signal;
    fixture.fetchedPaths.length = 0;
    const cache = vi
      .spyOn(cipherCache, 'readCiphertext')
      .mockResolvedValueOnce(fixture.objects.get(fixture.c1Id)!)
      .mockResolvedValueOnce(fixture.objects.get(fixture.c2Id)!);
    const store = vi.spyOn(cipherCache, 'storeCiphertext').mockResolvedValue(undefined);
    try {
      const expected = fixture.expected.fullBig.subarray(0, 64);
      expect(await session.readVideoPrefix(row, signal)).toEqual(expected);
      expect(fixture.fetchedPaths).toHaveLength(0);
      expect(await session.readVideoPrefix(row, signal)).toEqual(expected);
      expect(fixture.fetchedPaths).toEqual([fixture.c1Id]);
      expect(store).toHaveBeenCalledWith(expect.any(String), null);
    } finally {
      cache.mockRestore();
      store.mockRestore();
      session.lock();
    }
  });

  it('authenticates cached ciphertext and replaces an invalid cached chunk from the source', async () => {
    const fixture = await buildMockVaultFixture();
    const session = createKasumiVaultSession({ api: fixture.api, useWorkerKdf: false });
    await session.unlockWithPassword(fixture.vault, PHRASE, SALT);
    const row = session.currentEntries.value.find((item) => item.name === 'big.bin')!.row;
    const file = session.getChunkedFileEntry(row.hashHex)!;
    fixture.fetchedPaths.length = 0;
    const cached = vi
      .spyOn(cipherCache, 'readCiphertext')
      .mockResolvedValueOnce(fixture.objects.get(fixture.c2Id)!)
      .mockResolvedValueOnce(new Uint8Array(8));
    const save = vi.spyOn(cipherCache, 'storeCiphertext').mockResolvedValue(undefined);
    try {
      expect(await session.readFastCdcChunk(file, 1)).toEqual(
        fixture.expected.fullBig.subarray(64, 128),
      );
      expect(fixture.fetchedPaths).toHaveLength(0);
      expect(await session.readFastCdcChunk(file, 0)).toEqual(
        fixture.expected.fullBig.subarray(0, 64),
      );
      expect(fixture.fetchedPaths).toHaveLength(1);
      expect(save).toHaveBeenCalledWith(expect.any(String), null);
      expect(save).toHaveBeenLastCalledWith(
        expect.any(String),
        fixture.objects.get(fixture.fetchedPaths[0]!),
      );
    } finally {
      cached.mockRestore();
      save.mockRestore();
      session.lock();
    }
  });

  it('reads single FastCDC chunks on demand via 3-chunk LRU and wipes cache on lock', async () => {
    const fixture = await buildMockVaultFixture();
    const session = createKasumiVaultSession({
      api: fixture.api,
      useWorkerKdf: false,
      chunkConcurrency: 4,
    });

    await session.unlockWithPassword(fixture.vault, PHRASE, SALT);
    const bigRow = session.currentEntries.value.find((e) => e.name === 'big.bin')!.row;
    const chunkedEntry = session.getChunkedFileEntry(bigRow.hashHex);
    expect(chunkedEntry).not.toBeNull();
    expect(chunkedEntry!.chunks).toHaveLength(3);

    fixture.fetchedPaths.length = 0;
    const signal = new AbortController().signal;
    expect(await session.readVideoPrefix(bigRow, signal)).toEqual(
      fixture.expected.fullBig.subarray(0, 64),
    );
    expect(fixture.fetchedPaths).toHaveLength(1);
    await session.readFastCdcChunk(chunkedEntry!, 0);
    expect(fixture.fetchedPaths).toHaveLength(2);

    fixture.fetchedPaths.length = 0;
    const c1Preview = await session.readVideoThumbnailChunk(chunkedEntry!, 1, signal);
    expect(c1Preview).toEqual(fixture.expected.fullBig.subarray(64, 128));
    expect(fixture.fetchedPaths).toHaveLength(1);

    const c1 = await session.readFastCdcChunk(chunkedEntry!, 1);
    expect(c1).toEqual(fixture.expected.fullBig.subarray(64, 128));
    expect(fixture.fetchedPaths).toHaveLength(2);

    // Second read of the same chunk hits the LRU cache (no extra fetch)
    const c1Cached = await session.readFastCdcChunk(chunkedEntry!, 1);
    expect(c1Cached).toEqual(c1);
    expect(fixture.fetchedPaths).toHaveLength(2);

    // Locking clears active key and rejects subsequent chunk reads
    session.lock();
    expect(session.getChunkedFileEntry(bigRow.hashHex)).toBeNull();
    await expect(session.readFastCdcChunk(chunkedEntry!, 0)).rejects.toMatchObject({
      code: 'INVALID_KEY',
    });
  });
});
