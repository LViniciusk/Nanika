import { it, expect, vi } from 'vitest';
import { createSharedRead } from './shared-read';
it('joins simultaneous reads without sharing caller cancellation', async () => {
  const reads = createSharedRead();
  const first = new AbortController();
  let finish!: (bytes: Uint8Array) => void;
  const load = vi.fn(
    (_signal: AbortSignal) =>
      new Promise<Uint8Array>((resolve) => {
        finish = resolve;
      }),
  );
  const a = reads.read('key', load, first.signal);
  const b = reads.read('key', load);
  first.abort();
  await expect(a).rejects.toMatchObject({ name: 'AbortError' });
  expect(load.mock.calls[0]![0].aborted).toBe(false);
  finish(Uint8Array.of(2));
  await expect(b).resolves.toEqual(Uint8Array.of(2));
  expect(load).toHaveBeenCalledOnce();
});
it('aborts the underlying transfer when the last consumer leaves', async () => {
  const reads = createSharedRead();
  const controller = new AbortController();
  const aborted = vi.fn();
  const job = reads.read(
    'key',
    (signal) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => {
          aborted();
          reject(signal.reason);
        }),
      ),
    controller.signal,
  );
  controller.abort();
  await expect(job).rejects.toMatchObject({ name: 'AbortError' });
  expect(aborted).toHaveBeenCalledOnce();
});
