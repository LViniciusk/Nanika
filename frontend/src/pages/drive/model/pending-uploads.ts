import type { Ref } from 'vue';
import type { DriveState } from '@/entities/drive-entry/model/drive-state';
import { authSession } from '@/entities/session/api/auth-session';
import { vaultSession } from '@/entities/vault/model/vault-session';
import type { PendingUploadInfo } from '@/features/file-transfer/model/file-transfer';
import type { createTransferQueue } from '@/features/file-transfer/model/transfer-queue';

export async function fetchPendingUploads(signal?: AbortSignal): Promise<PendingUploadInfo[]> {
  const client = authSession.getApiClient();
  const pageSize = 200;
  const pending: PendingUploadInfo[] = [];
  for (let offset = 0; ; offset = pending.length) {
    signal?.throwIfAborted();
    const page = await client.get<{ pending_uploads: PendingUploadInfo[]; has_more: boolean }>(
      `/pending-uploads?limit=${pageSize}&offset=${offset}`,
      { withCredentials: true, bypassLogout: true, signal },
    );
    signal?.throwIfAborted();
    pending.push(...page.pending_uploads);
    if (!page.has_more || page.pending_uploads.length === 0) return pending;
  }
}

export function usePendingUploads(
  queue: ReturnType<typeof createTransferQueue>,
  entries: DriveState['entries'],
  isUnlocked: Readonly<Ref<boolean>>,
) {
  const { transfers, startTransfer, batchTransfers, transferById, updateTransfer } = queue;
  let current: { controller: AbortController; request: Promise<void> } | undefined;

  function cancelDiscovery() {
    current?.controller.abort();
    current = undefined;
  }

  function loadPendingUploads(): Promise<void> {
    if (!isUnlocked.value) return Promise.resolve();
    if (current) return current.request;
    const controller = new AbortController();
    const request = discover(controller.signal).finally(() => {
      if (current?.controller === controller) current = undefined;
    });
    current = { controller, request };
    return request;
  }

  async function discover(signal: AbortSignal): Promise<void> {
    const expired = () => signal.aborted || !isUnlocked.value;
    const knownIds = () => {
      const ids = new Set<number>();
      for (const item of transfers.value) if (item.uploadRef) ids.add(item.uploadRef.id);
      for (const entry of entries.value) if (entry.kind === 'file') ids.add(entry.id);
      return ids;
    };
    try {
      const candidates = await fetchPendingUploads(signal);
      if (expired() || candidates.length === 0) return;
      const seen = knownIds();
      const names = new Map<PendingUploadInfo, string>();
      for (const pending of candidates) {
        if (seen.has(pending.id)) continue;
        seen.add(pending.id);
        let name = 'Arquivo Desconhecido';
        try {
          name = await vaultSession.decryptMetadataName(pending.encrypted_name);
        } catch {
          // Keep the placeholder when the vault cannot decrypt the name.
        }
        if (expired()) return;
        names.set(pending, name);
      }
      // The visible tree and active uploads may change during decryption.
      const active = knownIds();
      const recovered = batchTransfers(() => {
        const items = new Map<number, PendingUploadInfo>();
        for (const [pending, name] of names) {
          if (active.has(pending.id)) continue;
          const id = startTransfer('upload', name, null, {
            isRecovery: true,
            pendingData: pending,
            initialStatus: 'paused',
          });
          items.set(id, pending);
        }
        return items;
      });
      for (const [id, pending] of recovered) {
        const item = transferById.value.get(id)!;
        item.control.paused = true;
        updateTransfer(id, {
          statusMessage: 'Aguardando arquivo original...',
          progress:
            pending.total_chunks > 0
              ? Math.round((pending.uploaded_chunks_count / pending.total_chunks) * 100)
              : 0,
        });
      }
    } catch {
      // Pending upload discovery is best-effort.
    }
  }

  return { loadPendingUploads, cancelDiscovery };
}
