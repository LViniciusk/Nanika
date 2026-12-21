import { appConfig } from '@/shared/config/app-config';

type OperationSignal =
  | 'google_credentials'
  | 'google_headers'
  | 'google_body'
  | 'header_decrypt'
  | 'drive_open'
  | 'drive_catalog'
  | 'drive_quota'
  | 'drive_targets'
  | 'drive_folder'
  | 'drive_upload'
  | 'drive_download';
type MediaSignal = 'thumbnail' | 'first_frame' | OperationSignal;
export type MediaView = 'private' | 'shared' | 'pubshare';

let enabled = false;

export function acceptTelemetryCapability(response: Response): void {
  if (response.headers?.get?.('X-Nanika-Telemetry') === '1') enabled = true;
}

export function reportMediaTiming(
  signal: MediaSignal,
  view: MediaView,
  outcome: 'success' | 'error',
  started: number,
): void {
  if (!enabled) return;
  const durationMs = Math.round(performance.now() - started);
  if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 120_000) return;
  const url = `${appConfig.apiUrl.replace(/\/$/, '')}/telemetry/browser`;
  try {
    void fetch(url, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      keepalive: true,
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ signal, view, outcome, duration_ms: durationMs }),
    }).catch(() => undefined);
  } catch {
    // The viewer must work independently of telemetry.
  }
}

export async function trackOperation<T>(
  signal: OperationSignal,
  view: MediaView,
  operation: () => Promise<T>,
  succeeded?: (result: T) => boolean,
): Promise<T> {
  const started = performance.now();
  try {
    const result = await operation();
    reportMediaTiming(signal, view, !succeeded || succeeded(result) ? 'success' : 'error', started);
    return result;
  } catch (error) {
    if (!(error instanceof Error && error.name === 'AbortError')) {
      reportMediaTiming(signal, view, 'error', started);
    }
    throw error;
  }
}
