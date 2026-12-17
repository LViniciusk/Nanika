import { openBrowserDownload } from './browser-download';
export const MAX_BUFFERED_DOWNLOAD = 128 * 1024 * 1024;
export interface WritableFileStreamLike {
  write(data: BufferSource | Blob): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

interface SaveFilePickerHandleLike {
  createWritable(): Promise<WritableFileStreamLike>;
}

type ShowSaveFilePickerFn = (options?: {
  suggestedName?: string;
}) => Promise<SaveFilePickerHandleLike>;

export function isAbortError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError',
  );
}

function waitForSaveDialog<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export async function openDownloadWritable(
  filename: string,
  sizeBytes: number,
  signal?: AbortSignal,
  bufferLimit = MAX_BUFFERED_DOWNLOAD,
): Promise<WritableFileStreamLike | null> {
  signal?.throwIfAborted();
  let fileHandle: SaveFilePickerHandleLike | null = null;
  if (sizeBytes > bufferLimit) {
    const picker = (globalThis as unknown as { showSaveFilePicker?: ShowSaveFilePickerFn })
      .showSaveFilePicker;
    if (typeof picker === 'function') {
      try {
        fileHandle = await waitForSaveDialog(picker({ suggestedName: filename }), signal);
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) throw error;
        fileHandle = null;
      }
    }
  }

  let writable: WritableFileStreamLike | null = null;
  if (fileHandle) {
    try {
      signal?.throwIfAborted();
      writable = await waitForSaveDialog(
        fileHandle.createWritable().then(async (destination) => {
          if (signal?.aborted) {
            await destination.abort?.(signal.reason).catch(() => {});
            signal.throwIfAborted();
          }
          return destination;
        }),
        signal,
      );
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error;
      writable = null;
    }
  }
  if (!writable && sizeBytes > bufferLimit) return openBrowserDownload(filename, signal);
  return writable;
}

export function requireBufferedLimit(size: number) {
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_BUFFERED_DOWNLOAD)
    throw new Error(
      'Para baixar arquivos acima de 128 MiB, use um navegador que permita salvar diretamente no disco.',
    );
}
