import { describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import {
  extractZipEntry,
  inspectZipDirectory,
  safeArchiveEntryFilename,
} from './archive-viewer-utils';

describe('archive-viewer-utils', () => {
  it('inspects ZIP directory without full decompression and extracts individual files safely', () => {
    const encoder = new TextEncoder();
    const archive = zipSync({
      'docs/readme.txt': encoder.encode('Olá Nanika'),
      'src/app.js': encoder.encode('console.log(1);'),
    });

    const summary = inspectZipDirectory(archive);
    expect(summary.fileCount).toBe(2);
    expect(summary.entries.map((entry) => entry.path)).toEqual(['docs/readme.txt', 'src/app.js']);

    const readmeBytes = extractZipEntry(archive, 'docs/readme.txt');
    expect(new TextDecoder().decode(readmeBytes)).toBe('Olá Nanika');
    expect(safeArchiveEntryFilename('../evil/sub/arquivo.txt')).toBe('arquivo.txt');
  });

  it('enforces max entries and uncompressed size ZIP-bomb guards', () => {
    const encoder = new TextEncoder();
    const archive = zipSync({
      'a.txt': encoder.encode('1234567890'),
      'b.txt': encoder.encode('1234567890'),
    });

    expect(() => inspectZipDirectory(archive, { maxEntries: 1 })).toThrow(/itens/);
    expect(() => inspectZipDirectory(archive, { maxUncompressedBytes: 15 })).toThrow(
      /limite seguro/,
    );
  });
});
