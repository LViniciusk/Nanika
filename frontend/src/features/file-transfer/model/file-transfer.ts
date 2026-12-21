import { createDownloadCrypto } from './download-crypto';
import { authSession } from '@/entities/session/api/auth-session';
import { createEntryRangeReader, rangeWindow } from './range-download';
import {
  openDownloadWritable,
  requireBufferedLimit,
  type WritableFileStreamLike,
} from '@/shared/lib/transfers/download-destination';
export { isAbortError, openDownloadWritable } from '@/shared/lib/transfers/download-destination';
import { driveFileDigest, wrapDriveFileSecret } from '@/shared/crypto/drive-file-secret';
import {
  calculateEncryptedSize,
  generateBaseNonce,
  hashName,
  MAC_SIZE,
} from '@/shared/crypto/kasumi-crypto';
import { KASUMI_CHUNK_SIZE, KASUMI_METADATA_PREFIX_SIZE } from '@/shared/crypto/kasumi-format';
import { extractKasumiMetadata } from '@/shared/crypto/kasumi-metadata';
import { vaultSession } from '@/entities/vault/model/vault-session';

import { videoTranscoder } from '@/entities/drive-entry/lib/video-transcoder';
import { DRIVE_TRANSFER_CHUNK_SIZE as UPLOAD_CHUNK_SIZE } from '@/shared/lib/transfers/transfer-limits';
import { safeDownloadFilename } from '@/shared/utils/safe-media';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';
import { normalizeDriveName } from '@/entities/drive-entry/lib/drive-names';
import {
  clearFdkCache,
  evictFdkCache,
  getCachedEntryFdk,
} from '@/entities/drive-entry/lib/fdk-cache';
import { prepareUpload } from './prepared-upload';
import { uploadLocal } from './local-upload';
import { buildRecoveryEnvelope, cancelPendingUpload } from './transfer-recovery';
import {
  generateThumbnail,
  generateVideoPrefixThumbnail,
} from '@/shared/lib/media/thumbnail-generator';
import { uploadGoogleResumable } from './google-upload';
import {
  waitWhilePaused,
  throwIfAborted,
  type TransferProgress,
  type TransferControl,
} from './transfer-control';
export {
  waitWhilePaused,
  type PendingUploadInfo,
  type PendingUploadRef,
  type TransferProgress,
  type TransferControl,
} from './transfer-control';

export { clearFdkCache, generateThumbnail, generateVideoPrefixThumbnail };
export { cancelPendingUpload, resumeUploadFile } from './transfer-recovery';

const DEFAULT_RANGE_SIZE = 4 * 1024 * 1024;
const GOOGLE_DOWNLOAD_RANGE_SIZE = 32 * 1024 * 1024;

async function loadFdk(entry: DriveEntry): Promise<Uint8Array> {
  if (!entry.encryptedFdk) throw new Error('Arquivo sem FDK');
  return getCachedEntryFdk(entry.id, entry.encryptedFdk);
}

export async function streamDecryptEntryChunks(
  entry: DriveEntry,
  fdk: Uint8Array,
  onChunk: (plaintext: Uint8Array<ArrayBuffer>) => Promise<void> | void,
  onProgress?: (progress: TransferProgress) => void,
  control?: TransferControl,
  rangeReader?: (start: number, end: number, signal?: AbortSignal) => Promise<Blob>,
): Promise<void> {
  let window: ReturnType<typeof rangeWindow> | undefined;
  let crypto: ReturnType<typeof createDownloadCrypto> | undefined;
  try {
    if (!Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < KASUMI_METADATA_PREFIX_SIZE) {
      throw new Error('File corrupted or truncated');
    }
    const readRange = rangeReader ?? (await createEntryRangeReader(entry, control?.signal));
    const rangeSize =
      entry.storageProvider === 'google_drive' && !entry.shareUuid
        ? GOOGLE_DOWNLOAD_RANGE_SIZE
        : DEFAULT_RANGE_SIZE;
    const firstEnd = Math.min(rangeSize - 1, entry.sizeBytes - 1);
    window = rangeWindow(readRange, entry.sizeBytes, rangeSize, control);
    const firstBlob = await window.take(0, firstEnd);
    onProgress?.({ loaded: firstEnd + 1, total: entry.sizeBytes });

    const { dataOffset, expectedSize, baseNonce, associatedData } = await extractKasumiMetadata(
      firstBlob,
      fdk,
      entry.sizeBytes,
    );
    crypto = createDownloadCrypto(expectedSize, control?.signal);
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
        const part = await window.take(nextRangeStart, rangeEnd);
        nextRangeStart = rangeEnd + 1;
        onProgress?.({ loaded: nextRangeStart, total: entry.sizeBytes });
        unreadBlob = new Blob([unreadBlob, part]);
      }
      const encryptedChunk = new Uint8Array(
        await unreadBlob.slice(0, expectedEncryptedChunkSize).arrayBuffer(),
      );
      unreadBlob = unreadBlob.slice(expectedEncryptedChunkSize);
      const plaintext = await crypto.decrypt(
        encryptedChunk,
        chunkIndex,
        fdk,
        baseNonce,
        associatedData,
      );
      control?.signal?.throwIfAborted();
      if (plaintext.length !== expectedPlaintextSize)
        throw new Error('File corrupted or truncated');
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
  } finally {
    crypto?.dispose();
    window?.dispose();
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
    control?.signal?.throwIfAborted();
    await writable.close();
  } catch (error) {
    await writable.abort?.(error).catch(() => {});
    throw error;
  } finally {
    fdk?.fill(0);
  }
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

  requireBufferedLimit(entry.sizeBytes);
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
  let prepared: ReturnType<typeof prepareUpload> | undefined;
  try {
    const encryptedName = await vaultSession.encryptMetadataName(name);
    const nameHash = await hashName(name);
    const showDigestStatus = uploadFileData.size >= 32 * 1024 * 1024;
    if (showDigestStatus) onStatus?.('Preparando arquivo... 0%');
    const [digest, thumbnail] = await Promise.all([
      driveFileDigest(uploadFileData, control?.signal, (loaded, total) => {
        if (showDigestStatus && total > 0) {
          const pct = Math.min(100, Math.round((loaded / total) * 100));
          onStatus?.(`Preparando arquivo... ${pct}%`);
        }
      }),
      generateThumbnail(uploadFileData),
    ]);
    throwIfAborted(control);
    if (showDigestStatus) onStatus?.(null);
    const encryptedFdk = await vaultSession.encryptMetadataName(wrapDriveFileSecret(fdk, digest));
    const metadata = thumbnail ? JSON.stringify({ thumb: thumbnail }) : undefined;
    const recoveryEnvelope = buildRecoveryEnvelope(encryptedFdk, encryptedName);
    const encryptedSize = calculateEncryptedSize(uploadFileData.size, metadata, recoveryEnvelope);
    const totalChunks = Math.ceil(encryptedSize / UPLOAD_CHUNK_SIZE);
    const client = authSession.getApiClient();
    throwIfAborted(control);
    const baseNonce = generateBaseNonce();
    prepared = prepareUpload(
      uploadFileData,
      fdk,
      baseNonce,
      metadata,
      control?.signal,
      recoveryEnvelope,
    );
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
      const context = {
        client,
        fileId: init.file_id,
        file: uploadFileData,
        fdk,
        baseNonce,
        preparedParts: prepared.parts,
        metadata,
        encryptedSize,
        onProgress,
        control,
        recoveryEnvelope,
      };
      if (provider === 'google_drive') await uploadGoogleResumable(context);
      else await uploadLocal(context);
      control?.onUploadCompleted?.({
        id: init.file_id,
        kind: 'file',
        parentId: folderId,
        encryptedName,
        decryptedName: name,
        encryptedFdk,
        sizeBytes: encryptedSize,
        storageProvider: provider,
        mimeType: uploadFileData.type,
        modifiedAtMs: Date.now(),
        isHidden: false,
      });
      return init.file_id;
    } catch (error) {
      if (control?.signal?.aborted && control.discardUploadOnAbort !== false) {
        await cancelPendingUpload(upload).catch(() => undefined);
      }
      throw error;
    }
  } finally {
    try {
      await prepared?.close();
    } finally {
      fdk.fill(0);
    }
  }
}
