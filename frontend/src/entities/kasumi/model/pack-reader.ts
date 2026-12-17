import { decryptKasumiBytes } from './file-crypto';
import { blake3Hash, bytesToHex } from './key-derivation';
import {
  FilePurpose,
  KASUMI_HASH_SIZE,
  KPAK_ENTRY_SIZE,
  KPAK_HEADER_SIZE,
  KPAK_MAGIC,
  KPAK_MAX_MEMBERS,
  KPAK_MAX_PLAINTEXT_SIZE,
  KPAK_VERSION,
  KasumiBridgeError,
  type PackMemberDescriptor,
  type VerifiedPack,
  type VerifiedPackSlice,
} from './types';

/**
 * C++ `pack.cpp:206`: `static constexpr char domain[] = "KASUMI_PACK_V1";`
 * `sizeof(domain)` is 15 bytes (includes the trailing NUL byte).
 */
const PACK_HASH_DOMAIN = new Uint8Array([
  0x4b, 0x41, 0x53, 0x55, 0x4d, 0x49, 0x5f, 0x50, 0x41, 0x43, 0x4b, 0x5f, 0x56, 0x31, 0x00,
]);

export function compareHashes(left: Uint8Array, right: Uint8Array): number {
  const len = Math.min(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const diff = left[i]! - right[i]!;
    if (diff !== 0) {
      return diff;
    }
  }
  return left.length - right.length;
}

export function hashesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && compareHashes(left, right) === 0;
}

export function computePackHash(sortedMembers: readonly PackMemberDescriptor[]): Uint8Array {
  if (sortedMembers.length === 0 || sortedMembers.length > KPAK_MAX_MEMBERS) {
    throw new KasumiBridgeError('LIMIT_EXCEEDED', 'Invalid Micro-Pack member count.');
  }

  const descriptorLen = PACK_HASH_DOMAIN.length + 4 + sortedMembers.length * (KASUMI_HASH_SIZE + 4);
  const buf = new Uint8Array(descriptorLen);
  const view = new DataView(buf.buffer);

  buf.set(PACK_HASH_DOMAIN, 0);
  view.setUint32(PACK_HASH_DOMAIN.length, sortedMembers.length, true);

  let cursor = PACK_HASH_DOMAIN.length + 4;
  let totalPayload = 0;

  for (let i = 0; i < sortedMembers.length; i += 1) {
    const member = sortedMembers[i]!;
    if (member.hash.length !== KASUMI_HASH_SIZE) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'Pack member hash must be 32 bytes.');
    }
    if (i > 0 && compareHashes(sortedMembers[i - 1]!.hash, member.hash) >= 0) {
      throw new KasumiBridgeError(
        'INVALID_ENCODING',
        'KPAK member hashes must be strictly increasing.',
      );
    }
    if (member.size < 0 || member.size > KPAK_MAX_PLAINTEXT_SIZE - totalPayload) {
      throw new KasumiBridgeError('LIMIT_EXCEEDED', 'Micro-Pack payload exceeds size budget.');
    }
    totalPayload += member.size;

    buf.set(member.hash, cursor);
    view.setUint32(cursor + KASUMI_HASH_SIZE, member.size, true);
    cursor += KASUMI_HASH_SIZE + 4;
  }

  return blake3Hash(buf);
}

export function decodeVerifiedPackPlaintext(
  plaintext: Uint8Array,
  expectedPackHash?: Uint8Array,
): VerifiedPack {
  if (plaintext.length < KPAK_HEADER_SIZE) {
    throw new KasumiBridgeError('INVALID_ENCODING', 'Truncated KPAK header.');
  }
  for (let i = 0; i < KPAK_MAGIC.length; i += 1) {
    if (plaintext[i] !== KPAK_MAGIC[i]) {
      throw new KasumiBridgeError('INVALID_MAGIC', 'Invalid KPAK header magic.');
    }
  }
  if (plaintext[4] !== KPAK_VERSION) {
    throw new KasumiBridgeError(
      'UNSUPPORTED_VERSION',
      `Unsupported KPAK version: ${plaintext[4]}.`,
    );
  }

  const view = new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength);
  const count = view.getUint32(5, true);
  if (count === 0 || count > KPAK_MAX_MEMBERS) {
    throw new KasumiBridgeError('LIMIT_EXCEEDED', `Invalid KPAK member count: ${count}.`);
  }

  const dataOffset = KPAK_HEADER_SIZE + count * KPAK_ENTRY_SIZE;
  if (plaintext.length < dataOffset) {
    throw new KasumiBridgeError('INVALID_ENCODING', 'Truncated KPAK member directory table.');
  }

  const members: PackMemberDescriptor[] = [];
  const slices: VerifiedPackSlice[] = [];
  const byHex = new Map<string, VerifiedPackSlice>();
  let expectedCursor = 0;

  for (let i = 0; i < count; i += 1) {
    const entryOffset = KPAK_HEADER_SIZE + i * KPAK_ENTRY_SIZE;
    const hash = plaintext.slice(entryOffset, entryOffset + KASUMI_HASH_SIZE);
    const offset = view.getUint32(entryOffset + KASUMI_HASH_SIZE, true);
    const size = view.getUint32(entryOffset + KASUMI_HASH_SIZE + 4, true);

    if (i > 0 && compareHashes(members[i - 1]!.hash, hash) >= 0) {
      throw new KasumiBridgeError(
        'INVALID_ENCODING',
        'KPAK member hashes are not strictly sorted.',
      );
    }
    if (offset !== expectedCursor || size > KPAK_MAX_PLAINTEXT_SIZE - expectedCursor) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'KPAK member offsets or sizes are invalid.');
    }

    expectedCursor += size;
    const hashHex = bytesToHex(hash);
    const slice: VerifiedPackSlice = { offset: dataOffset + offset, size };
    members.push({ hash, hashHex, size });
    slices.push(slice);
    byHex.set(hashHex, slice);
  }

  if (dataOffset + expectedCursor !== plaintext.length) {
    throw new KasumiBridgeError('INVALID_ENCODING', 'KPAK payload size mismatch.');
  }

  const packHash = computePackHash(members);
  if (expectedPackHash && !hashesEqual(packHash, expectedPackHash)) {
    throw new KasumiBridgeError('HASH_MISMATCH', 'KPAK pack hash verification failed.');
  }

  for (let i = 0; i < members.length; i += 1) {
    const sliceInfo = slices[i]!;
    const sliceBytes = plaintext.subarray(sliceInfo.offset, sliceInfo.offset + sliceInfo.size);
    const digest = blake3Hash(sliceBytes);
    if (!hashesEqual(digest, members[i]!.hash)) {
      throw new KasumiBridgeError(
        'HASH_MISMATCH',
        `KPAK member payload BLAKE3 mismatch at index ${i}.`,
      );
    }
  }

  return {
    packHash,
    packHashHex: bytesToHex(packHash),
    members,
    slices,
    plaintext,
    getMemberBytes(hashHex: string): Uint8Array | null {
      const found = byHex.get(hashHex);
      if (!found) {
        return null;
      }
      return plaintext.subarray(found.offset, found.offset + found.size);
    },
  };
}

export async function decryptAndVerifyPack(
  ciphertext: Uint8Array,
  masterKey: Uint8Array,
  expectedPackHash?: Uint8Array,
): Promise<VerifiedPack> {
  const plaintext = await decryptKasumiBytes(ciphertext, masterKey, FilePurpose.Pack);
  try {
    return decodeVerifiedPackPlaintext(plaintext, expectedPackHash);
  } catch (err) {
    plaintext.fill(0);
    throw err;
  }
}
