import { expect, it, vi } from 'vitest';
import { backgroundLimit, createRequestScheduler } from './request-scheduler';

it('prioritizes six player reads and adapts background work', async () => {
  expect(backgroundLimit({ connection: { saveData: true } })).toBe(1);
  expect(backgroundLimit({ deviceMemory: 4 })).toBe(2);
  expect(backgroundLimit({ connection: { effectiveType: '3g' } })).toBe(1);
  const scheduler = createRequestScheduler(() => 4);
  const started: string[] = [];
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reads = Array.from({ length: 6 }, () =>
    scheduler.run('playback', async () => {
      started.push('play');
      await hold;
    }),
  );
  const thumb = scheduler.run('thumbnail', async () => {
    started.push('thumb');
  });
  const normal = scheduler.run('download', async () => {
    started.push('download');
  });
  expect(started).toHaveLength(6);
  expect(scheduler.canPrefetch()).toBe(false);
  release();
  await Promise.all([...reads, thumb, normal]);
  expect(started.slice(-2)).toEqual(['download', 'thumb']);
  expect(scheduler.canPrefetch()).toBe(true);
});
it('drops a cancelled queued request and releases capacity on failures', async () => {
  const scheduler = createRequestScheduler(() => 1);
  const controller = new AbortController();
  const work = vi.fn();
  let finish!: () => void;
  const first = scheduler.run(
    'upload',
    () =>
      new Promise<void>((r) => {
        finish = r;
      }),
  );
  const second = scheduler.run('download', work, controller.signal);
  controller.abort();
  await expect(second).rejects.toMatchObject({ name: 'AbortError' });
  expect(work).not.toHaveBeenCalled();
  finish();
  await first;
  await expect(
    scheduler.run('download', async () => {
      throw new Error('network');
    }),
  ).rejects.toThrow('network');
  await scheduler.run('download', work);
  expect(work).toHaveBeenCalledOnce();
});
