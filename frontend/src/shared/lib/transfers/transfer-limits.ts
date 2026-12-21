/** Maximum application-level block used for Drive HTTP transfer requests. */
export const DRIVE_TRANSFER_CHUNK_SIZE = 4 * 1024 * 1024;

/** Total wait budgets, explicitly selected by the request owner. */
export const DRIVE_CONTROL_REQUEST_DEADLINE_MS = 30_000;
export const DRIVE_CHUNK_REQUEST_DEADLINE_MS = 5 * 60_000;

export interface DeadlineSignalHandle {
  signal: AbortSignal;
  cleanup: () => void;
}

/** Wraps an optional parent AbortSignal with a per-request deadline timer. */
export function withDeadlineSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): DeadlineSignalHandle {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const forwardAbort = () => {
    controller.abort(parentSignal?.reason);
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', forwardAbort, { once: true });
    }
  }

  if (!controller.signal.aborted && timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    timer = setTimeout(() => {
      controller.abort(new DOMException('Request deadline exceeded', 'TimeoutError'));
    }, timeoutMs);
  }

  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    parentSignal?.removeEventListener('abort', forwardAbort);
  };

  return { signal: controller.signal, cleanup };
}
