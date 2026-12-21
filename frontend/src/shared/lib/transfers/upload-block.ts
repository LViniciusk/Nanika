import { ApiError } from '@/shared/api/api-client';
import { requests } from './request-scheduler';
import { DRIVE_CHUNK_REQUEST_DEADLINE_MS, withDeadlineSignal } from './transfer-limits';

function waitForRetry(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const cancel = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

// Only use for a block whose server verifies the bytes on duplicate submission.
// Backoff and pauses do not occupy transfer slots.
export async function uploadBlock(
  send: (signal: AbortSignal) => Promise<unknown>,
  signal?: AbortSignal,
  waitWhilePaused?: () => Promise<void>,
  shouldPause?: () => boolean,
): Promise<void> {
  for (let attempt = 0; ;) {
    signal?.throwIfAborted();
    await waitWhilePaused?.();
    signal?.throwIfAborted();
    try {
      const started = await requests.run(
        'upload',
        async () => {
          // Pausing while queued must not consume a scheduler slot.
          if (waitWhilePaused && shouldPause?.()) return false;
          const deadline = withDeadlineSignal(signal, DRIVE_CHUNK_REQUEST_DEADLINE_MS);
          try {
            await send(deadline.signal);
            deadline.signal.throwIfAborted();
            return true;
          } catch (error) {
            if (deadline.signal.aborted) throw deadline.signal.reason;
            throw error;
          } finally {
            deadline.cleanup();
          }
        },
        signal,
      );
      if (started) return;
    } catch (error) {
      const transient =
        error instanceof TypeError ||
        (error instanceof ApiError && [502, 503, 504].includes(error.status)) ||
        (error instanceof DOMException && error.name === 'TimeoutError');
      if (signal?.aborted || !transient || attempt >= 2) throw error;
      await waitForRetry(250 * 4 ** attempt++, signal);
    }
  }
}
