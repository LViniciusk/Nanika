import { safeDownloadFilename } from '@/shared/utils/safe-media';
import type { WritableFileStreamLike } from './download-destination';
import { withDeadlineSignal } from './transfer-limits';

const scope = '/__nanika_download__/';

async function activeWorker(signal: AbortSignal) {
  signal.throwIfAborted();
  const registration = await new Promise<ServiceWorkerRegistration>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    void navigator.serviceWorker
      .register(scope + 'worker.js', { scope })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', cancel));
  });
  signal.throwIfAborted();
  const worker = registration.active ?? registration.installing ?? registration.waiting;
  if (!worker) throw new Error('Serviço de download indisponível.');
  if (worker.state !== 'activated') {
    await new Promise<void>((resolve, reject) => {
      const changed = () => {
        if (signal.aborted || worker.state === 'redundant' || worker.state === 'activated') {
          worker.removeEventListener('statechange', changed);
          signal.removeEventListener('abort', changed);
          if (signal.aborted) reject(signal.reason);
          else if (worker.state === 'activated') resolve();
          else reject(new Error('Falha ao ativar o serviço de download.'));
        }
      };
      worker.addEventListener('statechange', changed);
      signal.addEventListener('abort', changed);
      changed();
    });
  }
  return worker;
}

// A scoped attachment navigation lets browsers without showSaveFilePicker stream
// straight to their download manager. Wait for demand before handing off more data.
export async function openBrowserDownload(
  name: string,
  signal?: AbortSignal,
): Promise<WritableFileStreamLike | null> {
  if (
    !globalThis.isSecureContext ||
    !navigator.serviceWorker ||
    !globalThis.MessageChannel ||
    !crypto.randomUUID
  )
    return null;
  const setup = withDeadlineSignal(signal, 20000);
  let worker: ServiceWorker;
  try {
    worker = await activeWorker(setup.signal);
  } catch {
    signal?.throwIfAborted();
    return null;
  } finally {
    setup.cleanup();
  }
  signal?.throwIfAborted();
  const id = crypto.randomUUID();
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.referrerPolicy = 'no-referrer';
  const { port1: port, port2 } = new MessageChannel();
  let failure: unknown;
  let closed = false;
  let waiting:
    { expected: string; resolve: () => void; reject: (error: unknown) => void } | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  function cleanup() {
    closed = true;
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
    port.close();
    frame.remove();
  }
  function cancel() {
    if (closed) return;
    failure = signal?.reason ?? new DOMException('Download cancelado.', 'AbortError');
    port.postMessage('abort');
    waiting?.reject(failure);
    waiting = undefined;
    cleanup();
  }
  function receive(expected: string, ms: number) {
    return new Promise<void>((resolve, reject) => {
      waiting = { expected, resolve, reject };
      timeout = setTimeout(() => {
        failure = new Error('O navegador não respondeu ao download.');
        port.postMessage('abort');
        cleanup();
        waiting = undefined;
        reject(failure);
      }, ms);
    });
  }
  port.onmessageerror = cancel;
  port.onmessage = ({ data }) => {
    if (!waiting || data !== waiting.expected) {
      cancel();
      return;
    }
    clearTimeout(timeout);
    waiting.resolve();
    waiting = undefined;
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    worker.postMessage({ id, name: safeDownloadFilename(name) }, [port2]);
    await receive('ready', 10000);
    frame.src = scope + id;
    document.body.appendChild(frame);
    await receive('pull', 20000);
  } catch (error) {
    cleanup();
    throw error;
  }
  return {
    async write(data) {
      if (failure) throw failure;
      if (closed || waiting) throw new Error('Destino de download indisponível.');
      const buffer =
        data instanceof Blob
          ? await data.arrayBuffer()
          : ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice().buffer
            : data.slice(0);
      if (failure) throw failure;
      port.postMessage(buffer, [buffer]);
      await receive('pull', 300000);
    },
    async close() {
      if (failure) throw failure;
      if (closed || waiting) throw new Error('Destino de download indisponível.');
      port.postMessage('close');
      await receive('closed', 30000);
      cleanup();
    },
    async abort() {
      cancel();
    },
  };
}
