import { createBLAKE3 } from 'hash-wasm';
import { parallelDigest } from '@/shared/crypto/parallel-digest';
import { SUBTREE_BYTES } from '@/shared/crypto/blake3-simd';
import { hashesEqual } from './pack-reader';
import { KasumiBridgeError, MAX_CHUNK_SLICE_SIZE, type ChunkedFileEntry } from './types';

export async function contentDigest(bytes: Uint8Array, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (bytes.length >= SUBTREE_BYTES && typeof Worker !== 'undefined') {
    const source =
      bytes.buffer instanceof ArrayBuffer
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : bytes.slice();
    const digest = await parallelDigest(new Blob([source]), signal);
    if (digest) return digest;
  }
  const hasher = await createBLAKE3(256);
  signal?.throwIfAborted();
  return hasher.update(bytes).digest('binary');
}

const WINDOW_BYTES = 16 * 1024 * 1024;
interface StreamOptions {
  signal?: AbortSignal;
  concurrency: number;
  read: (index: number, signal: AbortSignal) => Promise<Uint8Array>;
  write: (chunk: Uint8Array, offset: number) => Promise<void> | void;
  progress?: (loaded: number, completed: number) => void;
}

// Each reader verifies its own FastCDC chunk. Fold and write in original file order.
// Bound the window by bytes as well as count, allowing a single large valid chunk.
export async function streamKasumiContent(entry: ChunkedFileEntry, options: StreamOptions) {
  const { signal, read, write } = options;
  signal?.throwIfAborted();
  const abort = new AbortController();
  const cancel = () => abort.abort(signal?.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  const pending: Promise<Uint8Array>[] = [];
  let next = 0,
    bytes = 0,
    loaded = 0;
  try {
    const digest = await createBLAKE3(256);
    const limit = Math.max(1, Math.min(6, options.concurrency));
    for (let i = 0; i < entry.chunks.length; i++) {
      abort.signal.throwIfAborted();
      while (next < entry.chunks.length && pending.length < limit) {
        const size = entry.chunks[next]!.size;
        if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_CHUNK_SLICE_SIZE)
          throw new KasumiBridgeError('INVALID_ENCODING', 'Tamanho de bloco inválido.');
        if (pending.length && bytes + size > WINDOW_BYTES) break;
        const job = read(next++, abort.signal);
        job.catch(() => undefined);
        pending.push(job);
        bytes += size;
      }
      const chunk = await pending.shift()!;
      try {
        abort.signal.throwIfAborted();
        if (
          chunk.length !== entry.chunks[i]!.size ||
          BigInt(loaded + chunk.length) > entry.fileSize
        )
          throw new KasumiBridgeError('HASH_MISMATCH', 'Tamanho do arquivo divergente.');
        digest.update(chunk);
        await write(chunk, loaded);
        abort.signal.throwIfAborted();
        loaded += chunk.length;
        bytes -= chunk.length;
        if (i + 1 < entry.chunks.length) options.progress?.(loaded, i + 1);
      } finally {
        chunk.fill(0);
      }
    }
    if (BigInt(loaded) !== entry.fileSize || !hashesEqual(digest.digest('binary'), entry.fileHash))
      throw new KasumiBridgeError('HASH_MISMATCH', 'Falha ao verificar a integridade do arquivo.');
    options.progress?.(loaded, entry.chunks.length);
  } finally {
    signal?.removeEventListener('abort', cancel);
    abort.abort();
    for (const job of pending)
      void job.then(
        (chunk) => chunk.fill(0),
        () => undefined,
      );
  }
}
