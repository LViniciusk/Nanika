import { instantiateBlake3 } from './blake3-simd';

interface Job {
  module?: WebAssembly.Module;
  index: number;
  blob: Blob;
}
let engine: ReturnType<typeof instantiateBlake3> | undefined;
self.onmessage = async ({ data }: MessageEvent<Job>) => {
  try {
    if (data.module) engine = instantiateBlake3(data.module);
    if (!engine) throw new Error('BLAKE3 unavailable');
    const input = new Uint8Array(await data.blob.arrayBuffer());
    try {
      const pair = engine.subtree(data.index, input);
      self.postMessage(pair, { transfer: [pair.buffer] });
    } finally {
      input.fill(0);
    }
  } catch {
    self.postMessage(null);
  }
};
