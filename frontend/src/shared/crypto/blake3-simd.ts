// One independent, aligned BLAKE3 subtree. See scripts/blake3/adapter.c.
export const SUBTREE_BYTES = 2 * 1024 * 1024;
export const PAIR_BYTES = 64;

interface Blake3Exports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  input(): number;
  subtree(index: number, length: number): void;
  reset(): void;
  append(length: number): void;
  finish(): void;
}

export function instantiateBlake3(module: WebAssembly.Module) {
  const api = new WebAssembly.Instance(module).exports as Blake3Exports;
  const bytes = new Uint8Array(api.memory.buffer, api.input(), SUBTREE_BYTES);
  api.reset();
  return {
    subtree(index: number, data: Uint8Array) {
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index > 0xffffffff ||
        !data.length ||
        data.length > SUBTREE_BYTES
      )
        throw new RangeError('Invalid BLAKE3 subtree');
      try {
        bytes.set(data);
        api.subtree(index, data.length);
        return bytes.slice(0, PAIR_BYTES);
      } finally {
        bytes.fill(0, 0, Math.max(PAIR_BYTES, data.length));
      }
    },
    append(pair: Uint8Array, length: number) {
      if (
        pair.length !== PAIR_BYTES ||
        !Number.isInteger(length) ||
        length < 1 ||
        length > SUBTREE_BYTES
      )
        throw new RangeError('Invalid BLAKE3 chaining values');
      bytes.set(pair);
      api.append(length);
    },
    finish() {
      api.finish();
      const digest = bytes.slice(0, 32);
      bytes.fill(0, 0, PAIR_BYTES);
      api.reset();
      return digest;
    },
  };
}
