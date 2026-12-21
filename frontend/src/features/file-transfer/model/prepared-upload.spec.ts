// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { prepareUpload } from './prepared-upload';
import { encryptFileParts } from '@/shared/crypto/kasumi-crypto';
import { KASUMI_CHUNK_SIZE } from '@/shared/crypto/kasumi-format';

it('seals only the first chunk ahead of initialization, then streams the exact NANI bytes once', async () => {
  const file = new File([new Uint8Array(KASUMI_CHUNK_SIZE + 123).fill(13)], 'test');
  const key = new Uint8Array(32);
  const nonce = new Uint8Array(24);
  const read = vi.spyOn(file, 'slice');
  const prepared = prepareUpload(file, key, nonce);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  const actual: Blob[] = [];
  for await (const part of prepared.parts) actual.push(part);
  await prepared.close();
  expect(read).toHaveBeenCalledTimes(2);
  const expected: Blob[] = [];
  for await (const part of encryptFileParts(file, key, nonce)) expected.push(part);
  expect(
    Buffer.compare(
      Buffer.from(await new Blob(actual).arrayBuffer()),
      Buffer.from(await new Blob(expected).arrayBuffer()),
    ),
  ).toBe(0);
});
it('closes speculative work on initialization failure without reading further chunks', async () => {
  const file = new File([new Uint8Array(KASUMI_CHUNK_SIZE + 123)], 'test');
  const read = vi.spyOn(file, 'slice');
  const prepared = prepareUpload(file, new Uint8Array(32), new Uint8Array(24));
  await prepared.close();
  expect(read).toHaveBeenCalledTimes(1);
});
