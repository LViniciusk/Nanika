import { describe, expect, it } from 'vitest';
import {
  KASUMI_CHUNK_SIZE,
  KASUMI_METADATA_PREFIX_SIZE,
  KASUMI_MAX_METADATA_SIZE,
  KASUMI_MAX_RECOVERY_SIZE,
} from './kasumi-format';

describe('Kasumi format constants', () => {
  it('preserves the exact 4 MiB chunk capacity', () => {
    expect(KASUMI_CHUNK_SIZE).toBe(4 * 1024 * 1024);
    expect(KASUMI_CHUNK_SIZE).toBe(4_194_304);
  });

  it('preserves the fixed metadata prefix size of 60 bytes', () => {
    expect(KASUMI_METADATA_PREFIX_SIZE).toBe(60);
  });

  it('preserves the 16 KiB recovery envelope limit and 2 MiB header boundary', () => {
    expect(KASUMI_MAX_RECOVERY_SIZE).toBe(16 * 1024);
    expect(KASUMI_MAX_METADATA_SIZE).toBe(2 * 1024 * 1024 - 60 - 16 * 1024);
    expect(KASUMI_MAX_METADATA_SIZE).toBe(2_080_708);
  });
});
