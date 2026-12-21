import { describe, it, expect, afterEach, vi } from 'vitest';
import _sodium from 'libsodium-wrappers-sumo';
import goldenVectors from '@/shared/crypto/__fixtures__/angular-crypto-golden-vectors.json';

if (typeof Blob !== 'undefined' && typeof Blob.prototype.arrayBuffer !== 'function') {
  Blob.prototype.arrayBuffer = function arrayBuffer(this: Blob): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(this);
    });
  };
}
import {
  NONCE_SIZE,
  MAC_SIZE,
  KEY_SIZE,
  VAULT_KEY_SIZE,
  generateBaseNonce,
  hashName,
  encryptName,
  decryptName,
  encodeVaultKey,
  decodeVaultKey,
  wrapVaultKey,
  unwrapVaultKey,
  deriveChunkNonce,
  calculateEncryptedSize,
  encryptFileParts,
  decryptFileChunk,
  decryptFile,
} from '@/shared/crypto/kasumi-crypto';

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Test helper: intercepts crypto.getRandomValues strictly within test scope
 * to test deterministic golden vectors without exposing nonce parameters in production API.
 */
function withControlledNonce<T>(nonce: Uint8Array, fn: () => Promise<T>): Promise<T> {
  const spy = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation((buffer: any) => {
    if (buffer instanceof Uint8Array && buffer.length === NONCE_SIZE) {
      buffer.set(nonce);
      return buffer;
    }
    return buffer;
  });
  return fn().finally(() => {
    spy.mockRestore();
  });
}

describe('kasumi-crypto', () => {
  // NOTE: Intentionally NO beforeAll(await _sodium.ready) to prove cold-start safety!

  const fixedKey = new Uint8Array(32).fill(42);
  const fixedNonce = new Uint8Array(24).fill(7);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('cold-start initialization safety', () => {
    it('executes wrapVaultKey and unwrapVaultKey successfully on cold start without explicit readiness hooks', async () => {
      const testVaultKey = new Uint8Array(32).fill(0x3c);
      const testMasterKey = new Uint8Array(32).fill(0x7e);

      const wrapped = await wrapVaultKey(testVaultKey, testMasterKey);
      expect(typeof wrapped).toBe('string');
      expect(wrapped.length).toBeGreaterThan(40);

      const unwrapped = await unwrapVaultKey(wrapped, testMasterKey);
      expect(unwrapped).toEqual(testVaultKey);
    });

    it('encodes and decodes Vault Key using native Base64 synchronously without libsodium', () => {
      const key = new Uint8Array(32);
      for (let i = 0; i < 32; i++) key[i] = i * 2;

      const encoded = encodeVaultKey(key);
      expect(encoded).toBe(btoa(String.fromCharCode(...key)));
      expect(encoded.length).toBe(44);
      expect(encoded.endsWith('=')).toBe(true);

      const decoded = decodeVaultKey(encoded);
      expect(decoded).toEqual(key);
    });
  });

  describe('constants and nonce generation', () => {
    it('defines exact cryptographic parameters matching Kasumi specification', () => {
      expect(NONCE_SIZE).toBe(24);
      expect(MAC_SIZE).toBe(16);
      expect(KEY_SIZE).toBe(32);
      expect(VAULT_KEY_SIZE).toBe(32);
    });

    it('generates 24-byte random base nonces that differ on subsequent calls', () => {
      const n1 = generateBaseNonce();
      const n2 = generateBaseNonce();
      expect(n1.length).toBe(24);
      expect(n2.length).toBe(24);
      expect(n1).not.toEqual(n2);
    });
  });

  describe('public API signature strictness and nonce independence', () => {
    it('does not accept nonce or options parameter in public API signatures', () => {
      // Both functions must strictly accept only (name, key) and (vaultKey, masterKey)
      expect(encryptName.length).toBe(2);
      expect(wrapVaultKey.length).toBe(2);
    });

    it('generates independent random nonces on consecutive calls to encryptName', async () => {
      const cipher1 = await encryptName('arquivo.txt', fixedKey);
      const cipher2 = await encryptName('arquivo.txt', fixedKey);
      expect(cipher1).not.toBe(cipher2);
      // Nonce occupies the first 24 bytes (32 chars in Base64 URL-safe)
      expect(cipher1.substring(0, 32)).not.toBe(cipher2.substring(0, 32));
    });

    it('generates independent random nonces on consecutive calls to wrapVaultKey', async () => {
      const vaultKey = new Uint8Array(32).fill(1);
      const wrap1 = await wrapVaultKey(vaultKey, fixedKey);
      const wrap2 = await wrapVaultKey(vaultKey, fixedKey);
      expect(wrap1).not.toBe(wrap2);
      expect(wrap1.substring(0, 32)).not.toBe(wrap2.substring(0, 32));
    });
  });

  describe('interoperability with independent Angular Golden Vectors', () => {
    it('matches hashName with independent Angular golden vectors', async () => {
      for (const tc of goldenVectors.hash_name) {
        const vueHash = await hashName(tc.input);
        expect(vueHash).toBe(tc.base64_urlsafe_no_padding);
        expect(vueHash.length).toBe(43);
        expect(vueHash).not.toContain('=');
        expect(vueHash).not.toContain('+');
        expect(vueHash).not.toContain('/');
      }
    });

    it('encrypts name matching independent Angular golden vectors (Vue -> Angular)', async () => {
      for (const tc of goldenVectors.xchacha20_poly1305_name_encryption) {
        const key = fromHex(tc.key_hex);
        const nonce = fromHex(tc.nonce_hex);

        const cipherVue = await withControlledNonce(nonce, () => encryptName(tc.plaintext, key));
        expect(cipherVue).toBe(tc.ciphertext_base64_urlsafe);
      }
    });

    it('decrypts name matching independent Angular golden vectors (Angular -> Vue)', async () => {
      for (const tc of goldenVectors.xchacha20_poly1305_name_encryption) {
        const key = fromHex(tc.key_hex);
        const decrypted = await decryptName(tc.ciphertext_base64_urlsafe, key);
        expect(decrypted).toBe(tc.plaintext);
      }
    });

    it('wraps Vault Key matching independent Angular golden vectors (Vue -> Angular)', async () => {
      for (const tc of goldenVectors.vault_key_wrapping) {
        const vaultKey = fromHex(tc.vault_key_hex);
        const masterKey = fromHex(tc.master_key_hex);
        const nonce = fromHex(tc.nonce_hex);

        const wrapped = await withControlledNonce(nonce, () => wrapVaultKey(vaultKey, masterKey));
        expect(wrapped).toBe(tc.wrapped_base64_urlsafe);
      }
    });

    it('unwraps Vault Key matching independent Angular golden vectors (Angular -> Vue)', async () => {
      for (const tc of goldenVectors.vault_key_wrapping) {
        const masterKey = fromHex(tc.master_key_hex);
        const unwrapped = await unwrapVaultKey(tc.wrapped_base64_urlsafe, masterKey);

        expect(toHex(unwrapped)).toBe(tc.vault_key_hex);
        expect(encodeVaultKey(unwrapped)).toBe(tc.vault_key_base64);
      }
    });
  });

  describe('key zeroization and caller buffer safety', () => {
    it('wipes temporary realm copies without corrupting caller original key', async () => {
      const originalKey = new Uint8Array(32).fill(0xab);
      const snapshot = new Uint8Array(originalKey);

      const cipher = await encryptName('arquivo_secreto.pdf', originalKey);
      // Caller key MUST be intact and reusable!
      expect(originalKey).toEqual(snapshot);

      const decrypted = await decryptName(cipher, originalKey);
      expect(decrypted).toBe('arquivo_secreto.pdf');
      expect(originalKey).toEqual(snapshot);
    });

    it('preserves caller key intact even when decryption fails', async () => {
      const wrongKey = new Uint8Array(32).fill(0x11);
      const snapshot = new Uint8Array(wrongKey);

      await expect(decryptName('invalid-ciphertext', wrongKey)).rejects.toThrow();
      // Caller key must not have been modified
      expect(wrongKey).toEqual(snapshot);
    });
  });

  describe('Vault Key encoding and decoding strictness', () => {
    it('rejects keys with length !== 32 bytes on encodeVaultKey', () => {
      expect(() => encodeVaultKey(new Uint8Array(16))).toThrow(/32 bytes/);
      expect(() => encodeVaultKey(new Uint8Array(64))).toThrow(/32 bytes/);
      // @ts-expect-error - testing invalid argument
      expect(() => encodeVaultKey(null)).toThrow(/32 bytes/);
    });

    it('rejects malformed Base64 or non-32 byte payloads on decodeVaultKey', () => {
      expect(() => decodeVaultKey('')).toThrow(/invalid vault key format/i);
      expect(() => decodeVaultKey('   ')).toThrow(/invalid vault key format/i);
      expect(() => decodeVaultKey('not-valid-base64!!!')).toThrow(/Invalid Base64 encoded key/i);

      // Valid base64 but invalid length (16 bytes = 24 chars)
      const shortBase64 = btoa(String.fromCharCode(...new Uint8Array(16)));
      expect(() => decodeVaultKey(shortBase64)).toThrow(/Invalid Base64 encoded key/i);

      // Valid base64 but 64 bytes
      const longBase64 = btoa(String.fromCharCode(...new Uint8Array(64)));
      expect(() => decodeVaultKey(longBase64)).toThrow(/Invalid Base64 encoded key/i);
    });
  });

  describe('cryptographic integrity and error rejection', () => {
    it('fails when decrypted with the wrong 32-byte key', async () => {
      const wrongKey = new Uint8Array(32).fill(99);
      const cipher = await encryptName('secreto', fixedKey);

      await expect(decryptName(cipher, wrongKey)).rejects.toThrow();
      await expect(unwrapVaultKey(cipher, wrongKey)).rejects.toThrow();
    });

    it('fails when MAC is tampered', async () => {
      await _sodium.ready;
      const cipher = await withControlledNonce(fixedNonce, () => encryptName('secreto', fixedKey));
      const rawBytes = _sodium.from_base64(cipher, _sodium.base64_variants.URLSAFE_NO_PADDING);
      // Flip a bit in the MAC section (bytes 24..39)
      rawBytes[25] = (rawBytes[25] ?? 0) ^ 0x01;
      const tampered = _sodium.to_base64(rawBytes, _sodium.base64_variants.URLSAFE_NO_PADDING);

      await expect(decryptName(tampered, fixedKey)).rejects.toThrow();
    });

    it('fails when ciphertext is tampered', async () => {
      await _sodium.ready;
      const cipher = await withControlledNonce(fixedNonce, () => encryptName('secreto', fixedKey));
      const rawBytes = _sodium.from_base64(cipher, _sodium.base64_variants.URLSAFE_NO_PADDING);
      // Flip a bit in the ciphertext section (bytes 40..)
      rawBytes[41] = (rawBytes[41] ?? 0) ^ 0x01;
      const tampered = _sodium.to_base64(rawBytes, _sodium.base64_variants.URLSAFE_NO_PADDING);

      await expect(decryptName(tampered, fixedKey)).rejects.toThrow();
    });

    it('rejects truncated ciphertext (< 40 bytes)', async () => {
      await _sodium.ready;
      const shortBytes = new Uint8Array(39); // < 24 + 16
      const shortBase64 = _sodium.to_base64(shortBytes, _sodium.base64_variants.URLSAFE_NO_PADDING);

      await expect(decryptName(shortBase64, fixedKey)).rejects.toThrow(
        /Invalid ciphertext length/i,
      );
    });

    it('rejects invalid key lengths on encrypt and decrypt', async () => {
      const badKey = new Uint8Array(16);
      await expect(encryptName('teste', badKey)).rejects.toThrow(/32 bytes/);
      await expect(decryptName('valid-base64', badKey)).rejects.toThrow(/32 bytes/);
      await expect(wrapVaultKey(new Uint8Array(32), badKey)).rejects.toThrow(/32 bytes/);
      await expect(unwrapVaultKey('valid-base64', badKey)).rejects.toThrow(/32 bytes/);
    });

    it('rejects non-32-byte unwrapped vault key', async () => {
      // Encrypt a payload that is not a valid 32-byte vault key
      const fake16ByteVaultKey = btoa(String.fromCharCode(...new Uint8Array(16)));
      const wrapped = await encryptName(fake16ByteVaultKey, fixedKey);

      await expect(unwrapVaultKey(wrapped, fixedKey)).rejects.toThrow(
        /Invalid Base64 encoded key/i,
      );
    });
  });

  describe('Meu Drive file container', () => {
    const fixedKey = new Uint8Array(KEY_SIZE).fill(7);
    const content = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const metadata = JSON.stringify({ thumb: 'data:image/png;base64,AA==' });

    async function encrypt(file: File, withMetadata: boolean): Promise<Blob> {
      const parts: Blob[] = [];
      for await (const part of encryptFileParts(
        file,
        fixedKey,
        generateBaseNonce(),
        withMetadata ? metadata : undefined,
      )) {
        parts.push(part);
      }
      return new Blob(parts);
    }

    it('derives the chunk nonce by XORing the index into the last eight bytes', () => {
      const base = new Uint8Array(NONCE_SIZE).fill(0);
      const nonce = deriveChunkNonce(base, 1);
      expect(nonce[NONCE_SIZE - 1]).toBe(1);
      expect(nonce.subarray(0, NONCE_SIZE - 1)).toEqual(base.subarray(0, NONCE_SIZE - 1));
    });

    it('round-trips Drive metadata and rejects a tampered container', async () => {
      const file = new File([content], 'arquivo.bin');
      const encrypted = await encrypt(file, true);
      expect(encrypted.size).toBe(calculateEncryptedSize(content.length, metadata));

      const decrypted = await decryptFile(encrypted, fixedKey, encrypted.size);
      expect(new Uint8Array(await decrypted.arrayBuffer())).toEqual(content);

      const tampered = new Uint8Array(await encrypted.arrayBuffer());
      const last = tampered.length - 1;
      tampered[last] = (tampered[last] ?? 0) ^ 0xff;
      await expect(decryptFile(new Blob([tampered]), fixedKey, tampered.length)).rejects.toThrow(
        /Authentication failed/i,
      );
    });

    it('matches the Drive wire vector generated with the native libsodium API', async () => {
      const key = Uint8Array.from({ length: 32 }, (_, index) => index);
      const nonce = Uint8Array.from({ length: 24 }, (_, index) => index);
      const file = new File(['Nanika Drive'], 'arquivo.bin');
      const expected =
        '000102030405060708090a0b0c0d0e0f10111213141516170c000000000000004e414e4926000000' +
        '00000000482718d3ef547cd8cb9101e9a6d267a14888c6551a2f4c978ba14e361ada62a023951edd' +
        'fe86a4f1bea2318296cd033c685be873fb22fe64d0c9d6192f2745a9d54f453454eed0a36116fbb3' +
        'adea412d50ab';
      const parts: Blob[] = [];
      for await (const part of encryptFileParts(file, key, nonce, metadata)) parts.push(part);
      expect(toHex(new Uint8Array(await new Blob(parts).arrayBuffer()))).toBe(expected);
    });

    it('round-trips recovery envelope and rejects tampered recovery bytes', async () => {
      const recoveryEnvelope = JSON.stringify({ fdk: 'wrapped-fdk', name: 'enc-name' });
      const file = new File([content], 'arquivo.bin');
      const parts: Blob[] = [];
      for await (const part of encryptFileParts(
        file,
        fixedKey,
        generateBaseNonce(),
        metadata,
        undefined,
        recoveryEnvelope,
      )) {
        parts.push(part);
      }
      const encrypted = new Blob(parts);
      expect(encrypted.size).toBe(
        calculateEncryptedSize(content.length, metadata, recoveryEnvelope),
      );

      const decrypted = await decryptFile(encrypted, fixedKey, encrypted.size);
      expect(new Uint8Array(await decrypted.arrayBuffer())).toEqual(content);

      const tampered = new Uint8Array(await encrypted.arrayBuffer());
      tampered[45] = (tampered[45] ?? 0) ^ 0x01;
      await expect(decryptFile(new Blob([tampered]), fixedKey, tampered.length)).rejects.toThrow(
        /Failed to authenticate/i,
      );
    });

    it('decrypts a single chunk and rejects a wrong MAC', async () => {
      const file = new File([content], 'arquivo.bin');
      const parts: Blob[] = [];
      const baseNonce = generateBaseNonce();
      for await (const part of encryptFileParts(file, fixedKey, baseNonce)) parts.push(part);
      const encrypted = new Uint8Array(await new Blob(parts).arrayBuffer());
      const headerSize = 60;
      const associatedData = encrypted.slice(0, 44);
      const ciphertext = encrypted.slice(headerSize + MAC_SIZE);
      const mac = encrypted.slice(headerSize, headerSize + MAC_SIZE);

      const plaintext = await decryptFileChunk(
        ciphertext,
        mac,
        baseNonce,
        0,
        fixedKey,
        associatedData,
      );
      expect(plaintext).toEqual(content);
      const badMac = new Uint8Array(mac);
      badMac[0] = (badMac[0] ?? 0) ^ 0xff;
      await expect(
        decryptFileChunk(ciphertext, badMac, baseNonce, 0, fixedKey, associatedData),
      ).rejects.toThrow(/Authentication failed/i);
      associatedData[36] = 1;
      await expect(
        decryptFileChunk(ciphertext, mac, baseNonce, 0, fixedKey, associatedData),
      ).rejects.toThrow(/Authentication failed/i);
    });
  });
});

describe('NANI container contract', () => {
  const key = Uint8Array.from({ length: 32 }, (_, i) => i);
  const nonce = key.slice(0, 24);
  const envelope = '{"fdk":"wrapped","name":"encrypted"}';
  async function encoded(file: File, start = 0) {
    const parts: Blob[] = [];
    for await (const part of encryptFileParts(
      file,
      key,
      nonce,
      '{"thumb":"test"}',
      undefined,
      envelope,
      start,
    ))
      parts.push(part);
    return new Blob(parts);
  }
  it('matches independent PyNaCl and BLAKE3 vectors', async () => {
    const { driveFileDigest } = await import('./drive-file-secret');
    const file = new File(['Nanika'], 'test');
    expect(await driveFileDigest(file)).toBe('utBMnD4ZXJP9RcKOhJbST1pBPRsQdRXlcrQHuwCBzfI=');
    const bytes = await encoded(file);
    expect(toHex(new Uint8Array(await bytes.arrayBuffer()))).toBe(
      '000102030405060708090a0b0c0d0e0f101112131415161706000000000000004e414e4910000000240000007b2266646b223a2277726170706564222c226e616d65223a22656e63727970746564227d73b3678a3090779f7c7138b9e0c751004888c6551a2f4c978ba15e321dcf7ab486a7d3b7938d1697f7dbfe5069b2608dd0a36116fbb3',
    );
    expect((await decryptFile(bytes, key, bytes.size)).size).toBe(file.size);
  });
  it('seeks directly to the original nonce index across a split MAC or payload', async () => {
    const chunk = 4194304;
    const file = new File([new Uint8Array(chunk * 2 + 25).fill(9)], 'test');
    const full = await encoded(file);
    const header = calculateEncryptedSize(0, '{"thumb":"test"}', envelope);
    const firstRead = vi.spyOn(file, 'slice');
    for (const start of [header + chunk + 18, chunk * 2, full.size - 1]) {
      firstRead.mockClear();
      const tail = await encoded(file, start);
      expect(firstRead.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(chunk);
      expect(
        Buffer.from(await tail.arrayBuffer()).equals(
          Buffer.from(await full.slice(start).arrayBuffer()),
        ),
      ).toBe(true);
    }
    await expect(encoded(file, full.size + 1)).rejects.toThrow(/offset/);
  });
});
