import { computed, ref, watch, type Ref } from 'vue';
import type { DriveState } from '@/entities/drive-entry/model/drive-state';
import {
  resumeUploadFile,
  type PendingUploadInfo,
} from '@/features/file-transfer/model/file-transfer';
import {
  createTransferQueue,
  canClearTransfer,
  transferCanRetry,
  isTerminalStatus,
  type TransferStatus,
  type TransferItem,
} from '@/features/file-transfer/model/transfer-queue';
import type { StorageMoveEngine } from '@/features/storage-move/model/storage-move';
import { createTransferActions } from './transfer-actions';
import { usePendingUploads } from './pending-uploads';
import { isMoveTerminal, storageMoveMessage } from './move-status';

interface Dependencies {
  drive: Pick<DriveState, 'entries' | 'loadTree'>;
  isUnlocked: Readonly<Ref<boolean>>;
  moveEngine: Pick<StorageMoveEngine, 'clear' | 'cancel' | 'jobs'>;
  transferNotice: Ref<string | null>;
  recoveryInput: Ref<HTMLInputElement | null>;
  refreshStorageMetrics: () => Promise<void>;
}

export function useDriveTransfers({
  drive,
  isUnlocked,
  moveEngine,
  transferNotice,
  refreshStorageMetrics,
  recoveryInput,
}: Dependencies) {
  let session = 0;
  const recoveryTargetId = ref<number | null>(null);
  const queue = createTransferQueue();
  const {
    transfers,
    transferGroups,
    transfersClosed,
    transferById,
    removeTransfers,
    updateTransfer,
    updateTransferProgress,
    resetTransfers,
  } = queue;
  const transfersMinimized = ref(false);
  const closingTransfers = ref(false);
  const transferCloseFailed = ref(false);
  const uploadAttempts = new Map<number, Promise<void>>();

  const RUNNING_MOVE_STATUSES = new Set([
    'prepared',
    'transferring',
    'target_uploaded',
    'committing',
    'cleanup_pending',
  ]);

  const ungroupedTransfers = computed(() =>
    transfers.value.filter((transfer) => transfer.groupId === null),
  );

  const activeTransferCount = computed(() => {
    const activeStatuses: TransferStatus[] = ['pending', 'processing', 'paused', 'cancelling'];
    return (
      transfers.value.filter((transfer) => activeStatuses.includes(transfer.status)).length +
      moveEngine.jobs.value.filter((move) => !isMoveTerminal(move.status)).length
    );
  });

  const hasRunningTransfers = computed(
    () =>
      transfers.value.some(
        (transfer) => transfer.status === 'processing' || transfer.status === 'cancelling',
      ) || moveEngine.jobs.value.some((move) => RUNNING_MOVE_STATUSES.has(move.status)),
  );

  const hasTransferItems = computed(
    () => transfers.value.length > 0 || moveEngine.jobs.value.length > 0,
  );

  watch(
    () => moveEngine.jobs.value.length,
    (len, prev) => {
      if (prev === 0 && len > 0) {
        transfersClosed.value = false;
      }
    },
  );

  async function retryTransfer(item: TransferItem): Promise<void> {
    if (!transferCanRetry(item) || !item.retryAction || !isUnlocked.value) return;
    item.control = {
      paused: false,
      aborted: false,
      cancelRequested: false,
      controller: new AbortController(),
    };
    updateTransfer(item.id, {
      status: 'processing',
      error: null,
      statusMessage: null,
      progress: 0,
      bytesTransferred: 0,
      speed: null,
      eta: null,
      history: [],
    });
    transfersClosed.value = false;
    await item.retryAction();
  }

  const {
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
  } = createTransferActions({ queue, uploadAttempts, isUnlocked, transferNotice });
  const transferActions = {
    pauseTransfer,
    resumeTransfer,
    retryTransfer,
    openRecoveryPicker,
    cancelTransfer,
    clearTransfer,
  };

  const hasCompletedTransfers = computed(
    () =>
      ungroupedTransfers.value.some(canClearTransfer) ||
      transferGroups.value.some(groupCanClear) ||
      moveEngine.jobs.value.some((move) => isMoveTerminal(move.status)),
  );

  function clearCompletedTransfers(): void {
    if (closingTransfers.value) return;
    void clearCompletedMoves().catch((error) => {
      if (isUnlocked.value) transferNotice.value = storageMoveMessage(error);
    });
    const completedGroups = transferGroups.value.filter(groupCanClear);
    removeTransfers(
      new Set([
        ...completedGroups.flatMap((group) => group.itemIds),
        ...ungroupedTransfers.value.filter(canClearTransfer).map((item) => item.id),
      ]),
    );
  }

  const { loadPendingUploads, cancelDiscovery } = usePendingUploads(
    queue,
    drive.entries,
    isUnlocked,
  );
  async function clearCompletedMoves(): Promise<void> {
    for (const move of moveEngine.jobs.value.filter((item) => isMoveTerminal(item.status))) {
      await moveEngine.clear(move.id);
    }
  }

  async function cancelTransferForClose(item: TransferItem): Promise<boolean> {
    if (canClearTransfer(item)) return true;
    const attempt = uploadAttempts.get(item.id);
    item.control.cancelRequested = true;
    item.control.aborted = true;
    updateTransfer(item.id, { status: 'cancelling', statusMessage: 'Cancelando...' });
    item.control.controller.abort();
    if (attempt) {
      await attempt;
    } else {
      await finishCancelledUpload(item);
    }
    return canClearTransfer(item);
  }

  async function closeTransfers(): Promise<void> {
    if (hasRunningTransfers.value || closingTransfers.value) return;
    const owner = session;
    cancelDiscovery();
    closingTransfers.value = true;
    transferCloseFailed.value = false;
    transferNotice.value = null;
    const items = [...transfers.value];
    const moves = [...moveEngine.jobs.value];
    try {
      const [itemResults, moveResults] = await Promise.all([
        Promise.allSettled(items.map(cancelTransferForClose)),
        Promise.allSettled(
          moves.map(async (move) => {
            if (!isMoveTerminal(move.status)) await moveEngine.cancel(move.id);
            if (owner !== session) return false;
            await moveEngine.clear(move.id);
            return !moveEngine.jobs.value.some((job) => job.id === move.id);
          }),
        ),
      ]);
      if (owner !== session) return;
      removeTransfers(
        new Set(
          itemResults.flatMap((result, index) =>
            result.status === 'fulfilled' && result.value ? [items[index]!.id] : [],
          ),
        ),
      );
      transferCloseFailed.value = [...itemResults, ...moveResults].some(
        (result) => result.status === 'rejected' || !result.value,
      );
      transfersClosed.value = !transferCloseFailed.value && !hasTransferItems.value;
      transfersMinimized.value = false;
    } finally {
      if (owner === session) closingTransfers.value = false;
    }
  }

  function openRecoveryPicker(item: TransferItem): void {
    if (!item.pendingData || !recoveryInput.value) return;
    recoveryTargetId.value = item.id;
    recoveryInput.value.value = '';
    recoveryInput.value.click();
  }

  async function runUploadAttempt(item: TransferItem, execute: () => Promise<void>): Promise<void> {
    const attempt = execute();
    uploadAttempts.set(item.id, attempt);
    try {
      await attempt;
    } finally {
      uploadAttempts.delete(item.id);
    }
  }

  async function onRecoveryFileSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    const target = transfers.value.find((transfer) => transfer.id === recoveryTargetId.value);
    recoveryTargetId.value = null;
    const pending = target?.pendingData;
    if (!file || !target || !pending || target.status !== 'paused' || closingTransfers.value)
      return;
    await runUploadAttempt(target, () => recoverUpload(target, pending, file));
  }

  async function recoverUpload(
    target: TransferItem,
    pending: PendingUploadInfo,
    file: File,
  ): Promise<void> {
    target.control = {
      paused: false,
      aborted: false,
      cancelRequested: false,
      controller: new AbortController(),
    };
    updateTransfer(target.id, {
      status: 'processing',
      statusMessage: 'Retomando upload...',
      isRecovery: false,
    });
    try {
      await resumeUploadFile(
        pending,
        file,
        ({ loaded, total }) => updateTransferProgress(target.id, loaded, total),
        controlFor(target),
      );
      updateTransfer(target.id, {
        status: 'success',
        progress: 100,
        statusMessage: null,
        isRecovery: false,
        pendingData: null,
        uploadRef: null,
      });
      if (!isUnlocked.value || !transferById.value.has(target.id)) return;
      await drive.loadTree();
      await refreshStorageMetrics();
    } catch (error) {
      if (!isUnlocked.value || !transferById.value.has(target.id)) return;
      if (target.control.cancelRequested) {
        await finishCancelledUpload(target);
      } else if (target.control.aborted) {
        updateTransfer(target.id, { status: 'cancelled', statusMessage: 'Cancelado' });
      } else {
        updateTransfer(target.id, {
          status: 'paused',
          isRecovery: true,
          statusMessage: 'Aguardando arquivo original...',
          error: error instanceof Error ? error.message : 'Falha ao retomar o upload.',
        });
        if (isUnlocked.value) transferNotice.value = target.error;
      }
    }
  }

  function resetTransferSession() {
    session++;
    closingTransfers.value = false;
    transferCloseFailed.value = false;
    transfersMinimized.value = false;
    cancelDiscovery();
    recoveryTargetId.value = null;
    for (const item of transfers.value) {
      if (!isTerminalStatus(item.status)) {
        item.control.aborted = true;
        item.control.controller.abort();
      }
    }
    resetTransfers();
  }

  return {
    ...queue,
    transfersMinimized,
    closingTransfers,
    transferCloseFailed,
    ungroupedTransfers,
    activeTransferCount,
    hasRunningTransfers,
    hasTransferItems,
    hasCompletedTransfers,
    groupItems,
    controlFor,
    finishCancelledUpload,
    pauseGroup,
    resumeGroup,
    cancelGroup,
    clearGroup,
    transferActions,
    clearCompletedTransfers,
    closeTransfers,
    onRecoveryFileSelected,
    runUploadAttempt,
    loadPendingUploads,
    resetTransferSession,
  };
}
