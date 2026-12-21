import { it, expect, vi } from 'vitest';
import { rangeWindow } from './range-download';

it('prefetches only one adjacent range and aborts that request on dispose', async () => {
  const cancel = vi.fn();
  const read = vi.fn(async (start: number, _end: number, signal?: AbortSignal) => {
    if (!start) return new Blob(['abcd']);
    return new Promise<Blob>((_, reject) =>
      signal!.addEventListener('abort', () => {
        cancel();
        reject(signal!.reason);
      }),
    );
  });
  const window = rangeWindow(read, 13, 4);
  try {
    await window.take(0, 3);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith(4, 7, expect.anything());
  } finally {
    window.dispose();
  }
  expect(cancel).toHaveBeenCalledOnce();
});
it('skips lookahead on pause and rejects a truncated range', async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(new Blob(['abcd']))
    .mockResolvedValueOnce(new Blob(['a']));
  const window = rangeWindow(read, 8, 4, { shouldPause: () => true });
  try {
    await window.take(0, 3);
    expect(read).toHaveBeenCalledOnce();
    await expect(window.take(4, 7)).rejects.toThrow('truncated');
  } finally {
    window.dispose();
  }
});
