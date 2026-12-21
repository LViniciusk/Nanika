import { loadSodium } from './sodium';
import {
  containerSizeFor,
  deriveMetadataNonce,
  KASUMI_MAC_SIZE,
  DRIVE_FILE_MARKER,
  DRIVE_FILE_MARKER_OFFSET,
  KASUMI_MARKED_HEADER_SIZE,
  KASUMI_MAX_METADATA_SIZE,
  KASUMI_MAX_RECOVERY_SIZE,
  KASUMI_METADATA_PREFIX_SIZE,
  KASUMI_NONCE_SIZE,
} from './kasumi-format';

export interface NaniRecoveryEnvelope {
  fdk: string;
  name: string;
}

export interface KasumiMetadataResult {
  metadata: string | null;
  recoveryEnvelope: string | null;
  dataOffset: number;
  expectedSize: number;
  baseNonce: Uint8Array<ArrayBuffer>;
  associatedData: Uint8Array<ArrayBuffer>;
}

export interface KasumiRangeHeader extends KasumiMetadataResult {
  blob: Blob;
}

export class IncompleteKasumiHeaderError extends Error {
  constructor(
    readonly requiredBytes: number,
    message: string,
  ) {
    super(message);
  }
}

export async function extractKasumiMetadata(
  partialBlob: Blob,
  key: Uint8Array,
  expectedEncryptedSize: number,
): Promise<KasumiMetadataResult> {
  const { sodium: _sodium } = await loadSodium();
  if (key.length !== 32) throw new Error('Key must be 32 bytes');

  if (
    !Number.isSafeInteger(expectedEncryptedSize) ||
    expectedEncryptedSize < KASUMI_METADATA_PREFIX_SIZE
  ) {
    throw new Error('File corrupted or truncated');
  }
  if (partialBlob.size < KASUMI_MARKED_HEADER_SIZE) {
    throw new IncompleteKasumiHeaderError(
      KASUMI_MARKED_HEADER_SIZE,
      'Partial blob is too small to contain header',
    );
  }

  const fixedHeader = new Uint8Array(
    await partialBlob.slice(0, KASUMI_MARKED_HEADER_SIZE).arrayBuffer(),
  );
  const header = new DataView(fixedHeader.buffer);
  const expectedSize = Number(header.getBigUint64(KASUMI_NONCE_SIZE, true));
  if (!Number.isSafeInteger(expectedSize)) throw new Error('File corrupted or truncated');

  const marker = new TextDecoder().decode(
    fixedHeader.subarray(DRIVE_FILE_MARKER_OFFSET, DRIVE_FILE_MARKER_OFFSET + 4),
  );
  if (marker !== DRIVE_FILE_MARKER) throw new Error('Formato de arquivo incompatível.');

  const metadataSize = header.getUint32(DRIVE_FILE_MARKER_OFFSET + 4, true);
  const recoverySize = header.getUint32(DRIVE_FILE_MARKER_OFFSET + 8, true);
  const headerLength = KASUMI_MARKED_HEADER_SIZE + recoverySize;
  const dataOffset = headerLength + KASUMI_MAC_SIZE + metadataSize;
  if (
    metadataSize > KASUMI_MAX_METADATA_SIZE ||
    recoverySize > KASUMI_MAX_RECOVERY_SIZE ||
    containerSizeFor(dataOffset, expectedSize) !== expectedEncryptedSize
  ) {
    throw new Error('File corrupted or truncated');
  }
  if (partialBlob.size < dataOffset) {
    throw new IncompleteKasumiHeaderError(
      dataOffset,
      'Partial blob is too small to contain the full metadata block',
    );
  }

  const associatedData =
    recoverySize > 0
      ? new Uint8Array(await partialBlob.slice(0, headerLength).arrayBuffer())
      : fixedHeader;
  const baseNonce = associatedData.slice(0, KASUMI_NONCE_SIZE);

  const bytes = new Uint8Array(await partialBlob.slice(headerLength, dataOffset).arrayBuffer());
  let plaintext: Uint8Array | undefined;
  try {
    plaintext = _sodium.crypto_aead_xchacha20poly1305_ietf_decrypt_detached(
      null,
      bytes.subarray(KASUMI_MAC_SIZE),
      bytes.subarray(0, KASUMI_MAC_SIZE),
      associatedData,
      deriveMetadataNonce(baseNonce),
      key,
    );
    const metadata =
      plaintext.length > 0 ? new TextDecoder('utf-8', { fatal: true }).decode(plaintext) : null;
    const recoveryEnvelope =
      recoverySize > 0
        ? new TextDecoder('utf-8', { fatal: true }).decode(
            associatedData.subarray(KASUMI_MARKED_HEADER_SIZE),
          )
        : null;
    return { metadata, recoveryEnvelope, dataOffset, expectedSize, baseNonce, associatedData };
  } catch {
    throw new Error('Failed to authenticate or decrypt Drive metadata');
  } finally {
    plaintext?.fill(0);
  }
}

export async function readNaniRecoveryEnvelope(
  partialBlob: Blob,
): Promise<NaniRecoveryEnvelope | null> {
  if (partialBlob.size < KASUMI_MARKED_HEADER_SIZE) {
    throw new IncompleteKasumiHeaderError(
      KASUMI_MARKED_HEADER_SIZE,
      'Partial blob is too small to contain header',
    );
  }

  const fixedHeader = new Uint8Array(
    await partialBlob.slice(0, KASUMI_MARKED_HEADER_SIZE).arrayBuffer(),
  );
  const marker = new TextDecoder().decode(
    fixedHeader.subarray(DRIVE_FILE_MARKER_OFFSET, DRIVE_FILE_MARKER_OFFSET + 4),
  );
  if (marker !== DRIVE_FILE_MARKER) {
    throw new Error('Formato de arquivo incompatível.');
  }

  const recoverySize = new DataView(fixedHeader.buffer).getUint32(
    DRIVE_FILE_MARKER_OFFSET + 8,
    true,
  );
  if (recoverySize > KASUMI_MAX_RECOVERY_SIZE) {
    throw new Error('File corrupted or truncated');
  }
  if (recoverySize === 0) {
    return null;
  }

  const headerLength = KASUMI_MARKED_HEADER_SIZE + recoverySize;
  if (partialBlob.size < headerLength) {
    throw new IncompleteKasumiHeaderError(
      headerLength,
      'Partial blob is too small to contain the full recovery envelope',
    );
  }

  const recoveryBytes = new Uint8Array(
    await partialBlob.slice(KASUMI_MARKED_HEADER_SIZE, headerLength).arrayBuffer(),
  );
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(recoveryBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Invalid recovery envelope');
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof (parsed as { fdk?: unknown }).fdk !== 'string' ||
    !(parsed as { fdk: string }).fdk ||
    typeof (parsed as { name?: unknown }).name !== 'string' ||
    !(parsed as { name: string }).name
  ) {
    throw new Error('Invalid recovery envelope');
  }
  return {
    fdk: (parsed as { fdk: string }).fdk,
    name: (parsed as { name: string }).name,
  };
}
