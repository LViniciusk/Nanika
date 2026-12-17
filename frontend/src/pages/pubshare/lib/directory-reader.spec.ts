import { describe, expect, it } from 'vitest';
import { collectDirectory, walkEntry, type FileSystemEntryLike } from './directory-reader';
import type { FolderUploadSourceFile } from '@/features/file-transfer/model/folder-upload-tree';

describe('directory selection', () => {
  it('continues after unavailable handles and reads successive drag batches', async () => {
    const files: FolderUploadSourceFile[] = [];
    const batches: FileSystemEntryLike[][] = [
      [{ name: 'bad', isDirectory: false, isFile: true }],
      [
        {
          name: 'ok.txt',
          isDirectory: false,
          isFile: true,
          file: (success) => success(new File(['ok'], 'ok.txt')),
        },
      ],
      [],
    ];
    await walkEntry(
      {
        name: 'root',
        isDirectory: true,
        isFile: false,
        createReader: () => ({ readEntries: (callback) => callback(batches.shift()!) }),
      },
      '',
      [],
      files,
    );
    expect(files.map((item) => item.relativePath)).toEqual(['root/ok.txt']);
  });
  it('preserves nested names and skips unreadable files with the directory picker', async () => {
    const files: FolderUploadSourceFile[] = [];
    await collectDirectory(
      {
        kind: 'directory',
        name: 'root',
        async *values() {
          yield {
            name: 'bad',
            kind: 'file' as const,
            getFile: async () => {
              throw Error('missing');
            },
          };
          yield {
            name: 'ação.txt',
            kind: 'file' as const,
            getFile: async () => new File(['data'], 'ação.txt'),
          };
        },
      },
      'dir',
      files,
    );
    expect(files.map((item) => item.relativePath)).toEqual(['dir/ação.txt']);
  });
});
