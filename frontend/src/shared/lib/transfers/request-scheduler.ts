export const PLAYBACK_LIMIT = 6;

type Priority = 'playback' | 'download' | 'upload' | 'thumbnail';
type Slot = { start: () => void };
type Device = {
  deviceMemory?: number;
  connection?: { effectiveType?: string; saveData?: boolean };
};

export function backgroundLimit(
  device: Device = (globalThis.navigator as Device | undefined) ?? {},
) {
  const { deviceMemory, connection } = device;
  if (
    connection?.saveData ||
    ['slow-2g', '2g', '3g'].includes(connection?.effectiveType ?? '') ||
    (deviceMemory && deviceMemory <= 2)
  )
    return 1;
  return deviceMemory && deviceMemory <= 4 ? 2 : 4;
}

// Playback can occupy all six slots. Other requests share the device budget
// and yield the next available slot to playback without cancelling active I/O.
export function createRequestScheduler(limit = () => backgroundLimit()) {
  const media = new Set<Slot>();
  const normal = new Set<Slot>();
  const thumbnails = new Set<Slot>();
  let playing = 0,
    active = 0;
  function drain() {
    while (active + playing < PLAYBACK_LIMIT) {
      const urgent = media.values().next().value;
      if (urgent) {
        media.delete(urgent);
        playing++;
        urgent.start();
        continue;
      }
      if (active >= (playing ? 1 : limit())) break;
      const queue = normal.size ? normal : thumbnails;
      const next = queue.values().next().value;
      if (!next) break;
      queue.delete(next);
      active++;
      next.start();
    }
  }
  function run<T>(priority: Priority, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const queue = priority === 'playback' ? media : priority === 'thumbnail' ? thumbnails : normal;
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      function cancel() {
        queue.delete(slot);
        reject(signal?.reason);
      }
      const slot = {
        start: () => {
          signal?.removeEventListener('abort', cancel);
          void (async () => {
            try {
              signal?.throwIfAborted();
              resolve(await work());
            } catch (error) {
              reject(error);
            } finally {
              if (priority === 'playback') playing--;
              else active--;
              drain();
            }
          })();
        },
      };
      queue.add(slot);
      signal?.addEventListener('abort', cancel, { once: true });
      drain();
    });
  }
  return { run, canPrefetch: () => !playing && !media.size && limit() > 1 };
}
export const requests = createRequestScheduler();
