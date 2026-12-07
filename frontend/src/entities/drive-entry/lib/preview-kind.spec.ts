import { describe, expect, it } from 'vitest';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';
import { isMp4VideoEntry, needsVideoTranscodeFallback, previewKind } from './preview-kind';

function entry(overrides: Partial<DriveEntry>): DriveEntry {
  return {
    id: 1,
    kind: 'file',
    encryptedName: 'enc',
    decryptedName: 'file',
    parentId: null,
    sizeBytes: 1,
    ...overrides,
  };
}

describe('previewKind', () => {
  it.each([
    ['image/png', 'arquivo.png', 'image'],
    ['image/svg+xml', 'sem-extensao', null],
    ['audio/mpeg', 'audio.bin', 'audio'],
    ['video/mp4', 'video.bin', 'video'],
    ['text/plain', 'nota.txt', 'text'],
    ['application/json', 'dados.bin', 'text'],
    ['application/pdf', 'doc.pdf', 'pdf'],
    ['text/csv', 'planilha.bin', 'table'],
    ['text/tab-separated-values', 'dados.bin', 'table'],
    ['application/zip', 'pacote.bin', null],
  ] as const)('maps MIME type %s to %s', (mimeType, name, expected) => {
    expect(previewKind(entry({ mimeType, decryptedName: name }))).toBe(expected);
  });

  it.each([
    ['foto.PNG', 'image'],
    ['foto.jpeg', 'image'],
    ['foto.avif', 'image'],
    ['trilha.mp3', 'audio'],
    ['trilha.opus', 'audio'],
    ['filme.mkv', 'video'],
    ['filme.m4v', 'video'],
    ['notas.txt', 'text'],
    ['script.TS', 'text'],
    ['readme.md', 'text'],
    ['relatorio.PDF', 'pdf'],
    ['tabela.CSV', 'table'],
    ['dados.tsv', 'table'],
    ['backup.ZIP', null],
  ] as const)('falls back to extension %s', (decryptedName, expected) => {
    expect(previewKind(entry({ decryptedName, mimeType: 'application/octet-stream' }))).toBe(
      expected,
    );
  });

  it('uses the last extension and ignores casing', () => {
    expect(previewKind(entry({ decryptedName: 'backup.foto.JPG' }))).toBe('image');
  });

  it('does not use the encrypted name as a preview hint', () => {
    expect(previewKind(entry({ decryptedName: 'arquivo.bin', encryptedName: 'foto.png' }))).toBe(
      null,
    );
  });

  it('returns null for unsupported types and names without extension', () => {
    expect(
      previewKind(entry({ mimeType: 'application/octet-stream', decryptedName: 'vector.svg' })),
    ).toBe(null);
    expect(previewKind(entry({ mimeType: 'image/png', decryptedName: 'vector.svg' }))).toBe(null);
    expect(previewKind(entry({ mimeType: 'image/tiff', decryptedName: 'scan.tiff' }))).toBe(null);
    expect(previewKind(entry({ mimeType: 'image/heic', decryptedName: 'photo.heic' }))).toBe(null);
    expect(previewKind(entry({ mimeType: '', decryptedName: 'README' }))).toBe(null);
  });

  it('parses MIME parameters and identifies transcode-needed vs MP4 videos', () => {
    expect(
      previewKind(entry({ mimeType: 'image/jpeg; charset=binary', decryptedName: 'arquivo' })),
    ).toBe('image');
    expect(isMp4VideoEntry(entry({ mimeType: 'video/mp4', decryptedName: 'clip.mp4' }))).toBe(true);
    expect(
      needsVideoTranscodeFallback(
        entry({ mimeType: 'application/octet-stream', decryptedName: 'filme.mkv' }),
      ),
    ).toBe(true);
    expect(
      needsVideoTranscodeFallback(entry({ mimeType: 'video/mp4', decryptedName: 'clip.mp4' })),
    ).toBe(false);
  });

  it('handles missing MIME type and decrypted name', () => {
    const missing = {
      ...entry({}),
      mimeType: undefined,
      decryptedName: undefined,
    } as unknown as DriveEntry;
    expect(previewKind(missing)).toBe(null);
  });
});
