import type { Ref } from 'vue';
import {
  cancelPendingUpload,
  type TransferControl,
} from '@/features/file-transfer/model/file-transfer';
import {
  type createTransferQueue,
  type TransferGroup,
  type TransferItem,
  canClearTransfer,
  transferCanCancel,
} from '@/features/file-transfer/model/transfer-queue';

interface Dependencies {
  queue: ReturnType<typeof createTransferQueue>;
  uploadAttempts: ReadonlyMap<number, Promise<void>>;
  isUnlocked: Readonly<Ref<boolean>>;
  transferNotice: Ref<string | null>;
}
export function createTransferActions({
  queue,
  uploadAttempts,
  isUnlocked,
  transferNotice,
}: Dependencies) {
  const { transferById, updateTransfer, removeTransfers } = queue;
  function groupItems(group: TransferGroup): TransferItem[] {
    const byId = transferById.value;
    return group.itemIds
      .map((id) => byId.get(id))
      .filter((transfer): transfer is TransferItem => Boolean(transfer));
  }

  function controlFor(item: TransferItem): TransferControl {
    return {
      signal: item.control.controller.signal,
      shouldPause: () => item.control.paused,
      discardUploadOnAbort: false,
    };
  }

  function pauseTransfer(item: TransferItem): void {
    if (item.status !== 'processing' && item.status !== 'pending') return;
    item.control.paused = true;
    updateTransfer(item.id, { status: 'paused', statusMessage: 'Pausado' });
  }

  function resumeTransfer(item: TransferItem): void {
    if (item.status !== 'paused' || item.isRecovery) return;
    item.control.paused = false;
    const queued = item.type === 'upload' && !uploadAttempts.has(item.id);
    updateTransfer(item.id, { status: queued ? 'pending' : 'processing', statusMessage: null });
  }

  async function finishCancelledUpload(item: TransferItem): Promise<void> {
    try {
      if (item.uploadRef) await cancelPendingUpload(item.uploadRef);
      updateTransfer(item.id, {
        status: 'cancelled',
        statusMessage: 'Cancelado',
        pendingData: null,
        uploadRef: null,
        error: null,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Não foi possível cancelar o upload.';
      updateTransfer(item.id, {
        status: item.pendingData ? 'paused' : 'error',
        isRecovery: item.pendingData !== null,
        statusMessage: item.pendingData ? 'Aguardando arquivo original...' : null,
        error: message,
      });
      if (isUnlocked.value) transferNotice.value = `Falha ao cancelar ${item.name}. ${message}`;
    }
  }

  function cancelTransfer(item: TransferItem): void {
    if (!transferCanCancel(item)) return;
    if (item.type === 'upload') transferNotice.value = null;
    const idleUpload = item.type === 'upload' && !uploadAttempts.has(item.id);
    item.control.cancelRequested = true;
    item.control.aborted = true;
    item.control.controller.abort();
    updateTransfer(item.id, { status: 'cancelling', statusMessage: 'Cancelando...' });
    if (idleUpload) void finishCancelledUpload(item);
  }

  function clearTransfer(item: TransferItem): void {
    if (canClearTransfer(item)) removeTransfers(new Set([item.id]));
  }

  function pauseGroup(group: TransferGroup): void {
    groupItems(group).forEach(pauseTransfer);
  }

  function resumeGroup(group: TransferGroup): void {
    groupItems(group)
      .filter((item) => !item.isRecovery)
      .forEach(resumeTransfer);
  }

  function cancelGroup(group: TransferGroup): void {
    groupItems(group).forEach(cancelTransfer);
  }

  function clearGroup(group: TransferGroup): void {
    removeTransfers(
      new Set(
        groupItems(group)
          .filter(canClearTransfer)
          .map((item) => item.id),
      ),
    );
  }

  function groupCanClear(group: TransferGroup): boolean {
    const items = groupItems(group);
    return items.length > 0 && items.every(canClearTransfer);
  }

  return {
    groupItems,
    controlFor,
    pauseTransfer,
    resumeTransfer,
    finishCancelledUpload,
    cancelTransfer,
    clearTransfer,
    pauseGroup,
    resumeGroup,
    cancelGroup,
    clearGroup,
    groupCanClear,
  };
}
