import { computed, ref } from 'vue';
import type { PendingUploadRef, PendingUploadInfo } from './transfer-control';
import { updateProgress } from './transfer-progress';
export type TransferStatus =
  'pending' | 'processing' | 'paused' | 'cancelling' | 'cancelled' | 'success' | 'error';

interface TransferControlState {
  paused: boolean;
  aborted: boolean;
  cancelRequested: boolean;
  controller: AbortController;
}

export interface TransferItem {
  id: number;
  groupId: number | null;
  type: 'upload' | 'download';
  name: string;
  progress: number;
  status: TransferStatus;
  error: string | null;
  statusMessage: string | null;
  control: TransferControlState;
  isRecovery: boolean;
  pendingData: PendingUploadInfo | null;
  uploadFolderId?: number | null;
  uploadRef: PendingUploadRef | null;
  retryAction: (() => Promise<void>) | null;
  timestamp: Date;
  speed: string | null;
  eta: string | null;
  bytesTransferred: number;
  totalBytes: number;
  history: Array<{ bytes: number; time: number }>;
}

export interface TransferGroup {
  id: number;
  label: string;
  itemIds: number[];
  expanded: boolean;
  aggregate: boolean;
}

export function isTerminalStatus(status: TransferStatus): boolean {
  return status === 'success' || status === 'error' || status === 'cancelled';
}

export function canClearTransfer(item: TransferItem): boolean {
  return isTerminalStatus(item.status) && item.uploadRef === null;
}

export function createTransferQueue() {
  let nextTransferId = 1;
  let nextTransferGroupId = 1;
  let batchDepth = 0;
  const transfers = ref<TransferItem[]>([]);
  const transferById = computed(
    () => new Map(transfers.value.map((transfer) => [transfer.id, transfer])),
  );
  const transferLastUiUpdateAt = new Map<number, number>();
  const transferGroups = ref<TransferGroup[]>([]);
  const transfersClosed = ref(false);
  function startTransferGroup(label: string, aggregate = false): number {
    const id = nextTransferGroupId++;
    transferGroups.value.push({ id, label, itemIds: [], expanded: false, aggregate });
    return id;
  }

  function removeTransfers(ids: ReadonlySet<number>): void {
    for (const id of ids) transferLastUiUpdateAt.delete(id);
    transfers.value = transfers.value.filter((transfer) => !ids.has(transfer.id));
    for (const group of transferGroups.value) {
      group.itemIds = group.itemIds.filter((id) => !ids.has(id));
    }
    transferGroups.value = transferGroups.value.filter((group) => group.itemIds.length > 0);
  }

  function startTransfer(
    type: 'upload' | 'download',
    name: string,
    groupId: number | null = null,
    options: {
      isRecovery?: boolean;
      pendingData?: PendingUploadInfo;
      initialStatus?: TransferStatus;
      uploadFolderId?: number | null;
    } = {},
  ): number {
    const id = nextTransferId++;
    transfers.value.push({
      id,
      groupId,
      type,
      name,
      progress: 0,
      status: options.initialStatus ?? 'processing',
      error: null,
      statusMessage: null,
      control: {
        paused: false,
        aborted: false,
        cancelRequested: false,
        controller: new AbortController(),
      },
      isRecovery: options.isRecovery ?? false,
      pendingData: options.pendingData ?? null,
      uploadFolderId: options.pendingData?.folder_id ?? options.uploadFolderId,
      uploadRef: options.pendingData
        ? { id: options.pendingData.id, provider: options.pendingData.storage_provider ?? 'local' }
        : null,
      retryAction: null,
      timestamp: new Date(),
      speed: null,
      eta: null,
      bytesTransferred: 0,
      totalBytes: 0,
      history: [],
    });
    if (groupId !== null) {
      transferGroups.value.find((group) => group.id === groupId)?.itemIds.push(id);
    }
    if (!batchDepth) pruneHistory();
    transfersClosed.value = false;
    return id;
  }

  function updateTransfer(id: number, changes: Partial<TransferItem>): void {
    const item = transferById.value.get(id);
    if (item) Object.assign(item, changes);
  }

  function pruneHistory() {
    const excess = transfers.value.length - 500;
    if (excess <= 0) return;
    const ids = new Set<number>();
    for (const transfer of transfers.value) {
      if (canClearTransfer(transfer)) ids.add(transfer.id);
      if (ids.size === excess) break;
    }
    if (ids.size) removeTransfers(ids);
  }
  function batchTransfers<T>(create: () => T): T {
    batchDepth++;
    try {
      return create();
    } finally {
      batchDepth--;
      if (!batchDepth) pruneHistory();
    }
  }
  function updateTransferProgress(id: number, loaded: number, total: number) {
    const item = transferById.value.get(id);
    if (item) updateProgress(item, loaded, total, transferLastUiUpdateAt);
  }
  function resetTransfers() {
    transfers.value = [];
    transferGroups.value = [];
    transfersClosed.value = true;
    transferLastUiUpdateAt.clear();
  }
  return {
    transfers,
    transferGroups,
    transfersClosed,
    transferById,
    startTransfer,
    startTransferGroup,
    removeTransfers,
    updateTransfer,
    updateTransferProgress,
    batchTransfers,
    resetTransfers,
  };
}

export function transferCanCancel(transfer: TransferItem): boolean {
  return (
    transfer.status !== 'cancelling' &&
    (!isTerminalStatus(transfer.status) ||
      (transfer.status === 'error' && transfer.uploadRef !== null))
  );
}

export function transferCanRetry(transfer: TransferItem): boolean {
  return (
    (transfer.status === 'error' || transfer.status === 'cancelled') &&
    !transfer.isRecovery &&
    Boolean(transfer.retryAction)
  );
}
