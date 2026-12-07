import { describe, expect, it } from 'vitest';
import {
  FilePurpose,
  KASUMI_CHUNK_SIZE,
  KASUMI_FILE_HEADER_SIZE,
  KASUMI_FIRST_BLOCK_MAX_WIRE_SIZE,
  KasumiBridgeError,
} from './types';
import {
  decryptKasumiBytes,
  decryptKasumiFirstBlock,
  deriveKasumiChunkNonce,
  encryptKasumiBytes,
} from './file-crypto';
import { decodeMasterKeyHex } from './key-derivation';

const MASTER_KEY = decodeMasterKeyHex(
  '0f1e2d3c4b5a69788796a5b4c3d2e1f000112233445566778899aabbccddeeff',
);

/**
 * Builds a valid RFC 8878 Zstd RLE frame that expands to `length` copies of `fillByte`.
 * Requires `length <= 1_048_576` (fitting cleanly in a 21-bit Zstd block size).
 */
function buildZstdRleFrame(length: number, fillByte: number): Uint8Array {
  // Magic: 0xFD2FB528 little-endian -> [0x28, 0xb5, 0x2f, 0xfd]
  // Frame_Header_Descriptor = 0x00, Window_Descriptor = 0x50 (Exponent=10 -> 1 MiB window)
  // 3-byte Block_Header LE: Last_Block=1 (bit 0), Block_Type=1 RLE (bits 1..2), Block_Size=length (bits 3..23)
  const blockHeader = (length << 3) | (1 << 1) | 1;
  return new Uint8Array([
    0x28,
    0xb5,
    0x2f,
    0xfd,
    0x00,
    0x50,
    blockHeader & 0xff,
    (blockHeader >> 8) & 0xff,
    (blockHeader >> 16) & 0xff,
    fillByte,
  ]);
}

describe('kasumi-bridge file-crypto', () => {
  it('derives per-chunk nonces by XORing little-endian bytes at the tail of the 24-byte nonce', () => {
    const base = new Uint8Array(24).fill(0);
    expect(deriveKasumiChunkNonce(base, 0)).toEqual(base);

    const n1 = deriveKasumiChunkNonce(base, 1);
    expect(n1[23]).toBe(1);
    expect(n1[22]).toBe(0);

    const n256 = deriveKasumiChunkNonce(base, 0x0102);
    expect(n256[23]).toBe(0x02);
    expect(n256[22]).toBe(0x01);
  });

  it('encrypts and decrypts an empty (0-byte) payload across FilePurpose domains', async () => {
    const plain = new Uint8Array(0);
    const cipher = await encryptKasumiBytes(plain, MASTER_KEY, FilePurpose.Content);
    expect(cipher.length).toBe(KASUMI_FILE_HEADER_SIZE);

    const decrypted = await decryptKasumiBytes(cipher, MASTER_KEY, FilePurpose.Content);
    expect(decrypted).toEqual(plain);
  });

  it('encrypts and decrypts multi-chunk payloads (> 1 MiB) cleanly', async () => {
    const size = KASUMI_CHUNK_SIZE + 12345;
    const plain = new Uint8Array(size);
    for (let i = 0; i < plain.length; i += 1) {
      plain[i] = (i * 131 + 17) & 0xff;
    }

    const cipher = await encryptKasumiBytes(plain, MASTER_KEY, FilePurpose.History);
    const decrypted = await decryptKasumiBytes(cipher, MASTER_KEY, FilePurpose.History);
    expect(decrypted.length).toBe(size);
    expect(decrypted).toEqual(plain);
  });

  it('authenticates the first block of a partial video object and rejects incomplete or oversized prefixes', async () => {
    const plain = new Uint8Array(KASUMI_CHUNK_SIZE + 32).fill(0x42);
    const cipher = await encryptKasumiBytes(plain, MASTER_KEY);
    const prefix = cipher.slice(0, KASUMI_FIRST_BLOCK_MAX_WIRE_SIZE);
    const size = BigInt(plain.length);

    expect(await decryptKasumiFirstBlock(prefix, MASTER_KEY, size)).toEqual(
      plain.subarray(0, KASUMI_CHUNK_SIZE),
    );
    await expect(decryptKasumiFirstBlock(prefix, MASTER_KEY, size - 1n)).rejects.toMatchObject({
      code: 'INVALID_ENCODING',
    });
    await expect(
      decryptKasumiFirstBlock(prefix.subarray(0, -1), MASTER_KEY, size),
    ).rejects.toMatchObject({ code: 'INVALID_ENCODING' });
    await expect(decryptKasumiFirstBlock(cipher, MASTER_KEY, size)).rejects.toMatchObject({
      code: 'LIMIT_EXCEEDED',
    });
    prefix[prefix.length - 1]! ^= 1;
    await expect(decryptKasumiFirstBlock(prefix, MASTER_KEY, size)).rejects.toMatchObject({
      code: 'AUTH_FAILED',
    });
  });

  it('decompresses Zstd-compressed chunks (flags = 1) via fzstd and verifies plain size', async () => {
    const size = 4096;
    const plain = new Uint8Array(size).fill(0x5a);
    const cipher = await encryptKasumiBytes(plain, MASTER_KEY, FilePurpose.Pack, {
      compressChunk: (chunk) => buildZstdRleFrame(chunk.length, 0x5a),
    });

    // Verify flags === 1 in the wire chunk prefix
    expect(cipher[KASUMI_FILE_HEADER_SIZE]).toBe(1);

    const decrypted = await decryptKasumiBytes(cipher, MASTER_KEY, FilePurpose.Pack);
    expect(decrypted).toEqual(plain);
  });

  it('rejects FilePurpose mismatch, wrong key, tampered header/chunk MACs, and unsupported versions', async () => {
    const plain = new TextEncoder().encode('hello kasumi authenticated stream');
    const cipher = await encryptKasumiBytes(plain, MASTER_KEY, FilePurpose.Content);

    await expect(decryptKasumiBytes(cipher, MASTER_KEY, FilePurpose.History)).rejects.toMatchObject(
      { code: 'AUTH_FAILED' },
    );

    const wrongKey = new Uint8Array(32).fill(0xaa);
    await expect(decryptKasumiBytes(cipher, wrongKey, FilePurpose.Content)).rejects.toMatchObject({
      code: 'AUTH_FAILED',
    });

    // Tamper header MAC
    const badHeaderMac = new Uint8Array(cipher);
    badHeaderMac[KASUMI_FILE_HEADER_SIZE - 1]! ^= 0x01;
    await expect(
      decryptKasumiBytes(badHeaderMac, MASTER_KEY, FilePurpose.Content),
    ).rejects.toMatchObject({ code: 'AUTH_FAILED' });

    // Tamper chunk MAC
    const badChunkMac = new Uint8Array(cipher);
    badChunkMac[KASUMI_FILE_HEADER_SIZE + 5]! ^= 0x01;
    await expect(
      decryptKasumiBytes(badChunkMac, MASTER_KEY, FilePurpose.Content),
    ).rejects.toMatchObject({ code: 'AUTH_FAILED' });

    const preReleaseEnvelope = new Uint8Array(cipher);
    preReleaseEnvelope[6] = 3;
    await expect(
      decryptKasumiBytes(preReleaseEnvelope, MASTER_KEY, FilePurpose.Content),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_VERSION' });

    // Invalid magic
    const badMagic = new Uint8Array(cipher);
    badMagic[0] = 0x58;
    await expect(
      decryptKasumiBytes(badMagic, MASTER_KEY, FilePurpose.Content),
    ).rejects.toBeInstanceOf(KasumiBridgeError);
  });

  it('rejects decompressed Zstd chunk whose size does not match declared plain size', async () => {
    const plain = new Uint8Array(256).fill(0x41);
    const cipher = await encryptKasumiBytes(plain, MASTER_KEY, FilePurpose.Content, {
      // Mismatched Zstd output size (128 instead of 256) while still saving > 32 bytes
      compressChunk: () => buildZstdRleFrame(128, 0x41),
    });

    await expect(decryptKasumiBytes(cipher, MASTER_KEY, FilePurpose.Content)).rejects.toMatchObject(
      { code: 'DECOMPRESSION_FAILED' },
    );
  });
});
