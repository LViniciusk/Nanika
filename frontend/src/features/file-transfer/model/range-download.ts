import { reuseVideoRanges } from '@/entities/drive-entry/lib/video-ranges';
import { requests } from '@/shared/lib/transfers/request-scheduler';
import { authSession } from '@/entities/session/api/auth-session';
import { appConfig } from '@/shared/config/app-config';
import { driveApi } from '@/entities/drive-entry/api/drive-api';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';
import { readMediaBlob } from '@/shared/lib/transfers/bounded-media-response';
import {
  DRIVE_CHUNK_REQUEST_DEADLINE_MS,
  withDeadlineSignal,
} from '@/shared/lib/transfers/transfer-limits';
import { createPool } from '@/shared/lib/transfers/pool';
import type { TransferControl } from './transfer-control';
async function fetchRange(
  fileId: number,
  start: number,
  end: number,
  total: number,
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
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    }
    return await readMediaBlob(response, end - start + 1, { start, end, total });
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
  refresh = false,
): Promise<GoogleRangeSource> {
  const credentials = refresh
    ? await driveApi.getExternalDownloadCredentials(fileId, signal, true)
    : await driveApi.getExternalDownloadCredentials(fileId, signal);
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
  total: number,
  signal?: AbortSignal,
): Promise<Blob> {
  const deadline = withDeadlineSignal(signal, DRIVE_CHUNK_REQUEST_DEADLINE_MS);
  try {
    const response = await fetch(source.url, {
      credentials: 'omit',
      headers: { Authorization: `Bearer ${source.token}`, Range: `bytes=${start}-${end}` },
      redirect: 'error',
      signal: deadline.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    }
    return await readMediaBlob(response, end - start + 1, { start, end, total });
  } finally {
    deadline.cleanup();
  }
}

export async function createEntryRangeReader(entry: DriveEntry, signal?: AbortSignal) {
  let googleSource: GoogleRangeSource | null =
    entry.storageProvider === 'google_drive'
      ? await resolveGoogleRangeSource(entry.id, signal)
      : null;
  const read = async (start: number, end: number, signal?: AbortSignal): Promise<Blob> => {
    if (!googleSource) {
      return fetchRange(entry.id, start, end, entry.sizeBytes, signal);
    }
    try {
      return await fetchGoogleRange(googleSource, start, end, entry.sizeBytes, signal);
    } catch (error) {
      if ((error as { status?: number }).status !== 401) throw error;
      googleSource = await resolveGoogleRangeSource(entry.id, signal, true);
      return fetchGoogleRange(googleSource, start, end, entry.sizeBytes, signal);
    }
  };
  return (start: number, end: number, signal?: AbortSignal) =>
    reuseVideoRanges(entry, start, end, (first, last) => read(first, last, signal));
}

// At most one speculative request per download and two across the tab.
const speculative = createPool(2);
export function rangeWindow(
  read: Awaited<ReturnType<typeof createEntryRangeReader>>,
  total: number,
  stride: number,
  control?: TransferControl,
) {
  const controller = new AbortController();
  const run = (start: number, end: number) =>
    requests.run('download', () => read(start, end, controller.signal), controller.signal);
  const abort = () => controller.abort(control?.signal?.reason);
  control?.signal?.addEventListener('abort', abort, { once: true });
  if (control?.signal?.aborted) abort();
  let pending: Promise<Blob> | undefined;
  const release = () => {
    if (pending) speculative.release();
    pending = undefined;
  };
  return {
    async take(start: number, end: number) {
      controller.signal.throwIfAborted();
      const part = await (pending ?? run(start, end));
      release();
      controller.signal.throwIfAborted();
      if (part.size !== end - start + 1) throw new Error('File corrupted or truncated');
      if (
        end + 1 < total &&
        !control?.shouldPause?.() &&
        requests.canPrefetch() &&
        speculative.tryAcquire()
      ) {
        pending = Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          return run(end + 1, Math.min(total - 1, end + stride));
        });
        pending.catch(() => undefined);
      }
      return part;
    },
    dispose() {
      control?.signal?.removeEventListener('abort', abort);
      controller.abort();
      release();
    },
  };
}
