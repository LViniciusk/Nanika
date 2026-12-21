// Readers can leave independently. Only the last one cancels the underlying I/O.
export class SharedRead<T> {
  private readonly controller = new AbortController();
  private readers = 0;
  readonly result: Promise<T>;

  constructor(read: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal) {
    const cancel = () => this.abort();
    if (parent?.aborted) this.abort();
    parent?.addEventListener('abort', cancel, { once: true });
    const pending = read(this.controller.signal);
    this.result = parent
      ? pending.finally(() => parent.removeEventListener('abort', cancel))
      : pending;
  }

  get aborted() {
    return this.controller.signal.aborted;
  }

  abort() {
    this.controller.abort();
  }

  join(signal?: AbortSignal): Promise<T> {
    this.readers++;
    if (!signal) return this.result;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        if (--this.readers === 0) this.abort();
        reject(signal.reason);
      };
      signal.addEventListener('abort', cancel, { once: true });
      this.result.then(
        (data) => {
          signal.removeEventListener('abort', cancel);
          resolve(data);
        },
        (error) => {
          signal.removeEventListener('abort', cancel);
          reject(error);
        },
      );
      if (signal.aborted) cancel();
    });
  }
}

// Coalesce concurrent ciphertext reads only. The caller owns any persistent cache.
export function createSharedRead() {
  const jobs = new Map<string, SharedRead<Uint8Array>>();
  async function read(
    key: string,
    load: (signal: AbortSignal) => Promise<Uint8Array>,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    let job = jobs.get(key);
    if (!job || job.aborted) {
      const current = new SharedRead(load);
      jobs.set(key, current);
      const release = () => {
        if (jobs.get(key) === current) jobs.delete(key);
      };
      void current.result.then(release, release);
      job = current;
    }
    return job.join(signal);
  }
  function clear() {
    for (const job of jobs.values()) job.abort();
    jobs.clear();
  }
  return { read, clear };
}
