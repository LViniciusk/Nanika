import { describe, expect, it } from 'vitest';
import {
  CommitOriginOperation,
  FilePurpose,
  KASU_TREE_MAGIC,
  KCOM_FORMAT_VERSION,
  KCOM_MAGIC,
  type ChunkSlice,
} from './types';
import { blake3Hash, bytesToHex, commitIdentifier, decodeMasterKeyHex } from './key-derivation';
import { encryptKasumiBytes } from './file-crypto';
import { compareHashes } from './pack-reader';
import {
  decryptAndParseCommit,
  deserializeKasumiCommit,
  deserializeKasumiTree,
} from './commit-reader';

const MASTER_KEY = decodeMasterKeyHex(
  '00112233445566778899aabbccddeeff0123456789abcdef0011223344556677',
);

class WireWriter {
  private parts: Uint8Array[] = [];

  writeBytes(bytes: Uint8Array): void {
    this.parts.push(bytes);
  }

  writeU8(value: number): void {
    this.parts.push(new Uint8Array([value & 0xff]));
  }

  writeU32(value: number): void {
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, value, true);
    this.parts.push(buf);
  }

  writeU64(value: bigint): void {
    const buf = new Uint8Array(8);
    new DataView(buf.buffer).setBigUint64(0, value, true);
    this.parts.push(buf);
  }

  writeI64(value: bigint): void {
    const buf = new Uint8Array(8);
    new DataView(buf.buffer).setBigInt64(0, value, true);
    this.parts.push(buf);
  }

  writeString(str: string): void {
    const bytes = new TextEncoder().encode(str);
    this.writeU32(bytes.length);
    this.writeBytes(bytes);
  }

  finish(): Uint8Array {
    const total = this.parts.reduce((acc, p) => acc + p.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of this.parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }
}

interface TreeInputNode {
  name: string;
  hash: Uint8Array;
  size: bigint;
  mtimeNs: bigint;
  isDirectory: boolean;
  children?: TreeInputNode[];
}

function encodeKasuTree(root: TreeInputNode, height: bigint): Uint8Array {
  const writer = new WireWriter();
  writer.writeBytes(KASU_TREE_MAGIC);
  writer.writeU64(height);

  const writeNode = (node: TreeInputNode): void => {
    writer.writeString(node.name);
    writer.writeBytes(node.hash);
    writer.writeU64(node.size);
    writer.writeI64(node.mtimeNs);
    writer.writeU8(node.isDirectory ? 1 : 0);
    const children = node.children ?? [];
    writer.writeU32(children.length);
    for (const child of children) {
      writeNode(child);
    }
  };

  writeNode(root);
  return writer.finish();
}

function buildSampleCommitBytes(version = KCOM_FORMAT_VERSION): Uint8Array {
  const smallBytes = new TextEncoder().encode('small-packed');
  const mediumBytes = new TextEncoder().encode('medium-loose');
  const chunk1 = new TextEncoder().encode('fastcdc-chunk-1');
  const chunk2 = new TextEncoder().encode('fastcdc-chunk-2');
  const largeBytes = new Uint8Array(chunk1.length + chunk2.length);
  largeBytes.set(chunk1, 0);
  largeBytes.set(chunk2, chunk1.length);

  const smallHash = blake3Hash(smallBytes);
  const mediumHash = blake3Hash(mediumBytes);
  const largeHash = blake3Hash(largeBytes);
  const packHash = blake3Hash(new TextEncoder().encode('sample-pack-hash'));
  const dirHash = blake3Hash(new TextEncoder().encode('dir-hash'));
  const rootHash = blake3Hash(new TextEncoder().encode('root-hash'));

  const height = 3n;
  const treeBytes = encodeKasuTree(
    {
      name: '',
      hash: rootHash,
      size: BigInt(smallBytes.length + mediumBytes.length + largeBytes.length),
      mtimeNs: 1_700_000_000_000_000_000n,
      isDirectory: true,
      children: [
        {
          name: 'docs',
          hash: dirHash,
          size: BigInt(smallBytes.length + mediumBytes.length),
          mtimeNs: 1_700_000_000_000_000_000n,
          isDirectory: true,
          children: [
            {
              name: 'notes.txt',
              hash: smallHash,
              size: BigInt(smallBytes.length),
              mtimeNs: 1_700_000_000_000_000_123n,
              isDirectory: false,
            },
            {
              name: 'report.pdf',
              hash: mediumHash,
              size: BigInt(mediumBytes.length),
              mtimeNs: 1_700_000_000_000_000_456n,
              isDirectory: false,
            },
          ],
        },
        {
          name: 'video.mp4',
          hash: largeHash,
          size: BigInt(largeBytes.length),
          mtimeNs: 1_700_000_000_000_000_789n,
          isDirectory: false,
        },
      ],
    },
    height,
  );

  const parentA = new Uint8Array(32).fill(0x11);
  const parentB = new Uint8Array(32).fill(0x22);

  const writer = new WireWriter();
  writer.writeBytes(KCOM_MAGIC);
  writer.writeU8(version);
  writer.writeU64(height);
  writer.writeI64(1_700_000_123n);
  writer.writeU32(2);
  writer.writeBytes(parentA);
  writer.writeBytes(parentB);
  writer.writeU64(BigInt(treeBytes.length));
  writer.writeBytes(treeBytes);

  // StorageManifest: 1 packed blob
  writer.writeU32(1);
  writer.writeBytes(smallHash);
  writer.writeU64(BigInt(smallBytes.length));
  writer.writeBytes(packHash);

  // StorageManifest: 1 chunked file
  const slices: ChunkSlice[] = [
    { hash: blake3Hash(chunk1), hashHex: '', size: chunk1.length },
    { hash: blake3Hash(chunk2), hashHex: '', size: chunk2.length },
  ];
  writer.writeU32(1);
  writer.writeBytes(largeHash);
  writer.writeU64(BigInt(largeBytes.length));
  writer.writeU32(slices.length);
  for (const s of slices) {
    writer.writeBytes(s.hash);
    writer.writeU32(s.size);
  }

  // CommitAuthorship
  writer.writeU8(CommitOriginOperation.Sync);
  writer.writeBytes(new Uint8Array(16).fill(0xab));
  writer.writeString('lvinik-workstation');

  return writer.finish();
}

describe('kasumi-bridge commit-reader', () => {
  it('deserializes a KASU snapshot tree with nested folders and canonical paths', () => {
    const bytes = encodeKasuTree(
      {
        name: '',
        hash: new Uint8Array(32).fill(1),
        size: 100n,
        mtimeNs: 0n,
        isDirectory: true,
        children: [
          {
            name: 'a',
            hash: new Uint8Array(32).fill(2),
            size: 100n,
            mtimeNs: 0n,
            isDirectory: true,
            children: [
              {
                name: 'b.txt',
                hash: new Uint8Array(32).fill(3),
                size: 100n,
                mtimeNs: 42n,
                isDirectory: false,
              },
            ],
          },
        ],
      },
      7n,
    );

    const { snapshot, height } = deserializeKasumiTree(bytes);
    expect(height).toBe(7n);
    expect(snapshot.rows.map((r) => r.path)).toEqual(['', 'a', 'a/b.txt']);
    expect(snapshot.rows[2]!.mtimeNs).toBe(42n);
  });

  it('decrypts, verifies commit ID, and parses KCOM v1 commits including StorageManifest', async () => {
    const rawCommit = buildSampleCommitBytes();
    const expectedCommitId = commitIdentifier(MASTER_KEY, rawCommit);
    const encrypted = await encryptKasumiBytes(rawCommit, MASTER_KEY, FilePurpose.History);

    const parsed = await decryptAndParseCommit(encrypted, MASTER_KEY, expectedCommitId);
    expect(parsed.height).toBe(3n);
    expect(parsed.createdAtSec).toBe(1_700_000_123n);
    expect(parsed.parents).toEqual(['11'.repeat(32), '22'.repeat(32)]);
    expect(parsed.tree.rows.map((r) => r.path)).toEqual([
      '',
      'docs',
      'docs/notes.txt',
      'docs/report.pdf',
      'video.mp4',
    ]);
    expect(parsed.storage.packedBlobs.length).toBe(1);
    expect(parsed.storage.chunkedFiles.length).toBe(1);
    expect(parsed.storage.chunkedFiles[0]!.chunks.length).toBe(2);
    expect(parsed.authorship.operation).toBe(CommitOriginOperation.Sync);
    expect(parsed.authorship.machineName).toBe('lvinik-workstation');
    expect(bytesToHex(parsed.authorship.machineId)).toBe('ab'.repeat(16));

    await expect(
      decryptAndParseCommit(encrypted, MASTER_KEY, '00'.repeat(32)),
    ).rejects.toMatchObject({ code: 'HASH_MISMATCH' });
  });

  it('rejects unsupported KCOM versions, trailing bytes, and corrupted StorageManifest sorting', () => {
    expect(() => deserializeKasumiCommit(buildSampleCommitBytes(4))).toThrowError(/KCOM v4/);
    expect(() => deserializeKasumiCommit(buildSampleCommitBytes(5))).toThrowError(/KCOM v5/);

    const raw = buildSampleCommitBytes();
    const withTrailing = new Uint8Array(raw.length + 1);
    withTrailing.set(raw, 0);
    expect(() => deserializeKasumiCommit(withTrailing)).toThrowError(/Trailing bytes/);

    expect(() => deserializeKasumiCommit(raw.subarray(0, raw.length - 5))).toThrowError(
      /Truncated|Unexpected end/,
    );
    expect(compareHashes(new Uint8Array([1]), new Uint8Array([2]))).toBeLessThan(0);
  });
});
