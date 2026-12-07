import { SAFE_RASTER_IMAGE_MIMES } from '@/shared/utils/safe-media';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';

export type PreviewKind = 'image' | 'audio' | 'video' | 'text' | 'pdf' | 'table' | 'archive' | null;

const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif'];
const AUDIO_EXTENSIONS = ['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus'];
const VIDEO_EXTENSIONS = ['mp4', 'webm', 'ogv', 'mov', 'm4v', 'mkv', 'avi', 'mpg', 'mpeg'];
const TEXT_EXTENSIONS = new Set([
  'txt',
  'log',
  'json',
  'yaml',
  'yml',
  'toml',
  'ini',
  'env',
  'xml',
  'sql',
  'sh',
  'bash',
  'zsh',
  'py',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'vue',
  'c',
  'h',
  'cpp',
  'hpp',
  'cc',
  'cs',
  'go',
  'rs',
  'java',
  'kt',
  'rb',
  'php',
  'css',
  'scss',
  'less',
  'html',
  'htm',
  'md',
  'markdown',
  'conf',
  'cfg',
  'properties',
  'gitignore',
  'dockerignore',
  'editorconfig',
]);
const TEXT_MIME_TYPES = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/x-yaml',
  'application/yaml',
  'application/javascript',
  'application/x-javascript',
  'application/toml',
  'application/sql',
  'application/x-sh',
]);
const TRANSCODE_VIDEO_EXTENSIONS = new Set(['mkv', 'avi', 'mov', 'mpg', 'mpeg']);

export function getEntryExtension(entry: DriveEntry): string {
  const name = (entry.decryptedName ?? '').trim().toLowerCase();
  const dotIndex = name.lastIndexOf('.');
  return dotIndex >= 0 ? name.slice(dotIndex + 1) : '';
}

export function previewKind(entry: DriveEntry): PreviewKind {
  const baseMime = entry.mimeType?.split(';')[0]?.trim().toLowerCase() ?? '';
  const extension = getEntryExtension(entry);
  if (extension === 'svg' || baseMime === 'image/svg+xml' || baseMime.includes('svg')) {
    return null;
  }

  if (SAFE_RASTER_IMAGE_MIMES.has(baseMime)) return 'image';
  if (baseMime === 'application/pdf') return 'pdf';
  if (baseMime === 'text/csv' || baseMime === 'text/tab-separated-values') return 'table';
  if (baseMime.startsWith('audio/')) return 'audio';
  if (baseMime.startsWith('video/')) return 'video';
  if (baseMime.startsWith('text/') || TEXT_MIME_TYPES.has(baseMime)) {
    return 'text';
  }

  if (IMAGE_EXTENSIONS.includes(extension)) return 'image';
  if (extension === 'pdf') return 'pdf';
  if (extension === 'csv' || extension === 'tsv') return 'table';
  if (AUDIO_EXTENSIONS.includes(extension)) return 'audio';
  if (VIDEO_EXTENSIONS.includes(extension)) return 'video';
  if (TEXT_EXTENSIONS.has(extension)) return 'text';
  return null;
}

export function isMp4VideoEntry(entry: DriveEntry): boolean {
  const baseMime = entry.mimeType?.split(';')[0]?.trim().toLowerCase() ?? '';
  const extension = getEntryExtension(entry);
  return extension === 'mp4' || (!extension && baseMime === 'video/mp4');
}

export function needsVideoTranscodeFallback(entry: DriveEntry): boolean {
  if (previewKind(entry) !== 'video') return false;
  const extension = getEntryExtension(entry);
  if (TRANSCODE_VIDEO_EXTENSIONS.has(extension)) return true;
  const baseMime = entry.mimeType?.split(';')[0]?.trim().toLowerCase() ?? '';
  return (
    baseMime === 'video/x-matroska' ||
    baseMime === 'video/x-msvideo' ||
    baseMime === 'video/quicktime'
  );
}
