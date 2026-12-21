import { SharedRead } from '@/shared/lib/transfers/shared-read';
import { readMediaBlob } from '@/shared/lib/transfers/bounded-media-response';
import { driveApi } from '@/entities/drive-entry/api/drive-api';
import { trackOperation } from '@/shared/lib/observability/browser-telemetry';
import {
  DRIVE_CONTROL_REQUEST_DEADLINE_MS,
  withDeadlineSignal,
} from '@/shared/lib/transfers/transfer-limits';

type GoogleSource = { url: string; token: string };
type FileIdentity = { id: number; sizeBytes: number; encryptedFdk?: string | null };

const PREFIX_BYTES = 128 * 1024;
const MAX_ENTRIES = 32;
const TTL_MS = 60_000;
let session = new AbortController();
const sources = new Map<number, { until: number; data: Promise<GoogleSource> }>();
const prefixes = new Map<number, { identity: string; until: number; data: SharedRead<Blob> }>();

export function clearPrivateGoogleMedia(): void {
  session.abort();
  session = new AbortController();
  sources.clear();
  prefixes.clear();
}

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size <= MAX_ENTRIES) return;
  const oldest = map.keys().next();
  if (!oldest.done) map.delete(oldest.value);
}

export function privateGoogleSource(fileId: number, rejectedToken?: string): Promise<GoogleSource> {
  const signal = session.signal;
  const cached = sources.get(fileId);
  if (cached && cached.until > Date.now()) {
    if (rejectedToken === undefined) return cached.data;
    return cached.data.then((source) => {
      signal.throwIfAborted();
      if (source.token !== rejectedToken || sources.get(fileId) !== cached) {
        return privateGoogleSource(fileId);
      }
      sources.delete(fileId);
      return privateGoogleSource(fileId, rejectedToken);
    });
  }
  const deadline = withDeadlineSignal(signal, DRIVE_CONTROL_REQUEST_DEADLINE_MS);
  const load = trackOperation('google_credentials', 'private', async () => {
    const credentials =
      rejectedToken === undefined
        ? await driveApi.getExternalDownloadCredentials(fileId, deadline.signal)
        : await driveApi.getExternalDownloadCredentials(fileId, deadline.signal, true);
    signal.throwIfAborted();
    return {
      url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(credentials.external_file_id)}?alt=media`,
      token: credentials.access_token,
    };
  });
  const value = {
    until: Date.now() + TTL_MS,
    data: load
      .catch((error) => {
        if (sources.get(fileId) === value) sources.delete(fileId);
        throw error;
      })
      .finally(deadline.cleanup),
  };
  remember(sources, fileId, value);
  return value.data;
}

export function readPrivateGooglePrefix(
  file: FileIdentity,
  size: number,
  reader?: AbortSignal,
): Promise<Blob> {
  if (reader?.aborted) return Promise.reject(reader.reason);
  const load = async (signal: AbortSignal): Promise<Blob> => {
    const deadline = withDeadlineSignal(signal, DRIVE_CONTROL_REQUEST_DEADLINE_MS);
    try {
      const get = (source: GoogleSource) =>
        trackOperation('google_headers', 'private', async () => {
          const response = await fetch(source.url, {
            headers: { Authorization: `Bearer ${source.token}`, Range: `bytes=0-${size - 1}` },
            credentials: 'omit',
            redirect: 'error',
            signal: deadline.signal,
          });
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
          }
          return response;
        });
      const source = await privateGoogleSource(file.id);
      signal.throwIfAborted();
      let response: Response;
      try {
        response = await get(source);
      } catch (error) {
        const status = (error as { status?: number } | null)?.status;
        if (status !== 401) throw error;
        signal.throwIfAborted();
        const replacement = await privateGoogleSource(file.id, source.token);
        signal.throwIfAborted();
        response = await get(replacement);
      }
      const blob = await trackOperation('google_body', 'private', () =>
        readMediaBlob(response, size, { start: 0, end: size - 1, total: file.sizeBytes }),
      );
      signal.throwIfAborted();
      return blob;
    } finally {
      deadline.cleanup();
    }
  };

  // The normal prefix is shared. Larger compatibility reads remain uncached.
  if (size !== Math.min(PREFIX_BYTES, Math.max(file.sizeBytes, 1)))
    return new SharedRead(load, session.signal).join(reader);
  const identity = `${file.sizeBytes}:${file.encryptedFdk ?? ''}`;
  const cached = prefixes.get(file.id);
  if (cached?.identity === identity && cached.until > Date.now() && !cached.data.aborted)
    return cached.data.join(reader);
  const value = {
    identity,
    until: Date.now() + TTL_MS,
    data: new SharedRead(load, session.signal),
  };
  void value.data.result.catch(() => {
    if (prefixes.get(file.id) === value) prefixes.delete(file.id);
  });
  remember(prefixes, file.id, value);
  return value.data.join(reader);
}
