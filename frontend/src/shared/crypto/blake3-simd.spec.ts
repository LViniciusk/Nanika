// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createBLAKE3 } from 'hash-wasm';
import { afterEach, expect, it, vi } from 'vitest';
import { instantiateBlake3, SUBTREE_BYTES as size } from './blake3-simd';

const binary = readFileSync('src/shared/crypto/blake3-simd.wasm');
const compiled = new WebAssembly.Module(binary);
const input = Uint8Array.from({ length: 5 * size + 2317 }, (_, i) => i % 251);

it('preserves BLAKE3 tree counters and root flags for full, short and uneven right subtrees', async () => {
  const worker = instantiateBlake3(compiled);
  const ref = await createBLAKE3(256);
  for (const n of [
    size,
    size + 1,
    size + 1023,
    size + 1024,
    size + 1025,
    size + 2048,
    size + 2049,
    size + 4097,
    2 * size - 1,
    2 * size,
    3 * size + 1024,
    4 * size + 37,
    input.length,
  ]) {
    const root = instantiateBlake3(compiled);
    for (let start = 0; start < n; start += size) {
      const part = input.subarray(start, Math.min(start + size, n));
      root.append(worker.subtree(start / size, part), part.length);
    }
    expect(Buffer.from(root.finish()).toString('hex'), String(n)).toBe(
      ref.init().update(input.subarray(0, n)).digest('hex'),
    );
  }
});
it('rejects invalid lengths and indices at the Wasm boundary', () => {
  const worker = instantiateBlake3(compiled);
  expect(() => worker.subtree(-1, input.subarray(0, 1))).toThrow();
  expect(() => worker.subtree(0, input)).toThrow();
  expect(() => worker.append(new Uint8Array(32), size)).toThrow();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});
async function fixture(mode: 'normal' | 'fail' | 'hang') {
  let live = 0,
    peak = 0;
  const order: number[] = [];
  class TestWorker {
    engine = instantiateBlake3(compiled);
    onmessage: ((event: { data: Uint8Array | null }) => void) | null = null;
    constructor() {
      peak = Math.max(++live, peak);
    }
    terminate() {
      live--;
    }
    async postMessage(job: { blob: Blob; index: number }) {
      if (mode === 'hang') return;
      if (mode === 'fail') {
        this.onmessage?.({ data: null });
        return;
      }
      const bytes = new Uint8Array(await job.blob.arrayBuffer());
      if (job.index === 0) await new Promise((resolve) => setTimeout(resolve, 20));
      order.push(job.index);
      this.onmessage?.({ data: this.engine.subtree(job.index, bytes) });
    }
  }
  vi.stubGlobal('Worker', TestWorker);
  vi.stubGlobal('navigator', { hardwareConcurrency: 4 });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(binary)),
  );
  const { driveFileDigest } = await import('./drive-file-secret');
  return { driveFileDigest, order, peak: () => peak, live: () => live };
}
const file = new Blob([input]);
it('shares a bounded pool between files and merges out-of-order replies in original order', async () => {
  const { driveFileDigest, order, peak } = await fixture('normal');
  const ref = await createBLAKE3(256);
  const progress: number[] = [];
  const hashes = await Promise.all([
    driveFileDigest(file, undefined, (n) => progress.push(n)),
    driveFileDigest(file.slice(0, size + 1)),
  ]);
  expect(order[0]).not.toBe(0);
  expect(peak()).toBe(3);
  expect(hashes).toEqual(
    [input, input.subarray(0, size + 1)].map((bytes) =>
      Buffer.from(ref.init().update(bytes).digest('binary')).toString('base64'),
    ),
  );
  expect(progress.at(-1)).toBe(file.size);
  expect(progress).toEqual([...new Set(progress)].sort((a, b) => a - b));
});
it('falls back to the reference implementation on a worker failure', async () => {
  const { driveFileDigest, live } = await fixture('fail');
  const ref = await createBLAKE3(256);
  expect(await driveFileDigest(file)).toBe(
    Buffer.from(ref.update(input).digest('binary')).toString('base64'),
  );
  expect(live()).toBe(0);
});
it('terminates in-flight work and rejects queued jobs on cancellation without scalar retries', async () => {
  const { driveFileDigest, live } = await fixture('hang');
  const controller = new AbortController();
  const hashes = [
    driveFileDigest(file, controller.signal),
    driveFileDigest(file, controller.signal),
  ];
  await vi.waitFor(() => expect(live()).toBe(3));
  controller.abort();
  await Promise.all(hashes.map((h) => expect(h).rejects.toMatchObject({ name: 'AbortError' })));
  expect(live()).toBe(0);
});
