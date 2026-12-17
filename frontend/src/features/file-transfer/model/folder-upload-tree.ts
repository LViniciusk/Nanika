export interface FolderUploadSourceFile {
  file: File;
  relativePath: string;
}

export interface FolderUploadFile {
  file: File;
  segments: string[];
}

export interface FolderUploadNode {
  clientRef: string;
  parentClientRef: string | null;
  name: string;
}

export interface FolderUploadTree {
  nodes: FolderUploadNode[];
  files: Array<{ file: File; folderClientRef: string | null }>;
}

const FOLDER_BATCH_LIMIT = 1000;
const FOLDER_TREE_DEPTH_LIMIT = 128;

export function parseDirectorySources(
  sources: readonly FolderUploadSourceFile[],
): FolderUploadFile[] {
  const paths = new Set<string>();
  return sources.map((source) => {
    const { file, relativePath } = source;
    if (
      !relativePath ||
      relativePath.startsWith('/') ||
      relativePath.startsWith('\\') ||
      /^[A-Za-z]:[\\/]/.test(relativePath) ||
      relativePath.includes('\0')
    ) {
      throw new Error('Caminho de pasta inválido');
    }
    const segments = relativePath.split(/[\\/]/);
    if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
      throw new Error('Caminho de pasta inválido');
    }
    if (segments.at(-1) !== file.name || segments.length > FOLDER_TREE_DEPTH_LIMIT) {
      throw new Error('Caminho de pasta inválido');
    }
    const normalized = segments.join('/');
    if (paths.has(normalized)) throw new Error('Caminho de arquivo duplicado');
    paths.add(normalized);
    return { file, segments };
  });
}

function randomReference(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function buildFolderUploadTree(
  files: readonly FolderUploadFile[],
  referenceFactory: () => string = randomReference,
): FolderUploadTree {
  const nodes: FolderUploadNode[] = [];
  const byParentAndName = new Map<string, FolderUploadNode>();
  const resultFiles: FolderUploadTree['files'] = [];

  for (const item of files) {
    let parentClientRef: string | null = null;
    for (const name of item.segments.slice(0, -1)) {
      const key = `${parentClientRef ?? 'root'}\n${name}`;
      let node = byParentAndName.get(key);
      if (!node) {
        node = { clientRef: referenceFactory(), parentClientRef, name };
        byParentAndName.set(key, node);
        nodes.push(node);
        if (nodes.length > FOLDER_BATCH_LIMIT) {
          throw new Error('A seleção excede o limite de pastas');
        }
      }
      parentClientRef = node.clientRef;
    }
    resultFiles.push({ file: item.file, folderClientRef: parentClientRef });
  }

  return { nodes, files: resultFiles };
}
