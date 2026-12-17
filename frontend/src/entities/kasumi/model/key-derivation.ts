import { argon2id } from '@noble/hashes/argon2.js';
import { blake2b } from '@noble/hashes/blake2.js';
import { blake3 } from '@noble/hashes/blake3.js';
import {
  IdentifierPurpose,
  KASUMI_ARGON2_MEMORY_KIB,
  KASUMI_ARGON2_PARALLELISM,
  KASUMI_ARGON2_PASSES,
  KASUMI_MIN_PASSWORD_SALT_SIZE,
  KASUMI_MIN_PASSWORD_SIZE,
  KASUMI_HASH_SIZE,
  KASUMI_KEY_SIZE,
  KasumiBridgeError,
  KeyPurpose,
  type HeadReference,
  type RemoteLayout,
} from './types';

const encoder = new TextEncoder();

const KEY_PURPOSE_DOMAINS: Record<KeyPurpose, string> = {
  [KeyPurpose.Content]: 'kasumi/v1/key/content',
  [KeyPurpose.History]: 'kasumi/v1/key/history',
  [KeyPurpose.Epoch]: 'kasumi/v1/key/epoch',
  [KeyPurpose.Journal]: 'kasumi/v1/key/journal',
  [KeyPurpose.RemoteIdentifier]: 'kasumi/v1/key/remote-id',
  [KeyPurpose.Pack]: 'kasumi/v1/key/pack',
  [KeyPurpose.Activity]: 'kasumi/v1/key/activity',
};

const IDENTIFIER_PURPOSE_DOMAINS: Record<IdentifierPurpose, string> = {
  [IdentifierPurpose.Content]: 'kasumi/v1/id/content',
  [IdentifierPurpose.Commit]: 'kasumi/v1/id/commit',
  [IdentifierPurpose.Epoch]: 'kasumi/v1/id/epoch',
  [IdentifierPurpose.Namespace]: 'kasumi/v1/id/namespace',
  [IdentifierPurpose.Pack]: 'kasumi/v1/id/pack',
};

const LOWER_HEX_64_RE = /^[0-9a-f]{64}$/;

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string, expectedBytes?: number): Uint8Array {
  if (hex.length % 2 !== 0) {
    throw new KasumiBridgeError('INVALID_ENCODING', 'Hex string must have even length.');
  }
  const byteLen = hex.length / 2;
  if (expectedBytes !== undefined && byteLen !== expectedBytes) {
    throw new KasumiBridgeError(
      'INVALID_ENCODING',
      `Expected ${expectedBytes} bytes (${expectedBytes * 2} hex chars), got ${byteLen} bytes.`,
    );
  }
  const out = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i += 1) {
    const hi = parseInt(hex[i * 2]!, 16);
    const lo = parseInt(hex[i * 2 + 1]!, 16);
    if (Number.isNaN(hi) || Number.isNaN(lo)) {
      throw new KasumiBridgeError('INVALID_ENCODING', 'Invalid hexadecimal character.');
    }
    out[i] = (hi << 4) | lo;
  }
  return out;
}

export function decodeMasterKeyHex(hex: string): Uint8Array {
  if (hex.length !== KASUMI_KEY_SIZE * 2) {
    throw new KasumiBridgeError(
      'INVALID_KEY',
      'KASUMI_MASTER_KEY must be exactly 64 hexadecimal characters.',
    );
  }
  try {
    return hexToBytes(hex, KASUMI_KEY_SIZE);
  } catch {
    throw new KasumiBridgeError(
      'INVALID_KEY',
      'KASUMI_MASTER_KEY contains non-hexadecimal character.',
    );
  }
}

export function assertValidMasterKey(masterKey: Uint8Array): void {
  if (masterKey.length !== KASUMI_KEY_SIZE) {
    throw new KasumiBridgeError(
      'INVALID_KEY',
      `Master key must be ${KASUMI_KEY_SIZE} bytes, got ${masterKey.length}.`,
    );
  }
}

export function blake3Hash(data: Uint8Array): Uint8Array {
  return blake3(data);
}

export function blake3Hex(data: Uint8Array): string {
  return bytesToHex(blake3(data));
}

export function deriveMasterKeyFromPassword(password: string, saltPassword: string): Uint8Array {
  const passBytes = encoder.encode(password);
  const saltBytes = encoder.encode(saltPassword);
  try {
    if (passBytes.length < KASUMI_MIN_PASSWORD_SIZE) {
      throw new KasumiBridgeError(
        'INVALID_KEY',
        `A frase do cofre deve ter pelo menos ${KASUMI_MIN_PASSWORD_SIZE} bytes.`,
      );
    }
    if (saltBytes.length < KASUMI_MIN_PASSWORD_SALT_SIZE) {
      throw new KasumiBridgeError(
        'INVALID_KEY',
        `O salt do cofre deve ter pelo menos ${KASUMI_MIN_PASSWORD_SALT_SIZE} bytes.`,
      );
    }
    return argon2id(passBytes, saltBytes, {
      t: KASUMI_ARGON2_PASSES,
      m: KASUMI_ARGON2_MEMORY_KIB,
      p: KASUMI_ARGON2_PARALLELISM,
      dkLen: KASUMI_KEY_SIZE,
    });
  } finally {
    passBytes.fill(0);
    saltBytes.fill(0);
  }
}

export function deriveKey(masterKey: Uint8Array, purpose: KeyPurpose): Uint8Array {
  assertValidMasterKey(masterKey);
  const domain = KEY_PURPOSE_DOMAINS[purpose];
  return blake2b(encoder.encode(domain), {
    key: masterKey,
    dkLen: KASUMI_KEY_SIZE,
  });
}

export function deriveIdentifier(
  masterKey: Uint8Array,
  purpose: IdentifierPurpose,
  value: Uint8Array,
): Uint8Array {
  const identifierKey = deriveKey(masterKey, KeyPurpose.RemoteIdentifier);
  try {
    const context = encoder.encode(IDENTIFIER_PURPOSE_DOMAINS[purpose]);
    const payload = new Uint8Array(context.length + value.length);
    payload.set(context, 0);
    payload.set(value, context.length);
    return blake2b(payload, {
      key: identifierKey,
      dkLen: KASUMI_HASH_SIZE,
    });
  } finally {
    identifierKey.fill(0);
  }
}

export function contentIdentifier(masterKey: Uint8Array, plaintextHash: Uint8Array): string {
  if (plaintextHash.length !== KASUMI_HASH_SIZE) {
    throw new KasumiBridgeError('INVALID_ENCODING', 'Plaintext hash must be 32 bytes.');
  }
  return bytesToHex(deriveIdentifier(masterKey, IdentifierPurpose.Content, plaintextHash));
}

export function packIdentifier(masterKey: Uint8Array, packHash: Uint8Array): string {
  if (packHash.length !== KASUMI_HASH_SIZE) {
    throw new KasumiBridgeError('INVALID_ENCODING', 'Pack hash must be 32 bytes.');
  }
  return bytesToHex(deriveIdentifier(masterKey, IdentifierPurpose.Pack, packHash));
}

export function commitIdentifier(masterKey: Uint8Array, canonicalCommit: Uint8Array): string {
  return bytesToHex(deriveIdentifier(masterKey, IdentifierPurpose.Commit, canonicalCommit));
}

export function epochIdentifier(masterKey: Uint8Array, canonicalEpoch: Uint8Array): string {
  return bytesToHex(deriveIdentifier(masterKey, IdentifierPurpose.Epoch, canonicalEpoch));
}

export function namespaceIdentifier(
  masterKey: Uint8Array,
  componentName: string,
  hexChars = 32,
): string {
  const fullHex = bytesToHex(
    deriveIdentifier(masterKey, IdentifierPurpose.Namespace, encoder.encode(componentName)),
  );
  if (hexChars >= fullHex.length) {
    return fullHex;
  }
  return fullHex.slice(0, hexChars);
}

export function deriveRemoteLayout(masterKey: Uint8Array): RemoteLayout {
  assertValidMasterKey(masterKey);
  const ns = (label: string, chars = 8) => namespaceIdentifier(masterKey, label, chars);
  const v1Hash = ns('v1', 4);
  const historyPrefix = `${ns('history')}/`;
  const gcPrefix = `${historyPrefix}${ns('gc')}/${v1Hash}/`;

  return {
    historyPrefix,
    commitsPrefix: `${historyPrefix}${ns('commits')}/`,
    headsPrefix: `${historyPrefix}${ns('heads')}/`,
    epochsPrefix: `${historyPrefix}${ns('epochs')}/${v1Hash}/`,
    gcPrefix,
    barrierIdentifier: `${gcPrefix}${ns('barrier')}`,
    barriersPrefix: `${gcPrefix}${ns('barriers')}/`,
    writersPrefix: `${gcPrefix}${ns('writers')}/`,
    probesPrefix: `${gcPrefix}${ns('probes')}/`,
    activityPrefix: `${ns('activity')}/${v1Hash}/`,
  };
}

export function parseHeadMarker(layout: RemoteLayout, identifier: string): HeadReference | null {
  if (!identifier.startsWith(layout.headsPrefix)) {
    return null;
  }
  const body = identifier.slice(layout.headsPrefix.length);
  if (body.length !== 129 || body[64] !== '-') {
    return null;
  }
  const commitId = body.slice(0, 64);
  const ciphertextId = body.slice(65);
  if (!LOWER_HEX_64_RE.test(commitId) || !LOWER_HEX_64_RE.test(ciphertextId)) {
    return null;
  }
  return { commitId, ciphertextId };
}

export function commitObjectPath(layout: RemoteLayout, reference: HeadReference): string {
  return `${layout.commitsPrefix}${reference.commitId}_${reference.ciphertextId}`;
}
