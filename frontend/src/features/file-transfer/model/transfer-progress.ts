import type { TransferItem } from './transfer-queue';
function formatSpeed(bytesPerSecond: number): string {
  if (bytesPerSecond < 1024) return `${bytesPerSecond.toFixed(1)} B/s`;
  if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

const PROGRESS_UI_THROTTLE_MS = 100;
const PROGRESS_SPEED_WINDOW_MS = 10_000;

export function updateProgress(
  item: TransferItem,
  loaded: number,
  total: number,
  transferLastUiUpdateAt: Map<number, number>,
): void {
  const id = item.id;
  const now = Date.now();
  const isFinal = total > 0 && loaded >= total;
  const lastUiAt = transferLastUiUpdateAt.get(id) ?? 0;
  if (!isFinal && now - lastUiAt < PROGRESS_UI_THROTTLE_MS) {
    return;
  }
  transferLastUiUpdateAt.set(id, now);
  const previousSample =
    item.history.length > 0 ? item.history[item.history.length - 1]! : undefined;
  let history: TransferItem['history'];
  if (previousSample && loaded < previousSample.bytes) {
    history = [{ bytes: loaded, time: now }];
  } else {
    history = [...item.history, { bytes: loaded, time: now }].filter(
      (sample) => now - sample.time <= PROGRESS_SPEED_WINDOW_MS,
    );
    if (history.length < 2 && previousSample && previousSample.time < now) {
      history = [previousSample, { bytes: loaded, time: now }];
    }
  }
  let speed: string | null = 'Calculando...';
  let eta: string | null = '--:-- restantes';
  if (history.length >= 2) {
    const first = history[0]!;
    const last = history[history.length - 1]!;
    const seconds = (last.time - first.time) / 1000;
    const bytes = last.bytes - first.bytes;
    if (seconds > 0 && bytes >= 0) {
      const perSecond = bytes / seconds;
      speed = formatSpeed(perSecond);
      if (perSecond > 0) {
        const remaining = Math.max(0, Math.ceil((total - loaded) / perSecond));
        const minutes = Math.floor(remaining / 60);
        const rest = remaining % 60;
        eta = `${minutes.toString().padStart(2, '0')}:${rest
          .toString()
          .padStart(2, '0')} restantes`;
      }
    }
  }
  Object.assign(item, {
    progress: total > 0 ? Math.round((loaded / total) * 100) : 0,
    bytesTransferred: loaded,
    totalBytes: total,
    history,
    speed,
    eta,
  });
}
