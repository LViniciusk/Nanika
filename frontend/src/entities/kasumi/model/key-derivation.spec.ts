import { describe, expect, it } from 'vitest';
import { IdentifierPurpose, KASUMI_KEY_SIZE, KasumiBridgeError, KeyPurpose } from './types';
import {
  blake3Hash,
  blake3Hex,
  bytesToHex,
  commitIdentifier,
  commitObjectPath,
  contentIdentifier,
  decodeMasterKeyHex,
  deriveIdentifier,
  deriveKey,
  deriveMasterKeyFromPassword,
  deriveRemoteLayout,
  epochIdentifier,
  hexToBytes,
  namespaceIdentifier,
  packIdentifier,
  parseHeadMarker,
} from './key-derivation';

const TEST_MASTER_KEY_HEX = '00112233445566778899aabbccddeeff0123456789abcdef0011223344556677';

describe('kasumi-bridge key-derivation', () => {
  it('decodes valid 64-char hex master key and rejects invalid inputs', () => {
    const key = decodeMasterKeyHex(TEST_MASTER_KEY_HEX);
    expect(key).toBeInstanceOf(Uint8Array);
    expect(key.length).toBe(KASUMI_KEY_SIZE);
    expect(bytesToHex(key)).toBe(TEST_MASTER_KEY_HEX);

    expect(() => decodeMasterKeyHex('abcd')).toThrowError(KasumiBridgeError);
    expect(() => decodeMasterKeyHex('zz'.repeat(32))).toThrowError(KasumiBridgeError);
    expect(() => hexToBytes('abc')).toThrowError(KasumiBridgeError);
  });

  it('computes BLAKE3 digests deterministically', () => {
    const emptyHex = blake3Hex(new Uint8Array(0));
    expect(emptyHex).toBe('af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262');
    expect(blake3Hash(new TextEncoder().encode('abc')).length).toBe(32);
  });

  it('derives distinct 32-byte subkeys for every KeyPurpose', () => {
    const masterKey = decodeMasterKeyHex(TEST_MASTER_KEY_HEX);
    const purposes = Object.values(KeyPurpose);
    const derived = new Set<string>();

    for (const purpose of purposes) {
      const subkey = deriveKey(masterKey, purpose);
      expect(subkey.length).toBe(32);
      derived.add(bytesToHex(subkey));
    }

    expect(derived.size).toBe(purposes.length);
    // Repeated derivation is deterministic
    expect(bytesToHex(deriveKey(masterKey, KeyPurpose.Pack))).toBe(
      bytesToHex(deriveKey(masterKey, KeyPurpose.Pack)),
    );
  });

  it('derives domain-separated keyed BLAKE2b remote identifiers', () => {
    const masterKey = decodeMasterKeyHex(TEST_MASTER_KEY_HEX);
    const sampleHash = blake3Hash(new TextEncoder().encode('hello kasumi'));

    const cId = contentIdentifier(masterKey, sampleHash);
    const pId = packIdentifier(masterKey, sampleHash);
    const comId = commitIdentifier(masterKey, sampleHash);
    const epId = epochIdentifier(masterKey, sampleHash);
    const nsId = namespaceIdentifier(masterKey, 'history', 8);

    expect(cId).toMatch(/^[0-9a-f]{64}$/);
    expect(pId).toMatch(/^[0-9a-f]{64}$/);
    expect(comId).toMatch(/^[0-9a-f]{64}$/);
    expect(epId).toMatch(/^[0-9a-f]{64}$/);
    expect(nsId).toMatch(/^[0-9a-f]{8}$/);

    // Identical raw input yields completely distinct IDs across IdentifierPurpose
    const idSet = new Set([cId, pId, comId, epId]);
    expect(idSet.size).toBe(4);

    // Different master keys produce different identifiers
    const otherKey = decodeMasterKeyHex('ff'.repeat(32));
    expect(contentIdentifier(otherKey, sampleHash)).not.toBe(cId);
    expect(bytesToHex(deriveIdentifier(masterKey, IdentifierPurpose.Content, sampleHash))).toBe(
      cId,
    );
  });

  it('derives remote layout prefixes and parses head markers + commit paths', () => {
    const masterKey = decodeMasterKeyHex(TEST_MASTER_KEY_HEX);
    const layout = deriveRemoteLayout(masterKey);

    expect(layout).toMatchObject({
      historyPrefix: '4a3a150e/',
      commitsPrefix: '4a3a150e/807e2b5c/',
      headsPrefix: '4a3a150e/c55333d7/',
      epochsPrefix: '4a3a150e/59b7ee0c/9a35/',
      activityPrefix: '332abfc2/9a35/',
    });

    const commitId = 'a'.repeat(64);
    const ciphertextId = 'b'.repeat(64);
    const markerPath = `${layout.headsPrefix}${commitId}-${ciphertextId}`;
    const parsed = parseHeadMarker(layout, markerPath);
    expect(parsed).toEqual({ commitId, ciphertextId });
    expect(commitObjectPath(layout, parsed!)).toBe(
      `${layout.commitsPrefix}${commitId}_${ciphertextId}`,
    );

    expect(parseHeadMarker(layout, 'wrong/prefix')).toBeNull();
    expect(
      parseHeadMarker(layout, `${layout.headsPrefix}${'A'.repeat(64)}-${ciphertextId}`),
    ).toBeNull();
  });

  it('derives 32-byte master key from password and salt using Argon2id (supports >16 byte salts)', () => {
    expect(() => deriveMasterKeyFromPassword('short', '0123456789abcdef')).toThrowError(
      'A frase do cofre deve ter pelo menos 12 bytes.',
    );
    expect(() => deriveMasterKeyFromPassword('long-password-123', 'short-salt')).toThrowError(
      'O salt do cofre deve ter pelo menos 16 bytes.',
    );

    const key16 = deriveMasterKeyFromPassword('correct-horse-battery', 'salt-value-16byt');
    const key24 = deriveMasterKeyFromPassword('correct-horse-battery', 'salt-value-24-bytes-long');
    expect(key16.length).toBe(32);
    expect(key24.length).toBe(32);
    expect(bytesToHex(key16)).not.toBe(bytesToHex(key24));
    expect(
      bytesToHex(deriveMasterKeyFromPassword('correct-horse-battery', 'salt-value-16byt')),
    ).toBe(bytesToHex(key16));
  });
});
