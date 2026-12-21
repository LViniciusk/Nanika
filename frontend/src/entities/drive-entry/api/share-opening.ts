import { appConfig } from '@/shared/config/app-config';
import {
  DRIVE_CONTROL_REQUEST_DEADLINE_MS,
  withDeadlineSignal,
} from '@/shared/lib/transfers/transfer-limits';

function requestMetadata(id: string, headers: Record<string, string>) {
  const controller = new AbortController();
  const deadline = withDeadlineSignal(controller.signal, DRIVE_CONTROL_REQUEST_DEADLINE_MS);
  const response = fetch(appConfig.apiUrl + '/share/' + encodeURIComponent(id), {
    headers,
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: deadline.signal,
  });
  // The response may fail before the route module finishes loading.
  void response.catch(deadline.cleanup);
  return { id, controller, response, cleanup: deadline.cleanup };
}

// Vue Router allocates new metadata on each navigation. Hand off the first GET
// exactly once to its own page, never across navigations or password attempts.
const pending = new WeakMap<object, ReturnType<typeof requestMetadata>>();
export function beginShareOpening(meta: object, id: string, hash: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || !/^#[A-Za-z0-9_-]{43}$/.test(hash) || pending.has(meta))
    return;
  pending.set(meta, requestMetadata(id, {}));
}

export function openShareMetadata(meta: object, id: string, headers: Record<string, string>) {
  const first = pending.get(meta);
  pending.delete(meta);
  if (first) {
    if (first.id === id && !Object.keys(headers).length) return first;
    first.controller.abort();
    first.cleanup();
  }
  return requestMetadata(id, headers);
}
