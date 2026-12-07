/** Plaintext capacity of one encrypted Kasumi chunk. */
export const KASUMI_CHUNK_SIZE = 4 * 1024 * 1024;
export const KASUMI_NONCE_SIZE = 24;
export const KASUMI_MAC_SIZE = 16;
export const DRIVE_FILE_MARKER = 'NANI';
export const DRIVE_FILE_MARKER_OFFSET = KASUMI_NONCE_SIZE + 8;
export const KASUMI_MARKED_HEADER_SIZE = DRIVE_FILE_MARKER_OFFSET + 12;
export const KASUMI_METADATA_PREFIX_SIZE = KASUMI_MARKED_HEADER_SIZE + KASUMI_MAC_SIZE;
export const KASUMI_MAX_RECOVERY_SIZE = 16 * 1024;

/** Maximum metadata ciphertext that fits the 2 MiB header fetch boundary. */
export const KASUMI_MAX_METADATA_SIZE =
  2 * 1024 * 1024 - KASUMI_METADATA_PREFIX_SIZE - KASUMI_MAX_RECOVERY_SIZE;

export function deriveChunkNonce(
  baseNonce: Uint8Array,
  chunkIndex: number,
): Uint8Array<ArrayBuffer> {
  const nonce = new Uint8Array(baseNonce);
  let remaining = chunkIndex;
  for (let byte = 1; byte <= 8; byte += 1) {
    const position = KASUMI_NONCE_SIZE - byte;
    nonce[position] = nonce[position]! ^ (remaining & 0xff);
    remaining = Math.floor(remaining / 256);
  }
  return nonce;
}

export function deriveMetadataNonce(baseNonce: Uint8Array): Uint8Array<ArrayBuffer> {
  const nonce = new Uint8Array(baseNonce);
  for (let index = KASUMI_NONCE_SIZE - 8; index < KASUMI_NONCE_SIZE; index += 1) {
    nonce[index] = nonce[index]! ^ 0xff;
  }
  return nonce;
}

export function containerSizeFor(dataOffset: number, plaintextSize: number): number {
  return (
    dataOffset + plaintextSize + Math.ceil(plaintextSize / KASUMI_CHUNK_SIZE) * KASUMI_MAC_SIZE
  );
}
