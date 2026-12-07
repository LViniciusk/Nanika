export const KASUMI_KEY_SIZE = 32;
export const KASUMI_HASH_SIZE = 32;
export const KASUMI_NONCE_SIZE = 24;
export const KASUMI_MAC_SIZE = 16;

/** Maximum plaintext size of each authenticated block (1 MiB). */
export const KASUMI_CHUNK_SIZE = 1024 * 1024;
export const KASUMI_CHUNK_PREFIX_SIZE = 5;

/** 8-byte header magic for the public Kasumi protocol v1. */
export const KASUMI_FILE_MAGIC = new Uint8Array([0x4b, 0x41, 0x53, 0x55, 0x4d, 0x49, 1, 0]);

/** Authenticated data size for header MAC: 8 + 1 + 24 + 8 = 41 bytes. */
export const KASUMI_HEADER_AD_SIZE = 8 + 1 + KASUMI_NONCE_SIZE + 8;

/** Full encrypted header size: 41 + 16 = 57 bytes. */
export const KASUMI_FILE_HEADER_SIZE = KASUMI_HEADER_AD_SIZE + KASUMI_MAC_SIZE;
export const KASUMI_FIRST_BLOCK_MAX_WIRE_SIZE =
  KASUMI_FILE_HEADER_SIZE + KASUMI_CHUNK_PREFIX_SIZE + KASUMI_MAC_SIZE + KASUMI_CHUNK_SIZE;

/** Micro-Pack constants ("KPAK\x01"). */
export const KPAK_MAGIC = new Uint8Array([0x4b, 0x50, 0x41, 0x4b]);
export const KPAK_VERSION = 1;
export const KPAK_HEADER_SIZE = 9;
export const KPAK_ENTRY_SIZE = KASUMI_HASH_SIZE + 8;
export const KPAK_MAX_MEMBERS = 65536;
export const KPAK_MAX_PLAINTEXT_SIZE = 16 * 1024 * 1024;

/** Commit and snapshot tree constants ("KCOM" v1 / "KASU"). */
export const KCOM_MAGIC = new Uint8Array([0x4b, 0x43, 0x4f, 0x4d]);
export const KCOM_FORMAT_VERSION = 1;
export const KASU_TREE_MAGIC = new Uint8Array([0x4b, 0x41, 0x53, 0x55]);

export const MACHINE_ID_BYTE_COUNT = 16;
export const MAX_MACHINE_NAME_BYTES = 128;
export const MAX_PARENT_COUNT = 32;
export const MAX_COMMIT_PLAINTEXT_SIZE = 64 * 1024 * 1024;
export const MAX_PACKED_BLOB_ENTRIES = 262144;
export const MAX_CHUNKED_FILE_ENTRIES = 65536;
export const MAX_CHUNKS_PER_FILE = 65536;
export const MAX_PACKED_BLOB_SIZE = 16 * 1024 * 1024;
export const MAX_CHUNK_SLICE_SIZE = 32 * 1024 * 1024;
export const MAX_TREE_DEPTH = 256;
export const MAX_LOGICAL_COMPONENT_LENGTH = 255;

/** Argon2id derivation defaults matching kasumi::runtime::vault. */
export const KASUMI_MIN_PASSWORD_SIZE = 12;
export const KASUMI_MIN_PASSWORD_SALT_SIZE = 16;
export const KASUMI_ARGON2_MEMORY_KIB = 65536;
export const KASUMI_ARGON2_PASSES = 3;
export const KASUMI_ARGON2_PARALLELISM = 1;

export enum KeyPurpose {
  Content = 'Content',
  History = 'History',
  Epoch = 'Epoch',
  Journal = 'Journal',
  RemoteIdentifier = 'RemoteIdentifier',
  Pack = 'Pack',
  Activity = 'Activity',
}

export enum IdentifierPurpose {
  Content = 'Content',
  Commit = 'Commit',
  Epoch = 'Epoch',
  Namespace = 'Namespace',
  Pack = 'Pack',
}

export enum FilePurpose {
  Content = 0,
  History = 1,
  Pack = 2,
  Activity = 3,
}

export enum CommitOriginOperation {
  Unknown = 0,
  Sync = 1,
  Repack = 2,
  ResolveMissing = 3,
}

export type KasumiBridgeErrorCode =
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_MAGIC'
  | 'AUTH_FAILED'
  | 'DECOMPRESSION_FAILED'
  | 'HASH_MISMATCH'
  | 'INVALID_ENCODING'
  | 'LIMIT_EXCEEDED'
  | 'INVALID_KEY';

export class KasumiBridgeError extends Error {
  readonly code: KasumiBridgeErrorCode;

  constructor(code: KasumiBridgeErrorCode, message: string) {
    super(message);
    this.name = 'KasumiBridgeError';
    this.code = code;
  }
}

export interface RemoteLayout {
  historyPrefix: string;
  commitsPrefix: string;
  headsPrefix: string;
  epochsPrefix: string;
  gcPrefix: string;
  barrierIdentifier: string;
  barriersPrefix: string;
  writersPrefix: string;
  probesPrefix: string;
  activityPrefix: string;
}

export interface HeadReference {
  commitId: string;
  ciphertextId: string;
}

export interface KasumiNodeRow {
  path: string;
  hash: Uint8Array;
  hashHex: string;
  size: bigint;
  mtimeNs: bigint;
  isDirectory: boolean;
}

export interface KasumiSnapshot {
  rows: KasumiNodeRow[];
}

export interface PackedBlobEntry {
  blobHash: Uint8Array;
  blobHashHex: string;
  size: bigint;
  packHash: Uint8Array;
  packHashHex: string;
}

export interface ChunkSlice {
  hash: Uint8Array;
  hashHex: string;
  size: number;
}

export interface ChunkedFileEntry {
  fileHash: Uint8Array;
  fileHashHex: string;
  fileSize: bigint;
  chunks: ChunkSlice[];
}

export interface StorageManifest {
  packedBlobs: PackedBlobEntry[];
  chunkedFiles: ChunkedFileEntry[];
}

export interface CommitAuthorship {
  operation: CommitOriginOperation;
  machineId: Uint8Array;
  machineName: string;
}

export interface KasumiCommit {
  height: bigint;
  createdAtSec: bigint;
  parents: string[];
  tree: KasumiSnapshot;
  storage: StorageManifest;
  authorship: CommitAuthorship;
}

export interface PackMemberDescriptor {
  hash: Uint8Array;
  hashHex: string;
  size: number;
}

export interface VerifiedPackSlice {
  offset: number;
  size: number;
}

export interface VerifiedPack {
  packHash: Uint8Array;
  packHashHex: string;
  members: PackMemberDescriptor[];
  slices: VerifiedPackSlice[];
  plaintext: Uint8Array;
  getMemberBytes: (hashHex: string) => Uint8Array | null;
}
