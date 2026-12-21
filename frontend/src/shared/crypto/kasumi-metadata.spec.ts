import { beforeAll, describe, expect, it } from 'vitest';
import _sodium from 'libsodium-wrappers-sumo';
import {
  calculateEncryptedSize,
  encryptFileParts,
  generateBaseNonce,
} from '@/shared/crypto/kasumi-crypto';
import {
  extractKasumiMetadata,
  IncompleteKasumiHeaderError,
  readNaniRecoveryEnvelope,
} from './kasumi-metadata';

async function encryptedBlob(
  metadata?: string,
  file = new File([], 'empty.bin'),
  recoveryEnvelope?: string,
) {
  await _sodium.ready;
  const key = _sodium.randombytes_buf(32);
  const nonce = generateBaseNonce();
  const parts: Blob[] = [];
  for await (const part of encryptFileParts(
    file,
    key,
    nonce,
    metadata,
    undefined,
    recoveryEnvelope,
  )) {
    parts.push(part);
  }
  return {
    key,
    nonce,
    blob: new Blob(parts),
    expectedSize: calculateEncryptedSize(file.size, metadata, recoveryEnvelope),
  };
}

function headerWithMagic(
  magic: string,
  metaSize: number,
  expectedSize = 0,
  nonce = generateBaseNonce(),
  recoverySize = 0,
): Uint8Array {
  const header = new Uint8Array(44);
  header.set(nonce, 0);
  const view = new DataView(header.buffer);
  view.setBigUint64(24, BigInt(expectedSize), true);
  header.set(new TextEncoder().encode(magic), 32);
  view.setUint32(36, metaSize, true);
  view.setUint32(40, recoverySize, true);
  return header;
}

beforeAll(async () => {
  await _sodium.ready;
  if (typeof Blob.prototype.arrayBuffer !== 'function') {
    Object.defineProperty(Blob.prototype, 'arrayBuffer', {
      configurable: true,
      value(this: Blob) {
        return new Promise<ArrayBuffer>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as ArrayBuffer);
          reader.onerror = () => reject(reader.error);
          reader.readAsArrayBuffer(this);
        });
      },
    });
  }
});

describe('extractKasumiMetadata', () => {
  it('rejects keys that are not 32 bytes', async () => {
    await expect(
      extractKasumiMetadata(new Blob([new Uint8Array(44)]), new Uint8Array(31), 44),
    ).rejects.toThrow('Key must be 32 bytes');
  });

  it('rejects blobs smaller than the Kasumi header', async () => {
    await expect(
      extractKasumiMetadata(new Blob([new Uint8Array(43)]), new Uint8Array(32), 60),
    ).rejects.toThrow('Partial blob is too small to contain header');
  });

  it('authenticates an empty Drive file with no metadata', async () => {
    const { key, blob, expectedSize } = await encryptedBlob();
    const result = await extractKasumiMetadata(blob, key, expectedSize);

    expect(blob.size).toBe(60);
    expect(result).toMatchObject({
      metadata: null,
      recoveryEnvelope: null,
      dataOffset: 60,
      expectedSize: 0,
    });
    expect(result.associatedData).toHaveLength(44);
    await expect(extractKasumiMetadata(blob, new Uint8Array(32), expectedSize)).rejects.toThrow(
      'Failed to authenticate or decrypt Drive metadata',
    );
  });

  it('extracts and authenticates the embedded recovery envelope', async () => {
    const envelope = JSON.stringify({ fdk: 'wrapped-fdk', name: 'enc-name' });
    const file = new File([new Uint8Array(5)], 'sample.bin');
    const { key, blob, expectedSize } = await encryptedBlob('{"thumb":"x"}', file, envelope);

    const result = await extractKasumiMetadata(blob, key, expectedSize);
    expect(result.metadata).toBe('{"thumb":"x"}');
    expect(result.recoveryEnvelope).toBe(envelope);
    expect(result.associatedData).toHaveLength(44 + new TextEncoder().encode(envelope).length);
    await expect(readNaniRecoveryEnvelope(blob)).resolves.toEqual({
      fdk: 'wrapped-fdk',
      name: 'enc-name',
    });

    const tampered = new Uint8Array(await blob.arrayBuffer());
    tampered[45] = tampered[45]! ^ 0xff;
    await expect(extractKasumiMetadata(new Blob([tampered]), key, expectedSize)).rejects.toThrow(
      'Failed to authenticate or decrypt Drive metadata',
    );
  });

  it('rejects the retired numbered and unmarked layouts', async () => {
    const key = new Uint8Array(32);
    const encoded =
      'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABLQVMyDQAAAOMck7afkleydk9A+WUFbAcZpXGIg0huhPn8WJ/A';
    const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
    const kas2 = new Blob([bytes]);
    await expect(extractKasumiMetadata(kas2, key, kas2.size)).rejects.toThrow(
      'Formato de arquivo incompatível.',
    );
    const kas3 = new Blob([headerWithMagic('KAS3', 0) as BlobPart, new Uint8Array(16)]);
    await expect(extractKasumiMetadata(kas3, key, kas3.size)).rejects.toThrow(
      'Formato de arquivo incompatível.',
    );
    await expect(extractKasumiMetadata(new Blob([new Uint8Array(32)]), key, 32)).rejects.toThrow(
      'File corrupted or truncated',
    );
  });

  it('returns metadata together with the original plaintext size', async () => {
    const file = new File([new Uint8Array(9)], 'small.bin');
    const { key, blob, expectedSize } = await encryptedBlob('{"thumb":"x"}', file);
    const result = await extractKasumiMetadata(blob, key, expectedSize);

    expect(result.metadata).toBe('{"thumb":"x"}');
    expect(result.expectedSize).toBe(9);
  });

  it('rejects Drive metadata larger than the configured limit', async () => {
    const size = 3 * 1024 * 1024;
    const header = headerWithMagic('NANI', size);
    await expect(
      extractKasumiMetadata(new Blob([header as BlobPart]), new Uint8Array(32), 60 + size),
    ).rejects.toThrow('File corrupted or truncated');
  });

  it('reports the size needed to read a partial Drive metadata block', async () => {
    const { key, blob, expectedSize } = await encryptedBlob('{"thumb":"x"}');
    const read = extractKasumiMetadata(blob.slice(0, 44), key, expectedSize);
    await expect(read).rejects.toBeInstanceOf(IncompleteKasumiHeaderError);
    await expect(read).rejects.toMatchObject({ requiredBytes: expectedSize });
  });

  it('rejects changes to the Drive header, tag or ciphertext', async () => {
    const metadata = JSON.stringify({ thumb: 'x' });
    const { key, blob, expectedSize } = await encryptedBlob(metadata);
    for (const offset of [0, 44, 60]) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      bytes[offset] = bytes[offset]! ^ 0xff;
      await expect(extractKasumiMetadata(new Blob([bytes]), key, expectedSize)).rejects.toThrow(
        'Failed to authenticate or decrypt Drive metadata',
      );
    }
  });

  it('rejects size mismatches and invalid numeric inputs', async () => {
    const { key, blob, expectedSize } = await encryptedBlob();
    await expect(extractKasumiMetadata(blob, key, expectedSize + 1)).rejects.toThrow(
      'File corrupted or truncated',
    );
    await expect(extractKasumiMetadata(blob, key, -1)).rejects.toThrow(
      'File corrupted or truncated',
    );
    await expect(extractKasumiMetadata(blob, key, 1.5)).rejects.toThrow(
      'File corrupted or truncated',
    );
  });

  it('rejects any other container marker', async () => {
    const header = headerWithMagic('NOPE', 4);
    await expect(
      extractKasumiMetadata(new Blob([header as BlobPart]), new Uint8Array(32), 64),
    ).rejects.toThrow('Formato de arquivo incompatível.');
  });
});

describe('readNaniRecoveryEnvelope', () => {
  it('returns null when no recovery envelope is present', async () => {
    const { blob } = await encryptedBlob();
    await expect(readNaniRecoveryEnvelope(blob)).resolves.toBeNull();
  });

  it('rejects partial headers and invalid recovery payloads', async () => {
    await expect(readNaniRecoveryEnvelope(new Blob([new Uint8Array(10)]))).rejects.toBeInstanceOf(
      IncompleteKasumiHeaderError,
    );

    const invalid = headerWithMagic('NANI', 0, 0, generateBaseNonce(), 4);
    await expect(
      readNaniRecoveryEnvelope(new Blob([invalid as BlobPart, new Uint8Array([1, 2, 3, 4])])),
    ).rejects.toThrow('Invalid recovery envelope');

    const oversized = headerWithMagic('NANI', 0, 0, generateBaseNonce(), 32 * 1024);
    await expect(readNaniRecoveryEnvelope(new Blob([oversized as BlobPart]))).rejects.toThrow(
      'File corrupted or truncated',
    );
  });
});
