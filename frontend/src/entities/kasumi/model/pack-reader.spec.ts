import { describe, expect, it } from 'vitest';
import { FilePurpose, KPAK_ENTRY_SIZE, KPAK_HEADER_SIZE, KPAK_MAGIC, KPAK_VERSION } from './types';
import { encryptKasumiBytes } from './file-crypto';
import { blake3Hash, bytesToHex, decodeMasterKeyHex } from './key-derivation';
import {
  compareHashes,
  computePackHash,
  decodeVerifiedPackPlaintext,
  decryptAndVerifyPack,
} from './pack-reader';

const MASTER_KEY = decodeMasterKeyHex(
  '00112233445566778899aabbccddeeff0123456789abcdef0011223344556677',
);

function buildRawPackPlaintext(items: Uint8Array[]): {
  plaintext: Uint8Array;
  packHash: Uint8Array;
  memberHashesHex: string[];
} {
  const withHashes = items
    .map((bytes) => ({
      bytes,
      hash: blake3Hash(bytes),
    }))
    .sort((a, b) => compareHashes(a.hash, b.hash));

  const packHash = computePackHash(
    withHashes.map((entry) => ({
      hash: entry.hash,
      hashHex: bytesToHex(entry.hash),
      size: entry.bytes.length,
    })),
  );

  const dataOffset = KPAK_HEADER_SIZE + withHashes.length * KPAK_ENTRY_SIZE;
  const totalPayload = withHashes.reduce((acc, item) => acc + item.bytes.length, 0);
  const plaintext = new Uint8Array(dataOffset + totalPayload);
  const view = new DataView(plaintext.buffer);

  plaintext.set(KPAK_MAGIC, 0);
  plaintext[4] = KPAK_VERSION;
  view.setUint32(5, withHashes.length, true);

  let cursor = 0;
  for (let i = 0; i < withHashes.length; i += 1) {
    const entry = withHashes[i]!;
    const entryOffset = KPAK_HEADER_SIZE + i * KPAK_ENTRY_SIZE;
    plaintext.set(entry.hash, entryOffset);
    view.setUint32(entryOffset + 32, cursor, true);
    view.setUint32(entryOffset + 36, entry.bytes.length, true);
    plaintext.set(entry.bytes, dataOffset + cursor);
    cursor += entry.bytes.length;
  }

  return {
    plaintext,
    packHash,
    memberHashesHex: withHashes.map((e) => bytesToHex(e.hash)),
  };
}

describe('kasumi-bridge pack-reader', () => {
  it('computes pack_hash using the NUL-terminated KASUMI_PACK_V1 domain', () => {
    const itemA = new TextEncoder().encode('alpha-file-payload');
    const itemB = new TextEncoder().encode('beta-file-payload');
    const hA = blake3Hash(itemA);
    const hB = blake3Hash(itemB);
    const sorted = [
      { hash: hA, hashHex: bytesToHex(hA), size: itemA.length },
      { hash: hB, hashHex: bytesToHex(hB), size: itemB.length },
    ].sort((a, b) => compareHashes(a.hash, b.hash));

    // Independently construct the C++ `sizeof("KASUMI_PACK_V1") == 15` buffer
    const domain = new TextEncoder().encode('KASUMI_PACK_V1\0');
    expect(domain.length).toBe(15);
    const expectedInput = new Uint8Array(15 + 4 + 2 * 36);
    const view = new DataView(expectedInput.buffer);
    expectedInput.set(domain, 0);
    view.setUint32(15, 2, true);
    let pos = 19;
    for (const m of sorted) {
      expectedInput.set(m.hash, pos);
      view.setUint32(pos + 32, m.size, true);
      pos += 36;
    }

    expect(bytesToHex(computePackHash(sorted))).toBe(bytesToHex(blake3Hash(expectedInput)));
  });

  it('decrypts, authenticates, verifies, and extracts members from a KPAK v1 Micro-Pack', async () => {
    const file1 = new TextEncoder().encode('small config.json content');
    const file2 = new Uint8Array(0);
    const file3 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

    const { plaintext, packHash, memberHashesHex } = buildRawPackPlaintext([file1, file2, file3]);
    const encryptedPack = await encryptKasumiBytes(plaintext, MASTER_KEY, FilePurpose.Pack);

    const verified = await decryptAndVerifyPack(encryptedPack, MASTER_KEY, packHash);
    expect(verified.packHashHex).toBe(bytesToHex(packHash));
    expect(verified.members.length).toBe(3);

    expect(verified.getMemberBytes(bytesToHex(blake3Hash(file1)))).toEqual(new Uint8Array(file1));
    expect(verified.getMemberBytes(bytesToHex(blake3Hash(file2)))).toEqual(new Uint8Array(file2));
    expect(verified.getMemberBytes(bytesToHex(blake3Hash(file3)))).toEqual(new Uint8Array(file3));
    expect(verified.getMemberBytes('00'.repeat(32))).toBeNull();
    expect(memberHashesHex.length).toBe(3);
  });

  it('rejects wrong expected pack hash, tampered member bytes, and unsorted entries', () => {
    const file1 = new TextEncoder().encode('member-one');
    const file2 = new TextEncoder().encode('member-two');
    const { plaintext, packHash } = buildRawPackPlaintext([file1, file2]);

    const wrongPackHash = new Uint8Array(packHash);
    wrongPackHash[0]! ^= 0xff;
    expect(() => decodeVerifiedPackPlaintext(plaintext, wrongPackHash)).toThrowError(/pack hash/i);

    const tamperedPayload = new Uint8Array(plaintext);
    tamperedPayload[tamperedPayload.length - 1]! ^= 0x01;
    expect(() => decodeVerifiedPackPlaintext(tamperedPayload)).toThrowError(/BLAKE3 mismatch/i);

    // Swap entry 0 and entry 1 hashes in header to violate strict sorting
    const unsorted = new Uint8Array(plaintext);
    const h0 = unsorted.slice(KPAK_HEADER_SIZE, KPAK_HEADER_SIZE + 32);
    const h1 = unsorted.slice(
      KPAK_HEADER_SIZE + KPAK_ENTRY_SIZE,
      KPAK_HEADER_SIZE + KPAK_ENTRY_SIZE + 32,
    );
    unsorted.set(h1, KPAK_HEADER_SIZE);
    unsorted.set(h0, KPAK_HEADER_SIZE + KPAK_ENTRY_SIZE);
    expect(() => decodeVerifiedPackPlaintext(unsorted)).toThrowError(/sorted/i);
  });
});
