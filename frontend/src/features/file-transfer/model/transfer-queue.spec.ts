import { it, expect } from 'vitest';
import { createTransferQueue } from './transfer-queue';
import { createPool, uploadPolicy } from './transfer-scheduler';

it('prunes only finished history, preserving pending uploads, references and group membership', () => {
  const q = createTransferQueue();
  const g = q.startTransferGroup('group');
  const finished = q.startTransfer('download', 'done', g);
  q.updateTransfer(finished, { status: 'success' });
  const pending = q.startTransfer('upload', 'pending', g);
  q.updateTransfer(pending, { status: 'error', uploadRef: { id: 12, provider: 'local' } });
  q.batchTransfers(() => {
    for (let i = 0; i < 1000; i++)
      q.startTransfer('upload', 'test', g, { initialStatus: 'pending' });
  });
  expect(q.transferById.value.has(finished)).toBe(false);
  expect(q.transferById.value.has(pending)).toBe(true);
  expect(q.transferGroups.value[0]?.itemIds).toHaveLength(1001);
  expect(q.transfers.value).toHaveLength(1001);
});
it('caps concurrent uploads and releases reservations on failure and cancellation', async () => {
  expect(uploadPolicy(8, '4g', true)).toEqual({ concurrency: 1, frameSize: 8388608, frames: 1 });
  expect(uploadPolicy(8, '3g')).toEqual({ concurrency: 1, frameSize: 4194304, frames: 1 });
  const pool = createPool(1);
  expect(pool.tryAcquire()).toBe(true);
  const abort = new AbortController();
  const queued = pool.run(async () => 1, abort.signal);
  abort.abort();
  await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
  const failed = pool.run(async () => {
    throw new Error('failed');
  });
  pool.release();
  await expect(failed).rejects.toThrow('failed');
  await expect(pool.run(async () => 2)).resolves.toBe(2);
  expect(
    [2, 4, 8].map((gb) => {
      const { frameSize, frames } = uploadPolicy(gb);
      return (frameSize * frames) / 1048576;
    }),
  ).toEqual([8, 48, 128]);
});
