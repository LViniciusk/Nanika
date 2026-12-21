export function createPool(limit: number) {
  let available = limit;
  const waiting = new Set<() => void>();
  function release() {
    const next = waiting.values().next().value;
    if (next) {
      waiting.delete(next);
      next();
    } else available++;
  }
  function tryAcquire() {
    if (!available) return false;
    available--;
    return true;
  }
  async function run<T>(job: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (!tryAcquire())
      await new Promise<void>((resolve, reject) => {
        const resume = () => {
          signal?.removeEventListener('abort', abort);
          resolve();
        };
        const abort = () => {
          waiting.delete(resume);
          reject(signal?.reason);
        };
        waiting.add(resume);
        signal?.addEventListener('abort', abort, { once: true });
      });
    try {
      signal?.throwIfAborted();
      return await job();
    } finally {
      release();
    }
  }
  return { tryAcquire, release, run };
}
