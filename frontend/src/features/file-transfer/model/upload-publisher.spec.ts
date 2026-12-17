import { it, expect, vi } from 'vitest';
import { createUploadPublisher } from './upload-publisher';

it('publishes 10000 completions in 20 batches and drops queued names on lock', () => {
  vi.useFakeTimers();
  try {
    const publish = vi.fn();
    const publisher = createUploadPublisher(publish);
    const entry = {
      id: 1,
      kind: 'file' as const,
      encryptedName: 'name',
      decryptedName: 'item',
      parentId: null,
      sizeBytes: 1,
    };
    for (let id = 1; id <= 10000; id++) publisher.add({ ...entry, id });
    expect(publish).toHaveBeenCalledTimes(20);
    expect(publish.mock.calls[19]![0][499].id).toBe(10000);
    publisher.add(entry);
    vi.advanceTimersByTime(200);
    expect(publish).toHaveBeenCalledTimes(21);
    publisher.add(entry);
    publisher.clear();
    vi.runAllTimers();
    expect(publish).toHaveBeenCalledTimes(21);
  } finally {
    vi.useRealTimers();
  }
});
