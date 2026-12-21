import { uploadBlock } from '@/shared/lib/transfers/upload-block';
import { type createPool, policy } from '@/features/file-transfer/model/transfer-scheduler';
import { ApiError } from '@/shared/api/api-client';
import * as pubshareApi from '@/entities/pubshare/api/pubshare-api';
import { generateThumbnail } from '@/features/file-transfer/model/file-transfer';
import { videoTranscoder } from '@/entities/drive-entry/lib/video-transcoder';
import { formatBytes } from '@/shared/utils/format-bytes';
import type { PubshareState } from '@/entities/pubshare/model/pubshare-state';
import { pubshareOperationMessage } from '../lib/operation-message';
import { computeSpeedAndEta, type SpeedSample } from '../lib/transfer-metrics';

type UploadStatus = 'uploading' | 'paused' | 'canceled' | 'done' | 'error';

export interface UploadState {
  id: number;
  name: string;
  progress: number;
  status: UploadStatus;
  finishing?: boolean;
  sizeBytes: number;
  loadedBytes?: number;
  speed?: string | null;
  eta?: string | null;
  history?: SpeedSample[];
  groupId?: number;
  groupLabel?: string;
  message?: string;
}

function dataUrlToBlob(dataUrl: string): { blob: Blob; mimeType: string } | null {
  const match = /^data:([^;,]+);base64,(.*)$/.exec(dataUrl);
  if (!match) return null;
  try {
    const binary = atob(match[2]!);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return { blob: new Blob([bytes], { type: match[1] }), mimeType: match[1]! };
  } catch {
    return null;
  }
}

const maxWorkers = Math.min(4, policy.frames);

// Only a live task needs the server-issued capability. UI state and finished
// history retain no upload tokens. The local identity survives transcoding.
export function createUploadTask(
  row: UploadState,
  transcodeSlot: ReturnType<typeof createPool>,
  state: Pick<PubshareState, 'config' | 'setThumbnail'>,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let reservation: pubshareApi.PubshareUploadInit | undefined;
  let releaseRequest: Promise<void> | undefined;
  let pause: { done: Promise<void>; resume: () => void } | undefined;
  let cancelled = false;

  function wake() {
    pause?.resume();
    pause = undefined;
  }

  function stopWorkers() {
    controller.abort();
    wake();
  }

  function togglePause() {
    if (signal.aborted || row.finishing) return;
    if (row.status === 'uploading') {
      row.status = 'paused';
      row.speed = row.eta = null;
      let resume!: () => void;
      const done = new Promise<void>((resolve) => {
        resume = resolve;
      });
      pause = { done, resume };
    } else if (row.status === 'paused') {
      row.status = 'uploading';
      row.history = [{ bytes: row.loadedBytes ?? 0, time: Date.now() }];
      wake();
    }
  }

  async function ready() {
    while (pause && !signal.aborted) await pause.done;
    signal.throwIfAborted();
  }

  async function release() {
    if (!reservation) return;
    releaseRequest ??= pubshareApi
      .cancelUpload(reservation.id, reservation.upload_token)
      .then(() => undefined)
      .catch(() => undefined); // The server also expires abandoned reservations.
    await releaseRequest;
  }

  async function cancel() {
    cancelled = true;
    // Once publication starts the server decides the final state. Never race
    // complete with a second request to delete the same reservation.
    if (row.finishing || row.status === 'done' || row.status === 'error') return;
    stopWorkers();
    row.status = 'canceled';
    row.message = 'Cancelado';
    row.speed = row.eta = null;
    await release();
  }

  function validateSize(file: File) {
    const config = state.config.value;
    if (!config) return;
    if (file.size > config.max_file_bytes) {
      throw new Error(`Maior que o limite de ${formatBytes(config.max_file_bytes)}.`);
    }
    if (file.size > config.available_bytes)
      throw new Error('O Pubshare está sem espaço disponível.');
  }

  async function prepare(file: File): Promise<File> {
    validateSize(file);
    if (!videoTranscoder.isVideo(file) || videoTranscoder.isStreamingFormatSupported(file))
      return file;
    row.message = 'Convertendo vídeo incompatível...';
    let proxy: Blob;
    try {
      proxy = await transcodeSlot.run(
        () =>
          videoTranscoder.transcodeToProxy(
            file,
            'pure',
            (ratio, message) => {
              if (signal.aborted) return;
              row.progress = Math.round(ratio * 100);
              row.message = message;
            },
            signal,
          ),
        signal,
      );
    } catch {
      signal.throwIfAborted();
      return file;
    }
    signal.throwIfAborted();
    const base = file.name.replace(/\.[^.]+$/, '') || 'video';
    const converted = new File([proxy], base + '.mp4', { type: proxy.type });
    validateSize(converted);
    return converted;
  }

  async function sendChunks(file: File, init: pubshareApi.PubshareUploadInit) {
    const chunkSize = Number(init.chunk_size) || 4 * 1024 * 1024;
    const count = Math.ceil(file.size / chunkSize);
    let next = 0;
    let loaded = 0;
    let failed = false;
    let failure: unknown;

    async function worker() {
      try {
        while (next < count) {
          await ready();
          if (next >= count) return;
          const index = next++;
          const start = index * chunkSize;
          const chunk = file.slice(start, start + chunkSize);
          await uploadBlock(
            (request) => pubshareApi.uploadChunk(init.id, index, chunk, init.upload_token, request),
            signal,
            ready,
            () => !!pause,
          );
          signal.throwIfAborted();
          loaded += chunk.size;
          const metrics = computeSpeedAndEta(row.history ?? [], loaded, file.size);
          row.progress = Math.min(100, Math.round((loaded / file.size) * 100));
          row.loadedBytes = loaded;
          row.history = metrics.history;
          if (!pause) {
            row.speed = metrics.speed;
            row.eta = metrics.eta;
          }
        }
      } catch (error) {
        if (failed) return;
        failed = true;
        failure = error;
        stopWorkers();
      }
    }
    await Promise.all(Array.from({ length: Math.min(maxWorkers, count) }, worker));
    if (failed) throw failure;
  }

  async function run(source: File, parentId: number | null) {
    let failure = 'Falha ao iniciar o upload.';
    let preparing = true;
    try {
      const file = await prepare(source);
      preparing = false;
      await ready();
      row.message = undefined;
      row.progress = 0;
      row.name = file.name;
      row.sizeBytes = file.size;
      reservation = await pubshareApi.initUpload(
        file.name,
        file.type || 'application/octet-stream',
        file.size,
        parentId,
      );
      // Cancel may have arrived while the server was allocating the item.
      await ready();
      failure = 'Falha no upload';
      row.history = [{ bytes: 0, time: Date.now() }];
      const thumbnailPromise = generateThumbnail(file).catch(() => null);
      await sendChunks(file, reservation);
      await ready();
      const thumbnail = await thumbnailPromise;
      await ready();
      const payload = thumbnail && dataUrlToBlob(thumbnail);
      if (payload) {
        try {
          await pubshareApi.uploadThumbnail(
            reservation.id,
            payload.blob,
            payload.mimeType,
            reservation.upload_token,
            signal,
          );
        } catch {
          // A preview is optional. Recheck the task before publishing.
        }
      }
      await ready();
      row.finishing = true;
      await pubshareApi.completeUpload(reservation.id, reservation.upload_token);
      const id = reservation.id;
      reservation = undefined;
      row.status = 'done';
      row.progress = 100;
      row.loadedBytes = file.size;
      if (!cancelled && thumbnail) {
        try {
          state.setThumbnail(id, thumbnail);
        } catch {
          // Local preview storage is optional. The file has already been published.
        }
      }
    } catch (error) {
      if (!cancelled) {
        row.status = 'error';
        row.message =
          preparing && error instanceof Error
            ? error.message
            : error instanceof ApiError && !reservation
              ? pubshareOperationMessage(error, failure)
              : failure;
      }
      await release();
    } finally {
      row.finishing = false;
      row.speed = row.eta = null;
      row.history = undefined;
      wake();
    }
  }
  return { run, togglePause, cancel };
}
