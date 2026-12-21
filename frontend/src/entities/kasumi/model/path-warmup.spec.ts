import { expect, it, vi } from 'vitest';
import { createPathWarmup } from './path-warmup';
import type { KasumiApi } from '../api/kasumi-api';

it('bounds unique paths and sends a higher sequence even if a previous hint was delayed', async () => {
  const warmObjects = vi
    .fn<KasumiApi['warmObjects']>()
    .mockImplementation(
      (_vault, _hint, signal) =>
        new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
    );
  const hints = createPathWarmup({ warmObjects });
  const names = Array.from({ length: 120 }, (_, i) => i.toString(16).padStart(64, '0'));
  hints.show(1, [[names[0]!], names]);
  const [id, first, signal] = warmObjects.mock.calls[0]!;
  expect(id).toBe(1);
  expect(first.scope).toMatch(/^[0-9a-f]{32}$/);
  expect(first.objects).toEqual(names.slice(0, 48));
  hints.show(1, [names.slice(0, 48).reverse()]);
  expect(warmObjects).toHaveBeenCalledOnce();
  hints.show(2, [names.slice(-1)]);
  expect(signal.aborted).toBe(true);
  expect(warmObjects.mock.calls[1]![1]).toEqual({
    scope: first.scope,
    sequence: 2,
    objects: names.slice(-1),
  });
  warmObjects.mockRejectedValueOnce(new Error('offline'));
  hints.show(2, []);
  expect(warmObjects.mock.calls[1]![2].aborted).toBe(true);
  expect(warmObjects.mock.calls[2]![1]).toEqual({ scope: first.scope, sequence: 3, objects: [] });
  hints.clear();
  expect(warmObjects).toHaveBeenCalledTimes(3);
  await Promise.resolve();
});
