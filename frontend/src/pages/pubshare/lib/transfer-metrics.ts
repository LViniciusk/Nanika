export interface SpeedSample {
  bytes: number;
  time: number;
}

function formatSpeed(bytesPerSecond: number): string {
  if (bytesPerSecond < 1024) return `${bytesPerSecond.toFixed(0)} B/s`;
  if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

function formatEta(remainingSeconds: number): string {
  const total = Math.max(0, Math.ceil(remainingSeconds));
  if (total >= 3600) {
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    return `${hours}h ${minutes.toString().padStart(2, '0')}m restantes`;
  }
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')} restantes`;
}

export function computeSpeedAndEta(
  history: SpeedSample[],
  loadedBytes: number,
  totalBytes: number,
  now = Date.now(),
): { history: SpeedSample[]; speed: string | null; eta: string | null } {
  const nextHistory = [...history, { bytes: loadedBytes, time: now }].filter(
    (sample) => now - sample.time <= 10_000,
  );
  let speed: string | null = null;
  let eta: string | null = null;
  if (nextHistory.length >= 2) {
    const first = nextHistory[0]!;
    const last = nextHistory[nextHistory.length - 1]!;
    const elapsedSeconds = (last.time - first.time) / 1000;
    const transferredBytes = last.bytes - first.bytes;
    if (elapsedSeconds > 0 && transferredBytes >= 0) {
      const bytesPerSecond = transferredBytes / elapsedSeconds;
      speed = formatSpeed(bytesPerSecond);
      if (bytesPerSecond > 0 && totalBytes > 0) {
        eta = formatEta((totalBytes - loadedBytes) / bytesPerSecond);
      }
    }
  }
  return { history: nextHistory, speed, eta };
}
