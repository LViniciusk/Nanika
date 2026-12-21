export interface IndexedName {
  name: string;
  normalized: string;
  key: string;
}
export type MetadataResult = (IndexedName | null)[];
export interface MetadataRequest {
  key: Uint8Array;
  names: string[];
}

interface Job {
  names: string[];
  key: Uint8Array;
  finish: (value: MetadataResult | null) => void;
}

interface Lane {
  worker: Worker;
  active?: Job;
  timer?: ReturnType<typeof setTimeout>;
}

// Jobs are bounded. A busy pool, unsupported worker or startup failure
// delegates to the regular, time-sliced decryptor. Keys are never queued as copies.
export class MetadataPool {
  private lanes: Lane[] = [];
  private failed = false;
  private queue: Job[] = [];
  constructor(
    private readonly create = () =>
      new Worker(new URL('./metadata.worker.ts', import.meta.url), { type: 'module' }),
  ) {}

  async process(names: string[], key: Uint8Array): Promise<MetadataResult | null> {
    if (!names.length) return [];
    if (this.failed || names.length > 512 || this.queue.length >= 4) return null;
    const requests: Promise<MetadataResult | null>[] = [];
    for (let offset = 0; offset < names.length; offset += 256) {
      const slice = names.slice(offset, offset + 256);
      requests.push(
        new Promise((resolve) => this.queue.push({ names: slice, key, finish: resolve })),
      );
    }
    this.schedule();
    const results = await Promise.all(requests);
    if (results.some((r) => !r)) return null;
    return results.flatMap((r) => r!);
  }

  private get capacity() {
    return Math.min(2, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));
  }

  private createLane(): Lane {
    const lane = { worker: this.create() };
    this.lanes.push(lane);
    this.attach(lane);
    return lane;
  }

  // Start loading the crypto module without sending keys or waiting for startup.
  warmUp() {
    if (this.failed) return;
    try {
      while (this.lanes.length < this.capacity) this.createLane();
    } catch {
      this.fail();
    }
  }

  private schedule() {
    try {
      const count = this.capacity;
      while (this.queue.length) {
        let lane = this.lanes.find((item) => !item.active);
        if (!lane) {
          if (this.lanes.length >= count) return;
          lane = this.createLane();
        }
        const job = this.queue.shift()!;
        lane.active = job;
        lane.timer = setTimeout(() => this.fail(), 10000);
        const copy = new Uint8Array(job.key);
        try {
          lane.worker.postMessage({ names: job.names, key: copy }, [copy.buffer]);
        } finally {
          if (copy.byteLength) copy.fill(0);
        }
      }
    } catch {
      this.fail();
    }
  }

  private attach(lane: Lane) {
    lane.worker.onerror = lane.worker.onmessageerror = () => this.fail();
    lane.worker.onmessage = (event: MessageEvent<MetadataResult>) => {
      const job = lane.active;
      if (!job) return;
      if (
        !Array.isArray(event.data) ||
        event.data.length !== job.names.length ||
        !event.data.every(
          (value) =>
            value === null ||
            (typeof value?.name === 'string' &&
              typeof value.normalized === 'string' &&
              typeof value.key === 'string'),
        )
      ) {
        this.fail();
        return;
      }
      clearTimeout(lane.timer);
      lane.active = undefined;
      job.finish(event.data);
      this.schedule();
    };
  }
  private fail() {
    this.close();
    this.failed = true;
  }
  close() {
    for (const lane of this.lanes) {
      clearTimeout(lane.timer);
      lane.worker.onmessage = lane.worker.onerror = lane.worker.onmessageerror = null;
      lane.worker.terminate();
      lane.active?.finish(null);
      lane.active = undefined;
    }
    for (const job of this.queue) job.finish(null);
    this.queue = [];
    this.lanes = [];
    this.failed = false;
  }
}
