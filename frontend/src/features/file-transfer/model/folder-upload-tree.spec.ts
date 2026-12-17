import { describe, it, expect } from 'vitest';
import { buildFolderUploadTree, parseDirectorySources } from './folder-upload-tree';

function file(name: string): File {
  return new File(['x'], name, { type: 'application/octet-stream' });
}

describe('folder upload tree', () => {
  it('parses and builds nested folders', () => {
    const sources = [
      { file: file('a.txt'), relativePath: 'root/a.txt' },
      { file: file('b.txt'), relativePath: 'root/sub/b.txt' },
    ];
    const tree = buildFolderUploadTree(
      parseDirectorySources(sources),
      (() => {
        let index = 0;
        return () => `ref-${++index}`;
      })(),
    );
    expect(tree.nodes.map((node) => [node.name, node.parentClientRef])).toEqual([
      ['root', null],
      ['sub', 'ref-1'],
    ]);
    expect(tree.files).toEqual([
      { file: sources[0]!.file, folderClientRef: 'ref-1' },
      { file: sources[1]!.file, folderClientRef: 'ref-2' },
    ]);
  });

  it('rejects invalid and duplicate paths', () => {
    expect(() =>
      parseDirectorySources([{ file: file('a.txt'), relativePath: '../a.txt' }]),
    ).toThrow(/inválido/i);
    expect(() =>
      parseDirectorySources([
        { file: file('a.txt'), relativePath: 'root/a.txt' },
        { file: file('a.txt'), relativePath: 'root/a.txt' },
      ]),
    ).toThrow(/duplicado/i);
  });
});
