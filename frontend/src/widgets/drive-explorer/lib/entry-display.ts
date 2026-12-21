const ENTRY_ICONS: Record<string, string> = {
  folder: 'folder',
  pdf: 'picture_as_pdf',
  image: 'image',
  doc: 'description',
  text: 'description',
  spreadsheet: 'table_chart',
  archive: 'folder_zip',
  video: 'movie',
  audio: 'audio_file',
  default: 'insert_drive_file',
};

export function truncateDisplayName(value: string, max = 15): string {
  return value.length > max ? `${value.slice(0, max)}...` : value;
}

export function obfuscateDisplayValue(value: string | number | undefined): string {
  if (value === undefined || value === null || value === '—') return '—';
  try {
    const bytes = new TextEncoder().encode(String(value));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return truncateDisplayName(btoa(binary));
  } catch {
    return '—';
  }
}

export function iconNameForFileType(fileType: string): string {
  return ENTRY_ICONS[fileType] ?? 'insert_drive_file';
}

export function formatStoragePercentage(sizeBytes: number, maxBytes: number): string {
  if (maxBytes === 0) return '0%';
  const percent = (sizeBytes / maxBytes) * 100;
  if (percent < 0.01 && sizeBytes > 0) return '<0.01%';
  return `${percent.toFixed(2)}%`;
}
