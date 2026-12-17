import { decryptKasumiBytes } from './file-crypto';
import { bytesToHex, commitIdentifier } from './key-derivation';
import { compareHashes } from './pack-reader';
import {
  CommitOriginOperation,
  FilePurpose,
  KASUMI_HASH_SIZE,
  KASU_TREE_MAGIC,
  KCOM_FORMAT_VERSION,
  KCOM_MAGIC,
  KasumiBridgeError,
  MACHINE_ID_BYTE_COUNT,
  MAX_CHUNKED_FILE_ENTRIES,
  MAX_CHUNKS_PER_FILE,
  MAX_CHUNK_SLICE_SIZE,
  MAX_COMMIT_PLAINTEXT_SIZE,
  MAX_LOGICAL_COMPONENT_LENGTH,
  MAX_MACHINE_NAME_BYTES,
  MAX_PACKED_BLOB_ENTRIES,
  MAX_PACKED_BLOB_SIZE,
  MAX_PARENT_COUNT,
  MAX_TREE_DEPTH,
  type ChunkSlice,
  type ChunkedFileEntry,
  type CommitAuthorship,
  type KasumiCommit,
  type KasumiNodeRow,
  type KasumiSnapshot,
  type PackedBlobEntry,
  type StorageManifest,
} from './types';

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

class WireReader {
  private readonly data: Uint8Array;
  private readonly view: DataView;
  private offset = 0;

  constructor(data: Uint8Array) {
    this.data = data;
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  get remaining(): number {
    return this.data.length - this.offset;
  }

  readBytes(length: number): Uint8Array {
    if (length < 0 || this.offset + length > this.data.length) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'Unexpected end of wire stream.');
    }
    const slice = this.data.slice(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  readU8(): number {
    if (this.offset + 1 > this.data.length) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'Truncated u8.');
    }
    const val = this.data[this.offset]!;
    this.offset += 1;
    return val;
  }

  readU32(): number {
    if (this.offset + 4 > this.data.length) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'Truncated u32.');
    }
    const val = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return val;
  }

  readU64(): bigint {
    if (this.offset + 8 > this.data.length) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'Truncated u64.');
    }
    const val = this.view.getBigUint64(this.offset, true);
    this.offset += 8;
    return val;
  }

  readI64(): bigint {
    if (this.offset + 8 > this.data.length) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'Truncated i64.');
    }
    const val = this.view.getBigInt64(this.offset, true);
    this.offset += 8;
    return val;
  }

  readString(maxLength = 4096): string {
    const byteLength = this.readU32();
    if (byteLength > maxLength) {
      throw new KasumiBridgeError(
        'LIMIT_EXCEEDED',
        `Wire string length ${byteLength} exceeds max ${maxLength}.`,
      );
    }
    const raw = this.readBytes(byteLength);
    try {
      return utf8Decoder.decode(raw);
    } catch {
      throw new KasumiBridgeError('INVALID_ENCODING', 'Invalid UTF-8 in wire string.');
    }
  }
}

function isValidLogicalPathComponent(name: string): boolean {
  if (name.length === 0 || name === '.' || name === '..') {
    return false;
  }
  const utf8Bytes = new TextEncoder().encode(name);
  if (utf8Bytes.length > MAX_LOGICAL_COMPONENT_LENGTH) {
    return false;
  }
  for (let i = 0; i < name.length; i += 1) {
    const ch = name[i]!;
    if (ch === '/' || ch === '\\' || ch === '\0') {
      return false;
    }
  }
  return true;
}

/**
 * Matches `kasumi::path_less`: compares path components lexicographically,
 * with shorter prefixes ordered before deeper descendants.
 */
export function compareSnapshotPaths(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  if (left.length === 0) {
    return -1;
  }
  if (right.length === 0) {
    return 1;
  }
  const leftParts = left.split('/');
  const rightParts = right.split('/');
  const minLen = Math.min(leftParts.length, rightParts.length);
  for (let i = 0; i < minLen; i += 1) {
    const a = leftParts[i]!;
    const b = rightParts[i]!;
    if (a !== b) {
      return a < b ? -1 : 1;
    }
  }
  return leftParts.length - rightParts.length;
}

export function deserializeKasumiTree(treeBytes: Uint8Array): {
  snapshot: KasumiSnapshot;
  height: bigint;
} {
  if (treeBytes.length < KASU_TREE_MAGIC.length) {
    throw new KasumiBridgeError('INVALID_ENCODING', 'Truncated KASU tree header.');
  }
  for (let i = 0; i < KASU_TREE_MAGIC.length; i += 1) {
    if (treeBytes[i] !== KASU_TREE_MAGIC[i]) {
      throw new KasumiBridgeError('INVALID_MAGIC', 'Invalid KASU tree magic.');
    }
  }

  const reader = new WireReader(treeBytes.subarray(KASU_TREE_MAGIC.length));
  const height = reader.readU64();

  const readRow = (path: string): { row: KasumiNodeRow; childCount: number } => {
    const hash = reader.readBytes(KASUMI_HASH_SIZE);
    const size = reader.readU64();
    const mtimeNs = reader.readI64();
    const isDirByte = reader.readU8();
    const childCount = reader.readU32();
    if (isDirByte > 1) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'Invalid tree node directory flag.');
    }
    if (BigInt(childCount) * 29n > BigInt(reader.remaining)) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'Forged tree child count.');
    }
    const isDirectory = isDirByte === 1;
    if (!isDirectory && childCount !== 0) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'File node cannot have tree children.');
    }
    return {
      row: {
        path,
        hash,
        hashHex: bytesToHex(hash),
        size,
        mtimeNs,
        isDirectory,
      },
      childCount,
    };
  };

  const rootName = reader.readString();
  if (rootName !== '') {
    throw new KasumiBridgeError('INVALID_ENCODING', 'Invalid KASU tree root name.');
  }
  const root = readRow('');
  if (!root.row.isDirectory) {
    throw new KasumiBridgeError('INVALID_ENCODING', 'KASU tree root is not a directory.');
  }

  const rows: KasumiNodeRow[] = [root.row];
  const stack: Array<{ path: string; remaining: number; depth: number }> = [];
  if (root.childCount > 0) {
    stack.push({ path: '', remaining: root.childCount, depth: 0 });
  }

  while (stack.length > 0) {
    const parent = stack[stack.length - 1]!;
    const name = reader.readString();
    if (!isValidLogicalPathComponent(name)) {
      throw new KasumiBridgeError('INVALID_ENCODING', `Invalid tree path component: "${name}".`);
    }
    const path = parent.path === '' ? name : `${parent.path}/${name}`;
    const depth = parent.depth + 1;
    if (depth > MAX_TREE_DEPTH) {
      throw new KasumiBridgeError('LIMIT_EXCEEDED', 'Tree depth exceeds maximum allowed.');
    }

    parent.remaining -= 1;
    if (parent.remaining === 0) {
      stack.pop();
    }

    const entry = readRow(path);
    rows.push(entry.row);
    if (entry.childCount > 0) {
      stack.push({ path, remaining: entry.childCount, depth });
    }
  }

  if (reader.remaining !== 0) {
    throw new KasumiBridgeError('INVALID_ENCODING', 'Trailing bytes in KASU tree.');
  }

  rows.sort((a, b) => compareSnapshotPaths(a.path, b.path));
  for (let i = 1; i < rows.length; i += 1) {
    if (rows[i - 1]!.path === rows[i]!.path) {
      throw new KasumiBridgeError('INVALID_ENCODING', `Duplicate tree path: "${rows[i]!.path}".`);
    }
  }

  return { snapshot: { rows }, height };
}

function readStorageManifest(reader: WireReader): StorageManifest {
  const packedCount = reader.readU32();
  if (
    packedCount > MAX_PACKED_BLOB_ENTRIES ||
    BigInt(packedCount) * 72n > BigInt(reader.remaining)
  ) {
    throw new KasumiBridgeError('LIMIT_EXCEEDED', 'Packed blob manifest exceeds bounds.');
  }

  const packedBlobs: PackedBlobEntry[] = [];
  for (let i = 0; i < packedCount; i += 1) {
    const blobHash = reader.readBytes(KASUMI_HASH_SIZE);
    const size = reader.readU64();
    const packHash = reader.readBytes(KASUMI_HASH_SIZE);
    if (size > BigInt(MAX_PACKED_BLOB_SIZE)) {
      throw new KasumiBridgeError('LIMIT_EXCEEDED', 'Packed blob entry exceeds size limit.');
    }
    if (i > 0 && compareHashes(packedBlobs[i - 1]!.blobHash, blobHash) >= 0) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'Packed blobs are not strictly sorted.');
    }
    packedBlobs.push({
      blobHash,
      blobHashHex: bytesToHex(blobHash),
      size,
      packHash,
      packHashHex: bytesToHex(packHash),
    });
  }

  const chunkedCount = reader.readU32();
  if (
    chunkedCount > MAX_CHUNKED_FILE_ENTRIES ||
    BigInt(chunkedCount) * 44n > BigInt(reader.remaining)
  ) {
    throw new KasumiBridgeError('LIMIT_EXCEEDED', 'Chunked file manifest exceeds bounds.');
  }

  const chunkedFiles: ChunkedFileEntry[] = [];
  for (let i = 0; i < chunkedCount; i += 1) {
    const fileHash = reader.readBytes(KASUMI_HASH_SIZE);
    const fileSize = reader.readU64();
    const chunkCount = reader.readU32();

    if (
      chunkCount === 0 ||
      chunkCount > MAX_CHUNKS_PER_FILE ||
      BigInt(chunkCount) * 36n > BigInt(reader.remaining)
    ) {
      throw new KasumiBridgeError('LIMIT_EXCEEDED', 'Chunk list exceeds bounds or is empty.');
    }
    if (i > 0 && compareHashes(chunkedFiles[i - 1]!.fileHash, fileHash) >= 0) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'Chunked files are not strictly sorted.');
    }

    const chunks: ChunkSlice[] = [];
    let totalChunkBytes = 0n;
    for (let c = 0; c < chunkCount; c += 1) {
      const hash = reader.readBytes(KASUMI_HASH_SIZE);
      const size = reader.readU32();
      if (size === 0 || size > MAX_CHUNK_SLICE_SIZE || BigInt(size) > fileSize - totalChunkBytes) {
        throw new KasumiBridgeError('INVALID_ENCODING', 'Invalid FastCDC chunk slice size.');
      }
      totalChunkBytes += BigInt(size);
      chunks.push({ hash, hashHex: bytesToHex(hash), size });
    }

    if (totalChunkBytes !== fileSize) {
      throw new KasumiBridgeError(
        'INVALID_ENCODING',
        'Chunk slice sizes do not sum to chunked file size.',
      );
    }

    chunkedFiles.push({
      fileHash,
      fileHashHex: bytesToHex(fileHash),
      fileSize,
      chunks,
    });
  }

  return { packedBlobs, chunkedFiles };
}

export function deserializeKasumiCommit(bytes: Uint8Array): KasumiCommit {
  if (bytes.length > MAX_COMMIT_PLAINTEXT_SIZE) {
    throw new KasumiBridgeError('LIMIT_EXCEEDED', 'Commit plaintext exceeds maximum size.');
  }
  const reader = new WireReader(bytes);
  const magic = reader.readBytes(KCOM_MAGIC.length);
  for (let i = 0; i < KCOM_MAGIC.length; i += 1) {
    if (magic[i] !== KCOM_MAGIC[i]) {
      throw new KasumiBridgeError('INVALID_MAGIC', 'Invalid KCOM commit magic.');
    }
  }

  const version = reader.readU8();
  if (version !== KCOM_FORMAT_VERSION) {
    throw new KasumiBridgeError(
      'UNSUPPORTED_VERSION',
      `Formato de commit do Kasumi incompatível: KCOM v${version}.`,
    );
  }

  const height = reader.readU64();
  const createdAtSec = reader.readI64();
  const parentCount = reader.readU32();
  if (parentCount > MAX_PARENT_COUNT) {
    throw new KasumiBridgeError('LIMIT_EXCEEDED', `Too many commit parents: ${parentCount}.`);
  }

  const parents: string[] = [];
  for (let i = 0; i < parentCount; i += 1) {
    const parentBytes = reader.readBytes(KASUMI_HASH_SIZE);
    const parentHex = bytesToHex(parentBytes);
    if (parents.length > 0 && parentHex <= parents[parents.length - 1]!) {
      throw new KasumiBridgeError(
        'INVALID_ENCODING',
        'Commit parents are not strictly increasing.',
      );
    }
    parents.push(parentHex);
  }

  const treeSizeBig = reader.readU64();
  if (treeSizeBig > BigInt(MAX_COMMIT_PLAINTEXT_SIZE) || treeSizeBig > BigInt(reader.remaining)) {
    throw new KasumiBridgeError('LIMIT_EXCEEDED', 'Commit tree size exceeds bounds.');
  }
  const treeBytes = reader.readBytes(Number(treeSizeBig));
  const storage = readStorageManifest(reader);

  const rawOp = reader.readU8();
  if (rawOp > CommitOriginOperation.ResolveMissing) {
    throw new KasumiBridgeError('INVALID_ENCODING', `Invalid commit authorship op: ${rawOp}.`);
  }
  const machineId = reader.readBytes(MACHINE_ID_BYTE_COUNT);
  const machineName = reader.readString(MAX_MACHINE_NAME_BYTES);

  if (reader.remaining !== 0) {
    throw new KasumiBridgeError('INVALID_ENCODING', 'Trailing bytes in KCOM commit.');
  }

  const parsedTree = deserializeKasumiTree(treeBytes);
  if (parsedTree.height !== height) {
    throw new KasumiBridgeError('INVALID_ENCODING', 'Tree height does not match commit height.');
  }

  const authorship: CommitAuthorship = {
    operation: rawOp as CommitOriginOperation,
    machineId,
    machineName,
  };

  return {
    height,
    createdAtSec,
    parents,
    tree: parsedTree.snapshot,
    storage,
    authorship,
  };
}

export async function decryptAndParseCommit(
  ciphertext: Uint8Array,
  masterKey: Uint8Array,
  expectedCommitId?: string,
): Promise<KasumiCommit> {
  const plaintext = await decryptKasumiBytes(ciphertext, masterKey, FilePurpose.History);
  try {
    if (expectedCommitId !== undefined) {
      const actualId = commitIdentifier(masterKey, plaintext);
      if (actualId !== expectedCommitId) {
        throw new KasumiBridgeError(
          'HASH_MISMATCH',
          `Commit ID mismatch: expected ${expectedCommitId}, got ${actualId}.`,
        );
      }
    }
    return deserializeKasumiCommit(plaintext);
  } finally {
    plaintext.fill(0);
  }
}
