import { authSession } from '@/entities/session/api/auth-session';
import { appConfig, getUploadApiUrl } from '@/shared/config/app-config';
import {
  decodeDriveFileKey,
  driveFileDigest,
  parseDriveFileSecret,
  wrapDriveFileSecret,
} from '@/shared/crypto/drive-file-secret';
import {
  calculateEncryptedSize,
  decryptFileChunk,
  encryptFileParts,
  generateBaseNonce,
  hashName,
  MAC_SIZE,
} from '@/shared/crypto/kasumi-crypto';
import { KASUMI_CHUNK_SIZE, KASUMI_METADATA_PREFIX_SIZE } from '@/shared/crypto/kasumi-format';
import {
  extractKasumiMetadata,
  IncompleteKasumiHeaderError,
} from '@/shared/crypto/kasumi-metadata';
import { vaultSession } from '@/entities/vault/model/vault-session';
import { driveApi } from '@/entities/drive-entry/api/drive-api';
import { ApiError } from '@/shared/api/api-client';
import { videoTranscoder } from '@/entities/drive-entry/lib/video-transcoder';
import {
  DRIVE_CHUNK_REQUEST_DEADLINE_MS,
  DRIVE_CONTROL_REQUEST_DEADLINE_MS,
  withDeadlineSignal,
} from '@/shared/lib/transfers/transfer-limits';
import { isValidGoogleUploadSessionUrl, safeDownloadFilename } from '@/shared/utils/safe-media';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';
import { normalizeDriveName } from '@/entities/drive-entry/lib/drive-names';
import {
  clearFdkCache,
  evictFdkCache,
  getCachedEntryFdk,
} from '@/entities/drive-entry/lib/fdk-cache';
import { frameUploadChunks } from './upload-stream-framer';

const DEFAULT_RANGE_SIZE = 4 * 1024 * 1024;
const GOOGLE_DOWNLOAD_RANGE_SIZE = 32 * 1024 * 1024;
const UPLOAD_CHUNK_SIZE = 4 * 1024 * 1024;
const GOOGLE_UPLOAD_CHUNK_SIZE = 32 * 1024 * 1024;
const STREAM_SAVE_THRESHOLD_BYTES = 128 * 1024 * 1024;
import {
  generateThumbnail,
  generateVideoPrefixThumbnail,
} from '@/shared/lib/media/thumbnail-generator';
export { generateThumbnail, generateVideoPrefixThumbnail };
export interface TransferProgress {
  loaded: number;
  total: number;
}

export interface TransferControl {
  signal?: AbortSignal;
  shouldPause?: () => boolean;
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

function throwIfAborted(control?: TransferControl): void {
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

function buildRecoveryEnvelope(encryptedFdk: string, encryptedName: string): string {
  return JSON.stringify({ fdk: encryptedFdk, name: encryptedName });
}

export { clearFdkCache };

async function loadFdk(entry: DriveEntry): Promise<Uint8Array> {
  if (!entry.encryptedFdk) throw new Error('Arquivo sem FDK');
  return getCachedEntryFdk(entry.id, entry.encryptedFdk);
}

function createControlDeadlineSignal(): AbortSignal | undefined {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(DRIVE_CONTROL_REQUEST_DEADLINE_MS);
  }
  return undefined;
}

async function uploadChunkUrl(fileId: number): Promise<string> {
  return `${await getUploadApiUrl()}/files/${fileId}/chunks`;
}

async function fetchRange(
  fileId: number,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<Blob> {
  const token = authSession.getToken();
  const headers: Record<string, string> = { Range: `bytes=${start}-${end}` };
  if (token) headers.Authorization = `Bearer ${token}`;
  const deadline = withDeadlineSignal(signal, DRIVE_CHUNK_REQUEST_DEADLINE_MS);
  try {
    const response = await fetch(`${appConfig.apiUrl}/files/${fileId}/download`, {
      headers,
      credentials: 'include',
      redirect: 'error',
      signal: deadline.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.blob();
  } finally {
    deadline.cleanup();
  }
}

interface GoogleRangeSource {
  url: string;
  token: string;
}

async function resolveGoogleRangeSource(
  fileId: number,
  signal?: AbortSignal,
): Promise<GoogleRangeSource> {
  const credentials = await driveApi.getExternalDownloadCredentials(fileId, signal);
  return {
    url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
      credentials.external_file_id,
    )}?alt=media`,
    token: credentials.access_token,
  };
}

async function fetchGoogleRange(
  source: GoogleRangeSource,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<Blob> {
  const deadline = withDeadlineSignal(signal, DRIVE_CHUNK_REQUEST_DEADLINE_MS);
  try {
    const response = await fetch(source.url, {
      headers: { Authorization: `Bearer ${source.token}`, Range: `bytes=${start}-${end}` },
      redirect: 'error',
      signal: deadline.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.blob();
  } finally {
    deadline.cleanup();
  }
}

async function fetchPendingPrefix(
  fileId: number,
  end: number,
  signal?: AbortSignal,
): Promise<Blob> {
  const token = authSession.getToken();
  const headers: Record<string, string> = { Range: `bytes=0-${end}` };
  if (token) headers.Authorization = `Bearer ${token}`;
  const deadline = withDeadlineSignal(signal, DRIVE_CHUNK_REQUEST_DEADLINE_MS);
  try {
    const response = await fetch(
      `${appConfig.apiUrl}/files/${fileId}/pending-upload-recovery-prefix`,
      { headers, credentials: 'include', redirect: 'error', signal: deadline.signal },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.blob();
  } finally {
    deadline.cleanup();
  }
}

interface WritableFileStreamLike {
  write(data: BufferSource | Blob): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

interface SaveFilePickerHandleLike {
  createWritable(): Promise<WritableFileStreamLike>;
}

type ShowSaveFilePickerFn = (options?: {
  suggestedName?: string;
}) => Promise<SaveFilePickerHandleLike>;

export function isAbortError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError',
  );
}

async function createEntryRangeReader(entry: DriveEntry, signal?: AbortSignal) {
  let googleSource: GoogleRangeSource | null =
    entry.storageProvider === 'google_drive'
      ? await resolveGoogleRangeSource(entry.id, signal)
      : null;
  return async (start: number, end: number, signal?: AbortSignal): Promise<Blob> => {
    if (!googleSource) {
      return fetchRange(entry.id, start, end, signal);
    }
    try {
      return await fetchGoogleRange(googleSource, start, end, signal);
    } catch (error) {
      if (!/HTTP (401|403)/.test(error instanceof Error ? error.message : '')) throw error;
      googleSource = await resolveGoogleRangeSource(entry.id, signal);
      return fetchGoogleRange(googleSource, start, end, signal);
    }
  };
}

export async function streamDecryptEntryChunks(
  entry: DriveEntry,
  fdk: Uint8Array,
  onChunk: (plaintext: Uint8Array<ArrayBuffer>) => Promise<void> | void,
  onProgress?: (progress: TransferProgress) => void,
  control?: TransferControl,
  rangeReader?: (start: number, end: number, signal?: AbortSignal) => Promise<Blob>,
): Promise<void> {
  try {
    if (!Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < KASUMI_METADATA_PREFIX_SIZE) {
      throw new Error('File corrupted or truncated');
    }
    const readRange = rangeReader ?? (await createEntryRangeReader(entry, control?.signal));
    const rangeSize =
      entry.storageProvider === 'google_drive' ? GOOGLE_DOWNLOAD_RANGE_SIZE : DEFAULT_RANGE_SIZE;
    const firstEnd = Math.min(rangeSize - 1, entry.sizeBytes - 1);
    const firstBlob = await readRange(0, firstEnd, control?.signal);
    onProgress?.({ loaded: firstEnd + 1, total: entry.sizeBytes });

    const { dataOffset, expectedSize, baseNonce, associatedData } = await extractKasumiMetadata(
      firstBlob,
      fdk,
      entry.sizeBytes,
    );
    let unreadBlob = firstBlob.slice(dataOffset);
    let nextRangeStart = firstEnd + 1;
    let totalDecrypted = 0;
    let chunkIndex = 0;

    while (totalDecrypted < expectedSize) {
      await waitWhilePaused(control);
      if (control?.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const expectedPlaintextSize = Math.min(KASUMI_CHUNK_SIZE, expectedSize - totalDecrypted);
      const expectedEncryptedChunkSize = MAC_SIZE + expectedPlaintextSize;
      while (unreadBlob.size < expectedEncryptedChunkSize) {
        if (nextRangeStart >= entry.sizeBytes) {
          throw new Error('File corrupted or truncated');
        }
        await waitWhilePaused(control);
        const rangeEnd = Math.min(nextRangeStart + rangeSize - 1, entry.sizeBytes - 1);
        const part = await readRange(nextRangeStart, rangeEnd, control?.signal);
        nextRangeStart = rangeEnd + 1;
        onProgress?.({ loaded: nextRangeStart, total: entry.sizeBytes });
        unreadBlob = new Blob([unreadBlob, part]);
      }
      const encryptedChunk = new Uint8Array(
        await unreadBlob.slice(0, expectedEncryptedChunkSize).arrayBuffer(),
      );
      unreadBlob = unreadBlob.slice(expectedEncryptedChunkSize);
      const mac = encryptedChunk.subarray(0, MAC_SIZE);
      const ciphertext = encryptedChunk.subarray(MAC_SIZE);
      const plaintext = await decryptFileChunk(
        ciphertext,
        mac,
        baseNonce,
        chunkIndex,
        fdk,
        associatedData,
      );
      await onChunk(plaintext);
      totalDecrypted += plaintext.length;
      chunkIndex += 1;
    }

    if (unreadBlob.size !== 0 || nextRangeStart !== entry.sizeBytes) {
      throw new Error('File corrupted or truncated');
    }
  } catch (error) {
    if (
      entry.encryptedFdk &&
      error instanceof Error &&
      /Authentication failed|authenticate or decrypt/i.test(error.message)
    ) {
      evictFdkCache(entry.id, entry.encryptedFdk);
    }
    throw error;
  }
}

export async function decryptEntry(
  entry: DriveEntry,
  onProgress?: (progress: TransferProgress) => void,
  control?: TransferControl,
): Promise<Blob> {
  const fdk = await loadFdk(entry);
  try {
    await waitWhilePaused(control);
    const decryptedChunks: Blob[] = [];
    await streamDecryptEntryChunks(
      entry,
      fdk,
      (chunk) => {
        decryptedChunks.push(new Blob([chunk]));
      },
      onProgress,
      control,
    );
    return new Blob(decryptedChunks);
  } finally {
    fdk.fill(0);
  }
}

async function streamDecryptToWritable(
  entry: DriveEntry,
  writable: WritableFileStreamLike,
  onProgress?: (progress: TransferProgress) => void,
  control?: TransferControl,
): Promise<void> {
  let fdk: Uint8Array | null = null;
  try {
    fdk = await loadFdk(entry);
    await waitWhilePaused(control);
    await streamDecryptEntryChunks(
      entry,
      fdk,
      (plaintext) => writable.write(plaintext),
      onProgress,
      control,
    );
    await writable.close();
  } catch (error) {
    await writable.abort?.(error).catch(() => {});
    throw error;
  } finally {
    fdk?.fill(0);
  }
}

function waitForSaveDialog<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export async function openDownloadWritable(
  filename: string,
  sizeBytes: number,
  signal?: AbortSignal,
  bufferLimit = STREAM_SAVE_THRESHOLD_BYTES,
): Promise<WritableFileStreamLike | null> {
  signal?.throwIfAborted();
  let fileHandle: SaveFilePickerHandleLike | null = null;
  if (sizeBytes > bufferLimit) {
    const picker = (globalThis as unknown as { showSaveFilePicker?: ShowSaveFilePickerFn })
      .showSaveFilePicker;
    if (typeof picker === 'function') {
      try {
        fileHandle = await waitForSaveDialog(picker({ suggestedName: filename }), signal);
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) throw error;
        fileHandle = null;
      }
    }
  }

  let writable: WritableFileStreamLike | null = null;
  if (fileHandle) {
    try {
      signal?.throwIfAborted();
      writable = await waitForSaveDialog(
        fileHandle.createWritable().then(async (destination) => {
          if (signal?.aborted) {
            await destination.abort?.(signal.reason).catch(() => {});
            signal.throwIfAborted();
          }
          return destination;
        }),
        signal,
      );
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error;
      writable = null;
    }
  }
  return writable;
}

export async function downloadEntry(
  entry: DriveEntry,
  onProgress?: (progress: TransferProgress) => void,
  control?: TransferControl,
): Promise<void> {
  if (control?.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const filename = safeDownloadFilename(entry.decryptedName || 'arquivo');
  const writable = await openDownloadWritable(filename, entry.sizeBytes, control?.signal);
  if (writable) {
    await streamDecryptToWritable(entry, writable, onProgress, control);
    return;
  }

  const blob = await decryptEntry(entry, onProgress, control);
  control?.signal?.throwIfAborted();
  saveDownloadBlob(blob, filename);
}

function saveDownloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    try {
      anchor.click();
    } finally {
      anchor.remove();
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

const ZIP_BUFFER_LIMIT = 256 * 1024 * 1024;
const ZIP_MAX_SIZE = 0xffff_ffff;
const ZIP_CREATOR_UNIX = 3;
const ZIP_FILE_ATTRIBUTES = 0o100644 << 16;
const ZIP_DIRECTORY_ATTRIBUTES = (0o40755 << 16) | 0x10;

function fitFilename(name: string, suffix = ''): string {
  const encoder = new TextEncoder();
  let bytes = encoder.encode(suffix).length;
  let prefix = '';
  for (const character of name) {
    bytes += encoder.encode(character).length;
    if (bytes > 255) break;
    prefix += character;
  }
  return prefix + suffix;
}

export async function downloadFolder(
  folder: DriveEntry,
  entries: readonly DriveEntry[],
  onProgress?: (progress: TransferProgress) => void,
  control?: TransferControl,
): Promise<void> {
  const name = safeDownloadFilename(folder.decryptedName ?? '', 'pasta');
  await downloadArchive([folder], entries, fitFilename(name, '.zip'), onProgress, control);
}

export async function downloadSelection(
  selection: readonly DriveEntry[],
  entries: readonly DriveEntry[],
  onProgress?: (progress: TransferProgress) => void,
  control?: TransferControl,
): Promise<void> {
  const folders = new Set(
    selection.filter((entry) => entry.kind === 'folder').map((entry) => entry.id),
  );
  const parentIds = new Map(
    entries.filter((entry) => entry.kind === 'folder').map((entry) => [entry.id, entry.parentId]),
  );
  const roots = selection.filter((entry) => {
    const visited = new Set<number>();
    let parent = entry.parentId;
    while (parent !== null && !visited.has(parent)) {
      if (folders.has(parent)) return false;
      visited.add(parent);
      parent = parentIds.get(parent) ?? null;
    }
    return true;
  });
  await downloadArchive(roots, entries, 'Seleção.zip', onProgress, control);
}

async function downloadArchive(
  roots: readonly DriveEntry[],
  entries: readonly DriveEntry[],
  filename: string,
  onProgress?: (progress: TransferProgress) => void,
  control?: TransferControl,
): Promise<void> {
  if (!roots.length) return;
  if (!vaultSession.isUnlocked.value) throw new Error('Cofre trancado');
  control?.signal?.throwIfAborted();
  const descendants = new Map<number, DriveEntry[]>();
  for (const entry of entries) {
    if (entry.parentId === null || entry.isHidden || entry.id <= 0) continue;
    const children = descendants.get(entry.parentId);
    if (children) children.push(entry);
    else descendants.set(entry.parentId, [entry]);
  }
  const catalog: Array<{ entry: DriveEntry; parentIndex: number | null }> = [];
  const pending = roots.map((entry) => ({ entry, parentIndex: null as number | null })).reverse();
  const visited = new Set<number>();
  let total = 0;
  while (pending.length > 0) {
    const item = pending.pop()!;
    const { entry } = item;
    const index = catalog.length;
    if (entry.kind === 'folder') {
      if (visited.has(entry.id)) throw new Error('Estrutura de pastas inválida.');
      visited.add(entry.id);
      for (const child of descendants.get(entry.id) ?? []) {
        pending.push({ entry: child, parentIndex: index });
      }
    } else {
      total += entry.sizeBytes;
    }
    catalog.push(item);
  }

  if (catalog.length >= 0xffff || total >= ZIP_MAX_SIZE) {
    throw new Error('A pasta excede o limite do formato ZIP.');
  }
  const writable = await openDownloadWritable(filename, total, control?.signal, ZIP_BUFFER_LIMIT);
  if (!writable && total > ZIP_BUFFER_LIMIT) {
    throw new Error(
      'Para baixar este ZIP, use um navegador que permita salvar diretamente no disco.',
    );
  }

  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const paths: string[] = [];
  const assignedPaths = new Set<string>();
  const textEncoder = new TextEncoder();
  let archiveBytes = 0;
  let loaded = 0;
  let writes = Promise.resolve();
  try {
    const { Zip, ZipPassThrough } = await import('fflate');
    const archive = new Zip((error, data) => {
      if (error) throw error;
      archiveBytes += data.byteLength;
      if (archiveBytes >= ZIP_MAX_SIZE || (!writable && archiveBytes > ZIP_BUFFER_LIMIT)) {
        throw new Error('O tamanho do ZIP excedeu o limite deste download.');
      }
      const chunk = new Uint8Array(data);
      if (writable) {
        const destination = writable;
        writes = writes.then(() => destination.write(chunk));
      } else {
        chunks.push(chunk);
      }
    });
    for (const { entry, parentIndex } of catalog) {
      await waitWhilePaused(control);
      control?.signal?.throwIfAborted();
      const rawName =
        entry.decryptedName ?? (await vaultSession.decryptMetadataName(entry.encryptedName));
      const name = safeDownloadFilename(rawName, entry.kind === 'folder' ? 'pasta' : 'arquivo');
      const parentPath = parentIndex === null ? '' : paths[parentIndex]!;
      let path = parentPath + fitFilename(name);
      let suffix = 2;
      while (assignedPaths.has(path.toLowerCase()))
        path = parentPath + fitFilename(name, ` (${suffix++})`);
      assignedPaths.add(path.toLowerCase());
      if (entry.kind === 'folder') path += '/';
      paths.push(path);
      if (textEncoder.encode(path).byteLength > 0xffff)
        throw new Error('Caminho longo demais para o ZIP.');
      const member = new ZipPassThrough(path);
      // Info-ZIP 6.0 translates UTF-8 names from a DOS creator through CP437.
      member.os = ZIP_CREATOR_UNIX;
      member.attrs = entry.kind === 'folder' ? ZIP_DIRECTORY_ATTRIBUTES : ZIP_FILE_ATTRIBUTES;
      archive.add(member);
      if (entry.kind === 'file') {
        if (entry.sizeBytes > 0) {
          const fdk = await loadFdk(entry);
          try {
            await streamDecryptEntryChunks(
              entry,
              fdk,
              async (chunk) => {
                control?.signal?.throwIfAborted();
                member.push(chunk);
                await writes;
              },
              ({ loaded: bytes }) => onProgress?.({ loaded: loaded + bytes, total }),
              control,
            );
          } finally {
            fdk.fill(0);
          }
        } else {
          const blob = await decryptEntry(entry, undefined, control);
          member.push(new Uint8Array(await blob.arrayBuffer()));
        }
        loaded += entry.sizeBytes;
      }
      member.push(new Uint8Array(), true);
      await writes;
    }
    control?.signal?.throwIfAborted();
    archive.end();
    await writes;
    control?.signal?.throwIfAborted();
    if (writable) await writable.close();
    else saveDownloadBlob(new Blob(chunks, { type: 'application/zip' }), filename);
  } catch (error) {
    await writes.catch(() => {});
    await writable?.abort?.(error).catch(() => {});
    throw error;
  }
}

export async function uploadFile(
  file: File,
  folderId: number | null,
  onProgress?: (progress: TransferProgress) => void,
  control?: TransferControl,
  provider: 'local' | 'google_drive' = 'local',
  onStatus?: (message: string | null) => void,
  checkName?: (name: string) => Promise<void>,
): Promise<number> {
  if (!vaultSession.isUnlocked.value) throw new Error('Cofre trancado');
  const originalName = normalizeDriveName(file.name);

  let uploadFileData = file;
  if (videoTranscoder.isVideo(file) && !videoTranscoder.isStreamingFormatSupported(file)) {
    onStatus?.('Convertendo vídeo incompatível...');
    try {
      const proxy = await videoTranscoder.transcodeToProxy(
        file,
        'pure',
        (ratio, message) => {
          onStatus?.(message);
          onProgress?.({ loaded: Math.round(ratio * file.size), total: file.size });
        },
        control?.signal,
      );
      const baseName = originalName.replace(/\.[^.]+$/, '') || 'video';
      uploadFileData = new File([proxy], `${baseName}.mp4`, { type: proxy.type });
      onStatus?.('Enviando vídeo convertido...');
    } catch (error) {
      if (control?.signal?.aborted) throw error;
      uploadFileData = file;
      onStatus?.('Enviando vídeo original...');
    }
  }

  const name = normalizeDriveName(uploadFileData.name);
  await checkName?.(name);

  const fdk = crypto.getRandomValues(new Uint8Array(32));
  try {
    const encryptedName = await vaultSession.encryptMetadataName(name);
    const nameHash = await hashName(name);
    const showDigestStatus = uploadFileData.size >= 32 * 1024 * 1024;
    if (showDigestStatus) onStatus?.('Preparando arquivo... 0%');
    const digest = await driveFileDigest(uploadFileData, control?.signal, (loaded, total) => {
      if (showDigestStatus && total > 0) {
        const pct = Math.min(100, Math.round((loaded / total) * 100));
        onStatus?.(`Preparando arquivo... ${pct}%`);
      }
    });
    if (showDigestStatus) onStatus?.(null);
    const encryptedFdk = await vaultSession.encryptMetadataName(wrapDriveFileSecret(fdk, digest));
    const thumbnail = await generateThumbnail(uploadFileData);
    const metadata = thumbnail ? JSON.stringify({ thumb: thumbnail }) : undefined;
    const recoveryEnvelope = buildRecoveryEnvelope(encryptedFdk, encryptedName);
    const encryptedSize = calculateEncryptedSize(uploadFileData.size, metadata, recoveryEnvelope);
    const totalChunks = Math.ceil(encryptedSize / UPLOAD_CHUNK_SIZE);
    const client = authSession.getApiClient();
    throwIfAborted(control);
    const init = await client.post<{ file_id: number }>(
      '/files',
      {
        folder_id: folderId,
        encrypted_name: encryptedName,
        name_hash: nameHash,
        encrypted_fdk: encryptedFdk,
        size_bytes: encryptedSize,
        total_chunks: totalChunks,
        storage_provider: provider,
        is_hidden: false,
      },
      { withCredentials: true },
    );
    if (!Number.isSafeInteger(init?.file_id) || init.file_id <= 0) {
      throw new Error('Resposta de upload inválida');
    }

    const upload = { id: init.file_id, provider };
    control?.onUploadInitialized?.(upload);
    try {
      throwIfAborted(control);
      if (provider === 'google_drive') {
        await uploadGoogleResumable(
          client,
          init.file_id,
          uploadFileData,
          fdk,
          generateBaseNonce(),
          metadata,
          encryptedSize,
          onProgress,
          control,
          recoveryEnvelope,
        );
        return init.file_id;
      }

      const chunkUrl = await uploadChunkUrl(init.file_id);
      let loaded = 0;
      for await (const frame of frameUploadChunks(
        encryptFileParts(
          uploadFileData,
          fdk,
          generateBaseNonce(),
          metadata,
          control?.signal,
          recoveryEnvelope,
        ),
        encryptedSize,
      )) {
        await waitWhilePaused(control);
        const deadline = withDeadlineSignal(control?.signal, DRIVE_CHUNK_REQUEST_DEADLINE_MS);
        try {
          await client.post(chunkUrl, frame.blob, {
            withCredentials: true,
            signal: deadline.signal,
            headers: { 'X-Chunk-Index': String(frame.index) },
          });
        } finally {
          deadline.cleanup();
        }
        loaded += frame.blob.size;
        onProgress?.({ loaded, total: encryptedSize });
      }
      return init.file_id;
    } catch (error) {
      if (control?.signal?.aborted && control.discardUploadOnAbort !== false) {
        await cancelPendingUpload(upload).catch(() => undefined);
      }
      throw error;
    }
  } finally {
    fdk.fill(0);
  }
}

interface GoogleUploadSessionResponse {
  status?: 'completed' | string;
  external_file_id?: string;
  session_uri?: string;
  access_token?: string;
}

type GoogleChunkResult =
  | { kind: 'incomplete'; offset: number }
  | { kind: 'completed'; externalFileId: string }
  | { kind: 'restart' };

async function* skipBlobPrefix(
  parts: AsyncIterable<Blob>,
  bytesToSkip: number,
): AsyncGenerator<Blob> {
  let remaining = bytesToSkip;
  for await (const part of parts) {
    if (remaining === 0) {
      yield part;
      continue;
    }
    if (part.size <= remaining) {
      remaining -= part.size;
      continue;
    }
    yield part.slice(remaining);
    remaining = 0;
  }
  if (remaining !== 0) throw new Error('Invalid upload stream offset');
}

function parseGoogleChunkResponse(
  status: number,
  range: string | null,
  body: unknown,
  total: number,
): GoogleChunkResult {
  if (status === 308) {
    if (!range) return { kind: 'incomplete', offset: 0 };
    const match = /^bytes=(\d+)-(\d+)$/.exec(range.trim());
    if (!match) throw new Error('Google resumable Range inválido');
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start !== 0 ||
      end < 0 ||
      end >= total
    ) {
      throw new Error('Google resumable Range inválido');
    }
    return { kind: 'incomplete', offset: end + 1 };
  }
  if (status === 200 || status === 201) {
    const externalFileId =
      typeof body === 'object' && body !== null && 'id' in body
        ? (body as { id?: unknown }).id
        : undefined;
    if (typeof externalFileId !== 'string' || !externalFileId) {
      throw new Error('Google Drive upload failed: ID missing from response');
    }
    return { kind: 'completed', externalFileId };
  }
  throw new Error(`Google resumable upload failed with status ${status}`);
}

async function queryGoogleSession(
  session: { session_uri: string; access_token: string },
  total: number,
  signal?: AbortSignal,
): Promise<GoogleChunkResult> {
  const deadline = withDeadlineSignal(signal, DRIVE_CHUNK_REQUEST_DEADLINE_MS);
  try {
    const response = await fetch(session.session_uri, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        'Content-Range': `bytes */${total}`,
      },
      redirect: 'error',
      signal: deadline.signal,
    });
    if (response.status === 308 || response.status === 200 || response.status === 201) {
      const body = response.status === 308 ? null : await response.json().catch(() => null);
      return parseGoogleChunkResponse(response.status, response.headers.get('Range'), body, total);
    }
    if (response.status >= 400 && response.status < 500) return { kind: 'restart' };
    throw new Error(`Google resumable query failed with status ${response.status}`);
  } finally {
    deadline.cleanup();
  }
}

async function putGoogleFrame(
  session: { session_uri: string; access_token: string },
  blob: Blob,
  start: number,
  total: number,
  signal?: AbortSignal,
): Promise<GoogleChunkResult> {
  const deadline = withDeadlineSignal(signal, DRIVE_CHUNK_REQUEST_DEADLINE_MS);
  try {
    const response = await fetch(session.session_uri, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${start}-${start + blob.size - 1}/${total}`,
      },
      body: blob,
      redirect: 'error',
      signal: deadline.signal,
    });
    if (response.status === 308 || response.status === 200 || response.status === 201) {
      const body = response.status === 308 ? null : await response.json().catch(() => null);
      return parseGoogleChunkResponse(response.status, response.headers.get('Range'), body, total);
    }
    if (response.status >= 400 && response.status < 500) return { kind: 'restart' };
    return queryGoogleSession(session, total, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    return queryGoogleSession(session, total, signal);
  } finally {
    deadline.cleanup();
  }
}

async function uploadGoogleResumable(
  client: ReturnType<typeof authSession.getApiClient>,
  fileId: number,
  file: File,
  fdk: Uint8Array,
  baseNonce: Uint8Array,
  metadata: string | undefined,
  encryptedSize: number,
  onProgress: ((progress: TransferProgress) => void) | undefined,
  control: TransferControl | undefined,
  recoveryEnvelope?: string,
): Promise<void> {
  let session: { session_uri: string; access_token: string } | null = null;
  let confirmedOffset = 0;
  let sessionReplacements = 0;
  let noAdvance = 0;

  while (true) {
    throwIfAborted(control);
    await waitWhilePaused(control);
    if (!session) {
      const response = await client.post<GoogleUploadSessionResponse>(
        `/files/${fileId}/external-upload-session`,
        {},
        { withCredentials: true, bypassLogout: true, signal: control?.signal },
      );
      if (response.status === 'completed') {
        if (!response.external_file_id) {
          throw new Error('Google Drive upload failed: ID missing from response');
        }
        await client.post(
          `/files/${fileId}/finalize-external`,
          { external_file_id: response.external_file_id },
          { withCredentials: true, bypassLogout: true },
        );
        onProgress?.({ loaded: encryptedSize, total: encryptedSize });
        return;
      }
      if (
        !response.session_uri ||
        !response.access_token ||
        !isValidGoogleUploadSessionUrl(response.session_uri)
      ) {
        throw new Error('Google session response invalid');
      }
      session = { session_uri: response.session_uri, access_token: response.access_token };
      confirmedOffset = 0;
    }

    const frames = frameUploadChunks(
      skipBlobPrefix(
        encryptFileParts(file, fdk, baseNonce, metadata, control?.signal, recoveryEnvelope),
        confirmedOffset,
      ),
      encryptedSize - confirmedOffset,
      GOOGLE_UPLOAD_CHUNK_SIZE,
    );
    const iterator = frames[Symbol.asyncIterator]();
    const iteratorStart = confirmedOffset;
    let published = 0;
    let restart = false;

    try {
      while (true) {
        throwIfAborted(control);
        await waitWhilePaused(control);
        const step = await iterator.next();
        if (step.done) {
          throw new Error('Google resumable upload completed without external ID');
        }
        const frame = step.value;
        const start = iteratorStart + published;
        if (start >= encryptedSize || start + frame.blob.size > encryptedSize) {
          throw new Error('Google resumable offset invalid');
        }
        const result = await putGoogleFrame(
          session,
          frame.blob,
          start,
          encryptedSize,
          control?.signal,
        );
        if (result.kind === 'restart') {
          if (sessionReplacements >= 1) {
            throw new Error('Google resumable session replacement limit reached');
          }
          sessionReplacements += 1;
          session = null;
          confirmedOffset = 0;
          noAdvance = 0;
          restart = true;
          break;
        }
        if (result.kind === 'completed') {
          await client.post(
            `/files/${fileId}/finalize-external`,
            { external_file_id: result.externalFileId },
            { withCredentials: true, bypassLogout: true },
          );
          onProgress?.({ loaded: encryptedSize, total: encryptedSize });
          return;
        }
        if (result.offset < start || result.offset > start + frame.blob.size) {
          throw new Error('Google resumable offset invalid');
        }
        if (result.offset === encryptedSize) {
          throw new Error('Google resumable upload completed without external ID');
        }
        const previous = confirmedOffset;
        confirmedOffset = result.offset;
        if (confirmedOffset > previous) noAdvance = 0;
        else if (++noAdvance >= 3) throw new Error('Google resumable upload made no progress');
        onProgress?.({
          loaded: confirmedOffset,
          total: encryptedSize,
        });
        if (confirmedOffset !== start + frame.blob.size) {
          restart = true;
          break;
        }
        published += frame.blob.size;
      }
    } finally {
      try {
        await iterator.return?.(undefined);
      } catch {
        // Preserve the original error.
      }
    }

    if (!restart) throw new Error('Google resumable upload stopped unexpectedly');
  }
}

function chunkPlaintextSize(encryptedSize: number, chunkIndex: number): number {
  const start = chunkIndex * UPLOAD_CHUNK_SIZE;
  return Math.max(0, Math.min(UPLOAD_CHUNK_SIZE, encryptedSize - start));
}

export async function cancelPendingUpload(upload: PendingUploadRef): Promise<void> {
  const client = authSession.getApiClient();
  const options = {
    withCredentials: true,
    bypassLogout: true,
    signal: createControlDeadlineSignal(),
  };
  try {
    if (upload.provider === 'google_drive') {
      await client.post(`/files/${upload.id}/external-upload-cancel`, {}, options);
    } else {
      await client.delete(`/files/${upload.id}/pending-upload`, options);
    }
  } catch (error) {
    const code =
      error instanceof ApiError
        ? (error.data as { error_code?: string } | null)?.error_code
        : undefined;
    if (!(error instanceof ApiError) || error.status !== 404 || code !== 'UPLOAD_NOT_FOUND')
      throw error;
  }
}

export async function resumeUploadFile(
  pending: PendingUploadInfo,
  file: File,
  onProgress?: (progress: TransferProgress) => void,
  control?: TransferControl,
): Promise<number> {
  if (!vaultSession.isUnlocked.value) throw new Error('Cofre trancado');
  const secret = parseDriveFileSecret(
    await vaultSession.decryptMetadataName(pending.encrypted_fdk),
  );
  if (!secret) throw new Error('Chave do upload pendente inválida.');
  if ((await driveFileDigest(file, control?.signal)) !== secret.digest) {
    throw new Error('O conteúdo selecionado difere do arquivo do upload pendente.');
  }
  const fdk = decodeDriveFileKey(secret.base64Key);
  try {
    const client = authSession.getApiClient();
    if (pending.storage_provider === 'google_drive') {
      const context = await client.get<{
        external_storage_id: number;
        name_hash: string;
      }>(`/files/${pending.id}/external-upload-recovery-context`, {
        withCredentials: true,
        signal: control?.signal,
      });
      if (
        pending.external_storage_id === null ||
        pending.external_storage_id === undefined ||
        context.external_storage_id !== pending.external_storage_id ||
        !context.name_hash
      ) {
        throw new Error('Contexto do Google Drive indisponível para o upload pendente.');
      }

      const thumbnail = await generateThumbnail(file);
      const metadata = thumbnail ? JSON.stringify({ thumb: thumbnail }) : undefined;
      const recoveryEnvelope = buildRecoveryEnvelope(pending.encrypted_fdk, pending.encrypted_name);
      const encryptedSize = calculateEncryptedSize(file.size, metadata, recoveryEnvelope);
      if (encryptedSize !== pending.size_bytes) {
        throw new Error('O arquivo selecionado não reproduz o upload pendente.');
      }
      onProgress?.({ loaded: 0, total: encryptedSize });
      try {
        await uploadGoogleResumable(
          client,
          pending.id,
          file,
          fdk,
          generateBaseNonce(),
          metadata,
          encryptedSize,
          onProgress,
          control,
          recoveryEnvelope,
        );
      } catch (error) {
        if (control?.signal?.aborted && control.discardUploadOnAbort !== false) {
          await cancelPendingUpload({ id: pending.id, provider: 'google_drive' }).catch(
            () => undefined,
          );
        }
        throw error;
      }
      return pending.id;
    }

    const uploadedResponse = await client.get<{ uploaded_chunks: number[] }>(
      `/files/${pending.id}/uploaded-chunks`,
      { withCredentials: true, signal: control?.signal },
    );
    const uploaded = new Set(uploadedResponse.uploaded_chunks ?? []);
    if ([...uploaded].some((index) => index < 0 || index >= pending.total_chunks)) {
      throw new Error('Índice de chunk incompatível com o upload pendente.');
    }

    let baseNonce: Uint8Array;
    let metadata: string | undefined;
    let recoveryEnvelope: string | undefined;
    if (uploaded.size === 0) {
      const thumbnail = await generateThumbnail(file);
      metadata = thumbnail ? JSON.stringify({ thumb: thumbnail }) : undefined;
      recoveryEnvelope = buildRecoveryEnvelope(pending.encrypted_fdk, pending.encrypted_name);
      baseNonce = generateBaseNonce();
    } else {
      if (!uploaded.has(0)) throw new Error('Contexto criptográfico incompleto.');
      const maxPrefix = Math.min(pending.size_bytes, UPLOAD_CHUNK_SIZE);
      let requested = Math.min(128 * 1024, maxPrefix);
      while (true) {
        const prefix = await fetchPendingPrefix(pending.id, requested - 1, control?.signal);
        try {
          const extracted = await extractKasumiMetadata(prefix, fdk, pending.size_bytes);
          baseNonce = extracted.baseNonce;
          metadata = extracted.metadata ?? undefined;
          recoveryEnvelope = extracted.recoveryEnvelope ?? undefined;
          break;
        } catch (error) {
          if (
            !(error instanceof IncompleteKasumiHeaderError) ||
            error.requiredBytes <= requested ||
            error.requiredBytes > maxPrefix
          ) {
            throw error;
          }
          requested = error.requiredBytes;
        }
      }
    }

    const encryptedSize = calculateEncryptedSize(file.size, metadata, recoveryEnvelope);
    if (encryptedSize !== pending.size_bytes) {
      throw new Error('O arquivo selecionado não reproduz o upload pendente.');
    }
    if (Math.ceil(encryptedSize / UPLOAD_CHUNK_SIZE) !== pending.total_chunks) {
      throw new Error('Geometria de chunks incompatível com o upload pendente.');
    }

    const chunkUrl = await uploadChunkUrl(pending.id);
    let loaded = 0;
    for (const index of uploaded) {
      loaded += chunkPlaintextSize(encryptedSize, index);
    }
    onProgress?.({ loaded, total: encryptedSize });

    for await (const frame of frameUploadChunks(
      encryptFileParts(file, fdk, baseNonce, metadata, control?.signal, recoveryEnvelope),
      encryptedSize,
    )) {
      await waitWhilePaused(control);
      if (uploaded.has(frame.index)) continue;
      const deadline = withDeadlineSignal(control?.signal, DRIVE_CHUNK_REQUEST_DEADLINE_MS);
      try {
        await client.post(chunkUrl, frame.blob, {
          withCredentials: true,
          signal: deadline.signal,
          headers: { 'X-Chunk-Index': String(frame.index) },
        });
      } finally {
        deadline.cleanup();
      }
      loaded += frame.blob.size;
      onProgress?.({ loaded, total: encryptedSize });
    }
    return pending.id;
  } finally {
    fdk.fill(0);
  }
}
