import { describe, it, expect } from 'vitest';
import { sortEntries } from './file-list-sort';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';

describe('file-list-sort', () => {
  it('sorts by the displayed file type', () => {
    const [text, folder, document] = sampleEntries;
    expect(
      sortEntries([text!, folder!, document!], 'type', 'asc', 'mixed').map((item) => item.id),
    ).toEqual([3, 2, 1]);
  });

  it('sorts by the original timestamp across years and keeps missing dates last', () => {
    const older = {
      ...sampleEntries[0]!,
      modifiedAt: '31/12/2025',
      modifiedAtMs: Date.UTC(2025, 11, 31),
    };
    const newer = {
      ...sampleEntries[2]!,
      modifiedAt: '01/01/2026',
      modifiedAtMs: Date.UTC(2026, 0, 1),
    };
    const undated = { ...sampleEntries[1]!, kind: 'file' as const };
    const input = [newer, undated, older];
    expect(sortEntries(input, 'modified', 'asc').map((item) => item.id)).toEqual([1, 3, 2]);
    expect(sortEntries(input, 'modified', 'desc').map((item) => item.id)).toEqual([3, 1, 2]);
  });

  const sampleEntries: DriveEntry[] = [
    {
      id: 1,
      kind: 'file',
      encryptedName: 'enc1',
      decryptedName: 'zebra.txt',
      parentId: null,
      sizeBytes: 100,
    },
    {
      id: 2,
      kind: 'folder',
      encryptedName: 'enc2',
      decryptedName: 'Projetos',
      parentId: null,
      sizeBytes: 0,
    },
    {
      id: 3,
      kind: 'file',
      encryptedName: 'enc3',
      decryptedName: 'alpha.doc',
      parentId: null,
      sizeBytes: 5000,
    },
    {
      id: 4,
      kind: 'folder',
      encryptedName: 'enc4',
      decryptedName: 'Arquivos 📁',
      parentId: null,
      sizeBytes: 0,
    },
    {
      id: 5,
      kind: 'file',
      encryptedName: 'enc5',
      decryptedName: 'beta.png',
      parentId: null,
      sizeBytes: 200,
    },
  ];

  it('returns empty array when given empty array', () => {
    expect(sortEntries([], 'name', 'asc')).toEqual([]);
  });

  it('does not mutate the original array', () => {
    const clone = [...sampleEntries];
    sortEntries(clone, 'name', 'asc');
    expect(clone[0]?.id).toBe(sampleEntries[0]?.id);
  });

  it('sorts by name ascending with folders first (top)', () => {
    const sorted = sortEntries(sampleEntries, 'name', 'asc', 'top');
    // Folders first: Arquivos 📁, Projetos
    // Then files: alpha.doc, beta.png, zebra.txt
    expect(sorted.map((e) => e.decryptedName)).toEqual([
      'Arquivos 📁',
      'Projetos',
      'alpha.doc',
      'beta.png',
      'zebra.txt',
    ]);
  });

  it('sorts by name descending with folders first (top)', () => {
    const sorted = sortEntries(sampleEntries, 'name', 'desc', 'top');
    // Folders first, descending: Projetos, Arquivos 📁
    // Then files, descending: zebra.txt, beta.png, alpha.doc
    expect(sorted.map((e) => e.decryptedName)).toEqual([
      'Projetos',
      'Arquivos 📁',
      'zebra.txt',
      'beta.png',
      'alpha.doc',
    ]);
  });

  it('sorts by size ascending with folders first (top)', () => {
    const sorted = sortEntries(sampleEntries, 'size', 'asc', 'top');
    // Folders (0 bytes), then files 100, 200, 5000
    expect(sorted.slice(0, 2).every((e) => e.kind === 'folder')).toBe(true);
    expect(sorted.slice(2).map((e) => e.sizeBytes)).toEqual([100, 200, 5000]);
  });

  it('sorts by size descending with folders first (top)', () => {
    const sorted = sortEntries(sampleEntries, 'size', 'desc', 'top');
    // Folders still first (top mode), then files 5000, 200, 100
    expect(sorted.slice(0, 2).every((e) => e.kind === 'folder')).toBe(true);
    expect(sorted.slice(2).map((e) => e.sizeBytes)).toEqual([5000, 200, 100]);
  });

  it('sorts mixed mode by name without separating folders', () => {
    const sorted = sortEntries(sampleEntries, 'name', 'asc', 'mixed');
    expect(sorted.map((e) => e.decryptedName)).toEqual([
      'alpha.doc',
      'Arquivos 📁',
      'beta.png',
      'Projetos',
      'zebra.txt',
    ]);
  });

  it('falls back to encryptedName when decryptedName is null', () => {
    const entries: DriveEntry[] = [
      {
        id: 1,
        kind: 'file',
        encryptedName: 'zzz_enc',
        decryptedName: null,
        parentId: null,
        sizeBytes: 10,
      },
      {
        id: 2,
        kind: 'file',
        encryptedName: 'aaa_enc',
        decryptedName: null,
        parentId: null,
        sizeBytes: 20,
      },
    ];
    const sorted = sortEntries(entries, 'name', 'asc', 'mixed');
    expect(sorted.map((e) => e.id)).toEqual([2, 1]);
  });
});
