import { describe, it, expect } from 'vitest';
import { frameUploadChunks } from './upload-stream-framer';

const CHUNK = 4 * 1024 * 1024;

function parts(...sizes: number[]): AsyncIterable<Blob> {
  return (async function* () {
    for (const size of sizes) yield new Blob([new Uint8Array(size)]);
  })();
}

async function collect(source: AsyncIterable<Blob>, expectedSize: number) {
  const frames = [];
  for await (const frame of frameUploadChunks(source, expectedSize)) frames.push(frame);
  return frames;
}

describe('frameUploadChunks', () => {
  it('splits encrypted parts into 4 MiB transport chunks', async () => {
    const frames = await collect(parts(CHUNK, CHUNK, CHUNK / 2), CHUNK * 2.5);
    expect(frames.map((frame) => frame.index)).toEqual([0, 1, 2]);
    expect(frames.map((frame) => frame.blob.size)).toEqual([CHUNK, CHUNK, CHUNK / 2]);
  });

  it('reframes across source part boundaries', async () => {
    const frames = await collect(parts(1024, CHUNK, 2048), CHUNK + 3072);
    expect(frames.map((frame) => frame.blob.size)).toEqual([CHUNK, 3072]);
  });

  it('rejects a size mismatch', async () => {
    await expect(collect(parts(16), 32)).rejects.toThrow(/size mismatch/i);
  });
});
