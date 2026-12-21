import type { KasumiApi } from '../api/kasumi-api';
import { withDeadlineSignal } from '@/shared/lib/transfers/transfer-limits';

// A scope belongs to this tab/session. The sequence invalidates a request that
// reaches the server after a newer folder selection or lock.
export function createPathWarmup(api: Pick<KasumiApi, 'warmObjects'>) {
  let scope = '';
  let sequence = 0;
  let pending: AbortController | undefined;
  let vault: number | undefined;
  let last: string[] = [];

  async function send(vaultId: number, objects: string[]) {
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    const deadline = withDeadlineSignal(controller.signal, 5000);
    try {
      scope ||= Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
        b.toString(16).padStart(2, '0'),
      ).join('');
      await api.warmObjects(vaultId, { scope, sequence: ++sequence, objects }, deadline.signal);
    } catch {
      // Foreground reads resolve paths independently if the hint is unavailable.
    } finally {
      deadline.cleanup();
      if (pending === controller) pending = undefined;
    }
  }

  function clear() {
    if (vault !== undefined) void send(vault, []);
    vault = undefined;
    last = [];
  }

  function show(vaultId: number, objectGroups: Iterable<readonly string[]>) {
    const objects = new Set<string>();
    for (const group of objectGroups) {
      for (const id of group) {
        objects.add(id);
        if (objects.size === 48) break;
      }
      if (objects.size === 48) break;
    }
    if (objects.size === 0) return clear();
    if (vault === vaultId && objects.size === last.length && last.every((id) => objects.has(id)))
      return;
    vault = vaultId;
    last = [...objects];
    void send(vaultId, last);
  }
  return { clear, show };
}
