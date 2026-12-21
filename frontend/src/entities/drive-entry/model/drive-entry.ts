import { entryDateFormatter } from '@/shared/utils/entry-date';
import type { KasumiRangeHeader } from '@/shared/crypto/kasumi-metadata';
export function entryTimestamp(raw?: string): number | undefined {
  const timestamp = raw ? Date.parse(raw) : NaN;
  return Number.isNaN(timestamp) ? undefined : timestamp;
}

export function formatEntryDate(raw?: string): string | undefined {
  const parsed = entryTimestamp(raw);
  if (parsed === undefined) return undefined;
  return entryDateFormatter.format(parsed);
}

export interface DriveEntry {
  id: number;
  kind: 'file' | 'folder';
  encryptedName: string;
  decryptedName: string | null;
  encryptedIcon?: string | null;
  folderIcon?: string | null;
  parentId: number | null;
  sizeBytes: number;
  isHidden?: boolean;
  mimeType?: string;
  storageProvider?: string;
  externalStorageId?: number | null;
  encryptedFdk?: string;
  sizeFormatted?: string;
  modifiedAt?: string;
  deletedAt?: string;
  modifiedAtMs?: number;
  owner?: string;
  shareUuid?: string;
  hasActivePublicShare?: boolean;
  isTrashRoot?: boolean;
  shareFdk?: Uint8Array;
  loadSharedVideoHeader?: () => Promise<KasumiRangeHeader>;
  sharePassword?: string;
  shareExternalFileId?: string;
  shareGoogleApiKey?: string;
  pubsharePlaintext?: boolean;
  pubshareUrl?: string;
  pubshareDownloadUrl?: string;
  pubshareThumbnailUrl?: string;
}

export function getEntryKey(kind: 'file' | 'folder', id: number): string {
  return `${kind}-${id}`;
}
