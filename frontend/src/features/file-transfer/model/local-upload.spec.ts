import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appConfig } from '@/shared/config/app-config';
import { requests } from '@/shared/lib/transfers/request-scheduler';
import { DRIVE_TRANSFER_CHUNK_SIZE as size } from '@/shared/lib/transfers/transfer-limits';
import { uploadLocal } from './local-upload';
import type { UploadContext, TransferControl } from './transfer-control';

const block = new Blob([new Uint8Array(size)]);
const total = size * 3 + 73;
function fixture(control?: TransferControl) {
  const progress: number[] = [],
    started: number[] = [],
    stopped: number[] = [];
  const finish = new Map<number, () => void>();
  const reject = new Map<number, (e: unknown) => void>();
  const post = vi.fn(
    (
      _url: string,
      _blob: Blob,
      { headers, signal }: { headers: Record<string, string>; signal: AbortSignal },
    ) => {
      const index = Number(headers['X-Chunk-Index']);
      started.push(index);
      return new Promise<void>((ok, fail) => {
        finish.set(index, ok);
        reject.set(index, fail);
        signal.addEventListener(
          'abort',
          () => {
            stopped.push(index);
            fail(signal.reason);
          },
          { once: true },
        );
      });
    },
  );
  async function* frames() {
    yield block;
    yield block;
    yield block;
    yield block.slice(0, 73);
  }
  const context: UploadContext = {
    file: new File([], 'sample'),
    fileId: 99,
    client: { post } as unknown as UploadContext['client'],
    encryptedSize: total,
    fdk: new Uint8Array(32),
    baseNonce: new Uint8Array(24),
    preparedParts: frames(),
    onProgress: (p) => progress.push(p.loaded),
    control,
  };
  return { context, started, progress, stopped, finish, reject };
}
const wait = async (test: () => void) => vi.waitFor(test, { interval: 5, timeout: 2000 });
describe('local upload concurrency', () => {
  beforeEach(() => {
    appConfig.uploadApiUrl = 'https://upload.example.invalid/backend';
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('waits for recovery before allowing two writes, credits each response irrespective of order', async () => {
    const f = fixture();
    const done = uploadLocal(f.context);
    await wait(() => expect(f.started).toEqual([0]));
    expect(f.progress).toEqual([]);
    f.finish.get(0)!();
    await wait(() => expect(f.started).toEqual([0, 1, 2]));
    f.finish.get(2)!();
    await wait(() => expect(f.started).toEqual([0, 1, 2, 3]));
    f.finish.get(3)!();
    await wait(() => expect(f.progress.at(-1)).toBe(size * 2 + 73));
    f.finish.get(1)!();
    await done;
    expect(f.progress).toEqual([size, 2 * size, 2 * size + 73, total]);
  });

  it('credits sparse confirmations and skips their prepared bytes', async () => {
    const f = fixture();
    const done = uploadLocal(f.context, new Set([0, 2]));
    await wait(() => expect(f.started).toEqual([1, 3]));
    f.finish.get(3)!();
    f.finish.get(1)!();
    await done;
    expect(f.progress).toEqual([2 * size, 2 * size + 73, total]);
  });

  it('aborts the sibling and reports the original error before cleanup', async () => {
    const f = fixture();
    const done = uploadLocal(f.context, new Set([0]));
    await wait(() => expect(f.started).toEqual([1, 2]));
    const failure = new Error('disk');
    f.reject.get(2)!(failure);
    await expect(done).rejects.toBe(failure);
    expect(f.stopped).toEqual([1]);
    expect(f.progress).toEqual([size]);
    expect(f.started).toEqual([1, 2]);
  });

  it('cancels both active writes and publishes no later updates', async () => {
    const controller = new AbortController();
    const f = fixture({ signal: controller.signal });
    const done = uploadLocal(f.context, new Set([0]));
    await wait(() => expect(f.started).toEqual([1, 2]));
    controller.abort();
    await expect(done).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.stopped).toEqual([1, 2]);
    expect(f.progress).toEqual([size]);
  });

  it.each(['3g', 'playback'])(
    'retains one slot in %s and rechecks pause while a slot is pending',
    async (mode) => {
      if (mode === '3g') vi.stubGlobal('navigator', { connection: { effectiveType: '3g' } });
      let resume!: () => void;
      const gate = new Promise<void>((r) => {
        resume = r;
      });
      const held = mode === 'playback' ? requests.run('playback', () => gate) : Promise.resolve();
      let paused = false;
      const f = fixture({ shouldPause: () => paused });
      try {
        const done = uploadLocal(f.context, new Set([0]));
        await wait(() => expect(f.started).toEqual([1]));
        paused = true;
        f.finish.get(1)!();
        await wait(() => expect(f.progress.at(-1)).toBe(2 * size));
        expect(f.started).toEqual([1]);
        paused = false;
        await wait(() => expect(f.started).toEqual([1, 2]));
        f.finish.get(2)!();
        await wait(() => expect(f.started).toEqual([1, 2, 3]));
        f.finish.get(3)!();
        await done;
        expect(f.progress.at(-1)).toBe(total);
      } finally {
        resume();
        await held;
      }
    },
  );

  it('rechecks a pause made after queueing behind six playback requests', async () => {
    let release!: () => void;
    const barrier = new Promise<void>((r) => {
      release = r;
    });
    const reads = Promise.all(
      Array.from({ length: 6 }, () => requests.run('playback', () => barrier)),
    );
    let paused = false;
    const shouldPause = vi.fn(() => paused);
    const f = fixture({ shouldPause });
    const done = uploadLocal(f.context, new Set([0, 1, 2]));
    await wait(() => expect(shouldPause.mock.calls.length).toBeGreaterThanOrEqual(2));
    paused = true;
    release();
    await reads;
    await wait(() => expect(shouldPause.mock.calls.length).toBeGreaterThanOrEqual(4));
    expect(f.started).toEqual([]);
    paused = false;
    await wait(() => expect(f.started).toEqual([3]));
    f.finish.get(3)!();
    await done;
  });
});
