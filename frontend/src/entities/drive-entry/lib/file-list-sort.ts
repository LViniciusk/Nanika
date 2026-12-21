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
  const sign = direction === 'asc' ? 1 : -1;
  const byKind = (a: DriveEntry, b: DriveEntry) =>
    a.kind === b.kind ? 0 : a.kind === 'folder' ? -1 : 1;
  if (column === 'type' || column === 'name') {
    // Keys live only as long as this sort. Never retain unlocked names.
    const keyed = entries.map((entry) => ({
      entry,
      key:
        column === 'type'
          ? fileTypeLabel(fileType(entry))
          : (entry.decryptedName ?? entry.encryptedName).toLowerCase(),
    }));
    keyed.sort((a, b) => {
      const group = byKind(a.entry, b.entry);
      if (group && foldersMode === 'top') return group;
      return sign * NAME_COLLATOR.compare(a.key, b.key) || group || a.entry.id - b.entry.id;
    });
    return keyed.map((row) => row.entry);
  }

  return [...entries].sort((a, b) => {
    const group = byKind(a, b);
    if (group && foldersMode === 'top') return group;
    if (column === 'modified') {
      if (a.modifiedAtMs === undefined && b.modifiedAtMs !== undefined) return 1;
      if (b.modifiedAtMs === undefined && a.modifiedAtMs !== undefined) return -1;
    }
    const cmp =
      column === 'size' ? a.sizeBytes - b.sizeBytes : (a.modifiedAtMs ?? 0) - (b.modifiedAtMs ?? 0);
    return sign * cmp || group || a.id - b.id;
  });
}
