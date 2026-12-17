import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';
import type { authSession } from '@/entities/session/api/auth-session';

export interface UploadContext {
  client: ReturnType<typeof authSession.getApiClient>;
  fileId: number;
  file: File;
  fdk: Uint8Array;
  baseNonce: Uint8Array;
  metadata?: string;
  encryptedSize: number;
  onProgress?: (progress: TransferProgress) => void;
  control?: TransferControl;
  recoveryEnvelope?: string;
  preparedParts?: AsyncIterable<Blob>;
}

export interface TransferProgress {
  loaded: number;
  total: number;
}

export interface TransferControl {
  signal?: AbortSignal;
  shouldPause?: () => boolean;
  onUploadCompleted?: (entry: DriveEntry) => void;
  onUploadInitialized?: (upload: PendingUploadRef) => void;
  discardUploadOnAbort?: boolean;
}

export interface PendingUploadRef {
  id: number;
  provider: 'local' | 'google_drive';
}

export interface PendingUploadInfo {
  id: number;
  folder_id: number | null;
  encrypted_name: string;
  size_bytes: number;
  total_chunks: number;
  encrypted_fdk: string;
  uploaded_chunks_count: number;
  storage_provider?: 'local' | 'google_drive';
  external_storage_id?: number | null;
}

export function throwIfAborted(control?: TransferControl): void {
  if (control?.signal?.aborted) {
    throw new DOMException('Transferência cancelada.', 'AbortError');
  }
}

export async function waitWhilePaused(control?: TransferControl): Promise<void> {
  while (control?.shouldPause?.()) {
    throwIfAborted(control);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throwIfAborted(control);
}
