import { afterEach, expect, it, vi } from 'vitest';
import { clearVideoRanges, rememberVideoRange, reuseVideoRanges } from './video-ranges';
const file = { id: 4, encryptedFdk: 'wrapped', sizeBytes: 12 };
afterEach(clearVideoRanges);
it('reassembles overlapping offsets and requests only the gap', async () => {
  rememberVideoRange(file, 0, new Blob(['abc']));
  rememberVideoRange(file, 2, new Blob(['cde']));
  rememberVideoRange(file, 9, new Blob(['jkl']));
  const read = vi.fn(async () => new Blob(['fghi']));
  const output = await reuseVideoRanges(file, 1, 10, read);
  expect(read).toHaveBeenCalledWith(5, 8);
  expect(
    await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.readAsText(output);
    }),
  ).toBe('bcdefghijk');
  await reuseVideoRanges(file, 0, 4, read);
  expect(read).toHaveBeenCalledOnce();
});
it('separates links, replacement keys and locked sessions', async () => {
  rememberVideoRange(file, 0, new Blob(['abc']));
  const read = vi.fn(async () => new Blob(['abc']));
  await reuseVideoRanges({ ...file, shareUuid: 'abc' }, 0, 2, read);
  await reuseVideoRanges({ ...file, encryptedFdk: 'other' }, 0, 2, read);
  clearVideoRanges();
  await reuseVideoRanges(file, 0, 2, read);
  expect(read).toHaveBeenCalledTimes(3);
});
