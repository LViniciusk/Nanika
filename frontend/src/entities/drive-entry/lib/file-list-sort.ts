import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';

export type FileSortColumn = 'name' | 'size' | 'type' | 'modified';
export type SortDirection = 'asc' | 'desc';
export type FoldersMode = 'top' | 'mixed';

const NAME_COLLATOR = new Intl.Collator();

export function fileType(entry: DriveEntry): string {
  if (entry.kind === 'folder') return 'folder';
  const name = (entry.decryptedName || '').toLowerCase();
  if (/\.(png|jpe?g|gif|webp|avif|svg|bmp)$/i.test(name)) return 'image';
  if (/\.(mp4|webm|mkv|mov|avi|m4v|ogv)$/i.test(name)) return 'video';
  if (/\.(mp3|wav|ogg|flac|m4a)$/i.test(name)) return 'audio';
  if (/\.pdf$/i.test(name)) return 'pdf';
  if (/\.(docx?|odt|rtf)$/i.test(name)) return 'doc';
  if (/\.(txt|md|log|json|xml|ya?ml|ini|conf)$/i.test(name)) return 'text';
  if (/\.(xlsx?|csv|ods)$/i.test(name)) return 'spreadsheet';
  if (/\.(zip|rar|7z|tar|gz|bz2|xz|iso)$/i.test(name)) return 'archive';
  return 'default';
}

const TYPE_LABELS: Record<string, string> = {
  folder: 'Pasta',
  image: 'Imagem',
  video: 'Vídeo',
  audio: 'Áudio',
  pdf: 'PDF',
  doc: 'Documento',
  text: 'Texto',
  spreadsheet: 'Planilha',
  archive: 'Arquivo compactado',
  default: 'Arquivo',
};

export function fileTypeLabel(type: string): string {
  return TYPE_LABELS[type] ?? 'Arquivo';
}

export function sortEntries(
  entries: readonly DriveEntry[],
  column: FileSortColumn,
  direction: SortDirection,
  foldersMode: FoldersMode = 'top',
): DriveEntry[] {
  const sorted = [...entries].sort((a, b) => {
    // 1. Folders mode 'top'
    if (foldersMode === 'top' && a.kind !== b.kind) {
      return a.kind === 'folder' ? -1 : 1;
    }

    // 2. Column comparison
    let cmp = 0;
    if (column === 'size') {
      cmp = a.sizeBytes - b.sizeBytes;
    } else if (column === 'type') {
      cmp = NAME_COLLATOR.compare(fileTypeLabel(fileType(a)), fileTypeLabel(fileType(b)));
    } else if (column === 'modified') {
      if (a.modifiedAtMs === undefined && b.modifiedAtMs !== undefined) return 1;
      if (b.modifiedAtMs === undefined && a.modifiedAtMs !== undefined) return -1;
      cmp = (a.modifiedAtMs ?? 0) - (b.modifiedAtMs ?? 0);
    } else {
      const nameA = (a.decryptedName ?? a.encryptedName).toLowerCase();
      const nameB = (b.decryptedName ?? b.encryptedName).toLowerCase();
      cmp = NAME_COLLATOR.compare(nameA, nameB);
    }

    if (cmp !== 0) {
      return direction === 'asc' ? cmp : -cmp;
    }

    // Deterministic tie-breaker
    if (a.kind !== b.kind) {
      return a.kind === 'folder' ? -1 : 1;
    }
    return a.id - b.id;
  });

  return sorted;
}
