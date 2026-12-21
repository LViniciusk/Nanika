import { afterEach, describe, expect, it, vi } from 'vitest';
import { MetadataPool, type MetadataRequest } from './metadata-pool';

function fixture() {
  const messages: MetadataRequest[] = [];
  const workers: Worker[] = [];
  vi.stubGlobal('navigator', { hardwareConcurrency: 8 });
  const pool = new MetadataPool(() => {
    const worker = {
      terminate: vi.fn(),
      postMessage: (data: MetadataRequest) => messages.push(structuredClone(data)),
    } as unknown as Worker;
    workers.push(worker);
    return worker;
  });
  return { pool, messages, workers };
}
afterEach(() => vi.unstubAllGlobals());

describe('metadata worker pool', () => {
  it('preloads workers only once without sending data and reuses them for the first batch', async () => {
    const { pool, workers, messages } = fixture();
    pool.warmUp();
    pool.warmUp();
    expect(workers).toHaveLength(2);
    expect(messages).toHaveLength(0);
    const pending = pool.process(['a'], new Uint8Array(32));
    expect(workers).toHaveLength(2);
    expect(messages).toHaveLength(1);
    pool.close();
    expect(await pending).toBeNull();
    expect(workers.every((w) => vi.mocked(w.terminate).mock.calls.length === 1)).toBe(true);
  });
  it('preserves order, caps concurrency and transfers copies of the key', async () => {
    const { pool, workers, messages } = fixture();
    const key = new Uint8Array(32).fill(99);
    const batch = pool.process(
      Array.from({ length: 300 }, (_, id) => String(id)),
      key,
    );
    expect(workers).toHaveLength(2);
    expect(messages.map((m) => m.names.length)).toEqual([256, 44]);
    for (const index of [1, 0]) {
      const msg = messages[index]!;
      expect(Array.from(msg.key)).toEqual(Array.from(key));
      msg.key.fill(0);
      workers[index]!.onmessage!(
        new MessageEvent('message', {
          data: msg.names.map((name) => ({ name, key: name, normalized: name })),
        }),
      );
    }
    expect((await batch)?.[256]?.name).toBe('256');
    expect(key[0]).toBe(99);
    pool.close();
    expect(workers.every((w) => vi.mocked(w.terminate).mock.calls.length === 1)).toBe(true);
  });
  it('cancels queued and active work on lock and ignores late replies', async () => {
    const { pool, workers } = fixture();
    const key = new Uint8Array(32);
    const jobs = Array.from({ length: 6 }, () => pool.process(['x'], key));
    expect(workers).toHaveLength(2);
    const late = workers[0]!.onmessage!.bind(workers[0]!);
    pool.close();
    late(new MessageEvent('message', { data: [null] }));
    expect(await Promise.all(jobs)).toEqual([null, null, null, null, null, null]);
  });
  it('degrades to the scalar path after invalid results or worker startup failure', async () => {
    const { pool, workers } = fixture();
    const key = new Uint8Array(32);
    const job = pool.process(['cipher'], key);
    workers[0]!.onmessage!(new MessageEvent('message', { data: [] }));
    expect(await job).toBeNull();
    expect(await pool.process(['next'], key)).toBeNull();
    expect(workers).toHaveLength(1);
    const unavailable = new MetadataPool(() => {
      throw Error('blocked');
    });
    expect(await unavailable.process(['cipher'], key)).toBeNull();
  });
});
