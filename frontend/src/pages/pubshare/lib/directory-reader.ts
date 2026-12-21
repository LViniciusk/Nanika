import type { FolderUploadSourceFile } from '@/features/file-transfer/model/folder-upload-tree';
export interface DirectoryHandleLike {
  kind: 'directory' | 'file';
  name: string;
  values?: () => AsyncIterable<DirectoryHandleLike>;
  getFile?: () => Promise<File>;
}

const MAX_DIRECTORY_WALK_DEPTH = 128;

export async function collectDirectory(
  directory: DirectoryHandleLike,
  prefix: string,
  files: FolderUploadSourceFile[],
  depth = 0,
): Promise<void> {
  if (!directory.values || depth >= MAX_DIRECTORY_WALK_DEPTH) return;
  for await (const entry of directory.values()) {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    try {
      if (entry.kind === 'directory') {
        await collectDirectory(entry, relativePath, files, depth + 1);
      } else if (entry.getFile) {
        files.push({ file: await entry.getFile(), relativePath });
      }
    } catch {
      // Ignora symlinks quebrados ou entradas ilegíveis sem abortar o restante da pasta.
    }
  }
}

export interface FileSystemEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (file: File) => void, error?: (error: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: FileSystemEntryLike[]) => void,
      error?: (error: unknown) => void,
    ) => void;
  };
}

function readEntryFile(entry: FileSystemEntryLike): Promise<File> {
  return new Promise((resolve, reject) => {
    if (!entry.file) return reject(new Error('File handle unavailable'));
    entry.file(resolve, reject);
  });
}

function readDirectoryEntries(entry: FileSystemEntryLike): Promise<FileSystemEntryLike[]> {
  return new Promise((resolve, reject) => {
    const reader = entry.createReader?.();
    if (!reader) {
      resolve([]);
      return;
    }
    const all: FileSystemEntryLike[] = [];
    const readBatch = () => {
      reader.readEntries((entries) => {
        if (entries.length === 0) {
          resolve(all);
          return;
        }
        all.push(...entries);
        readBatch();
      }, reject);
    };
    readBatch();
  });
}

export async function walkEntry(
  entry: FileSystemEntryLike,
  prefix: string,
  files: File[],
  folderSources: FolderUploadSourceFile[],
  depth = 0,
): Promise<void> {
  if (depth >= MAX_DIRECTORY_WALK_DEPTH) return;
  if (entry.isFile) {
    try {
      const file = await readEntryFile(entry);
      if (prefix) folderSources.push({ file, relativePath: `${prefix}/${entry.name}` });
      else files.push(file);
    } catch {
      // Ignora symlinks internos quebrados ou arquivos ilegíveis.
    }
    return;
  }
  if (!entry.isDirectory) return;
  const path = prefix ? `${prefix}/${entry.name}` : entry.name;
  let children: FileSystemEntryLike[];
  try {
    children = await readDirectoryEntries(entry);
  } catch {
    return;
  }
  for (const child of children) {
    await walkEntry(child, path, files, folderSources, depth + 1);
  }
}
