import { createPool } from '../lib/transfers/pool';
import { withDeadlineSignal } from '../lib/transfers/transfer-limits';
import { instantiateBlake3, PAIR_BYTES, SUBTREE_BYTES } from './blake3-simd';

const capacity = Math.max(1, Math.min(4, (globalThis.navigator?.hardwareConcurrency || 2) - 1));
const slots = createPool(capacity);
const idle = new Map<Worker, ReturnType<typeof setTimeout>>();
let compiled: Promise<WebAssembly.Module | null> | undefined;
let disabled = false;

async function loadModule() {
  const deadline = withDeadlineSignal(undefined, 5000);
  try {
    const response = await fetch(new URL('./blake3-simd.wasm', import.meta.url), {
      redirect: 'error',
      credentials: 'same-origin',
      signal: deadline.signal,
    });
    if (!response.ok) throw new Error('BLAKE3 SIMD unavailable');
    return await WebAssembly.compile(await response.arrayBuffer());
  } finally {
    deadline.cleanup();
  }
}

// Idle workers are shared by all uploads in this tab. Jobs exchange Blob slices
// and two chaining values. No shared memory or vault secrets are needed.
async function compute(module: WebAssembly.Module, index: number, blob: Blob, signal: AbortSignal) {
  const existing = idle.keys().next().value;
  const worker =
    existing ?? new Worker(new URL('./blake3.worker.ts', import.meta.url), { type: 'module' });
  if (existing) {
    clearTimeout(idle.get(worker));
    idle.delete(worker);
  }
  const deadline = withDeadlineSignal(signal, 30000);
  try {
    const pair = await new Promise<Uint8Array>((resolve, reject) => {
      const fail = () => reject(new Error('BLAKE3 worker unavailable'));
      worker.onmessage = ({ data }) => {
        if (data instanceof Uint8Array && data.length === PAIR_BYTES) resolve(data);
        else fail();
      };
      worker.onerror = worker.onmessageerror = fail;
      deadline.signal.onabort = () => reject(deadline.signal.reason);
      worker.postMessage({ index, blob, module: existing ? undefined : module });
    });
    idle.set(
      worker,
      setTimeout(() => {
        idle.delete(worker);
        worker.terminate();
      }, 30000),
    );
    return pair;
  } catch (error) {
    worker.terminate();
    throw error;
  } finally {
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    deadline.signal.onabort = null;
    deadline.cleanup();
  }
}

// Merge in file order. A bounded window keeps at most capacity results outstanding,
// even when the first read stalls and later workers finish out of order.
export async function parallelDigest(
  file: Blob,
  signal?: AbortSignal,
  progress?: (loaded: number) => void,
) {
  if (disabled || typeof Worker === 'undefined' || file.size < SUBTREE_BYTES) return null;
  const module = await (compiled ??= loadModule().catch(() => null));
  signal?.throwIfAborted();
  if (!module) return null;
  const stop = new AbortController();
  const cancel = () => stop.abort(signal?.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const root = instantiateBlake3(module);
    const queue: Promise<Uint8Array>[] = [];
    let next = 0;
    for (let at = 0; at < file.size; at += SUBTREE_BYTES) {
      while (queue.length < capacity && next < file.size) {
        const index = next / SUBTREE_BYTES;
        const blob = file.slice(next, next + SUBTREE_BYTES);
        const result = slots.run(() => compute(module, index, blob, stop.signal), stop.signal);
        result.catch(() => undefined);
        queue.push(result);
        next += SUBTREE_BYTES;
      }
      const pair = await queue.shift()!;
      signal?.throwIfAborted();
      const length = Math.min(file.size - at, SUBTREE_BYTES);
      root.append(pair, length);
      pair.fill(0);
      progress?.(at + length);
    }
    return root.finish();
  } catch {
    signal?.throwIfAborted();
    disabled = true;
    return null;
  } finally {
    signal?.removeEventListener('abort', cancel);
    stop.abort();
  }
}
