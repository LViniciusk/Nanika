import { unzipSync } from 'fflate';

export const MAX_ARCHIVE_PREVIEW_BYTES = 50 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 2000;
export const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;

export interface ArchiveEntryItem {
  path: string;
  name: string;
  compressedSize: number;
  originalSize: number;
  isDirectory: boolean;
}

export interface ArchiveDirectorySummary {
  entries: ArchiveEntryItem[];
  fileCount: number;
  directoryCount: number;
  totalUncompressedBytes: number;
}

export function safeArchiveEntryFilename(entryPath: string): string {
  const cleaned = entryPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = cleaned.split('/').filter((part) => part && part !== '.' && part !== '..');
  return parts[parts.length - 1] ?? 'arquivo';
}

export interface ArchiveInspectLimits {
  maxEntries?: number;
  maxUncompressedBytes?: number;
}

export function inspectZipDirectory(
  bytes: Uint8Array,
  limits: ArchiveInspectLimits = {},
): ArchiveDirectorySummary {
  const maxEntries = limits.maxEntries ?? MAX_ARCHIVE_ENTRIES;
  const maxUncompressedBytes = limits.maxUncompressedBytes ?? MAX_ARCHIVE_UNCOMPRESSED_BYTES;
  const entries: ArchiveEntryItem[] = [];
  let fileCount = 0;
  let directoryCount = 0;
  let totalUncompressedBytes = 0;
  let limitError: Error | null = null;

  unzipSync(bytes, {
    filter: (info) => {
      if (limitError) return false;
      if (entries.length >= maxEntries) {
        limitError = new Error(
          `Este ZIP possui mais de ${maxEntries} itens e não pode ser inspecionado com segurança em memória.`,
        );
        return false;
      }

      const originalSize = Math.max(0, Number(info.originalSize) || 0);
      const compressedSize = Math.max(0, Number(info.size) || 0);
      const isDirectory = info.name.endsWith('/');

      if (!isDirectory) {
        totalUncompressedBytes += originalSize;
        if (totalUncompressedBytes > maxUncompressedBytes) {
          limitError = new Error(
            'O tamanho total descompactado deste ZIP excede o limite seguro de visualização.',
          );
          return false;
        }
        fileCount++;
      } else {
        directoryCount++;
      }

      entries.push({
        path: info.name,
        name: safeArchiveEntryFilename(info.name),
        compressedSize,
        originalSize,
        isDirectory,
      });
      return false;
    },
  });

  if (limitError) {
    throw limitError;
  }

  entries.sort((a, b) => a.path.localeCompare(b.path));
  return {
    entries,
    fileCount,
    directoryCount,
    totalUncompressedBytes,
  };
}

export function extractZipEntry(
  bytes: Uint8Array,
  targetPath: string,
  maxBytes = MAX_ARCHIVE_UNCOMPRESSED_BYTES,
): Uint8Array {
  let matchedSizeExceeded = false;
  const result = unzipSync(bytes, {
    filter: (info) => {
      if (info.name !== targetPath) return false;
      if ((Number(info.originalSize) || 0) > maxBytes) {
        matchedSizeExceeded = true;
        return false;
      }
      return true;
    },
  });

  if (matchedSizeExceeded) {
    throw new Error('O item selecionado excede o limite seguro para extração no navegador.');
  }

  const data = result[targetPath];
  if (!data) {
    throw new Error('Item não encontrado no arquivo ZIP.');
  }
  if (data.byteLength > maxBytes) {
    throw new Error('O item extraído excede o limite seguro de memória.');
  }
  return data;
}
