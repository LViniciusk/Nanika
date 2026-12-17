import {
  transferCanCancel,
  canClearTransfer,
  type TransferItem,
} from '@/features/file-transfer/model/transfer-queue';

export type TransferActions = Record<
  | 'pauseTransfer'
  | 'resumeTransfer'
  | 'retryTransfer'
  | 'openRecoveryPicker'
  | 'cancelTransfer'
  | 'clearTransfer',
  (item: TransferItem) => void
>;

export function summarizeTransfers(items: TransferItem[]) {
  let completed = 0,
    cancelled = 0,
    bytes = 0,
    total = 0,
    progressSum = 0;
  let processing = false,
    paused = false,
    cancelling = false,
    error = false,
    canResume = false,
    canCancel = false;
  let canClear = items.length > 0;
  for (const item of items) {
    bytes += item.bytesTransferred;
    total += item.totalBytes;
    progressSum += item.progress;
    if (item.status === 'success') completed++;
    if (item.status === 'cancelled') cancelled++;
    processing ||= item.status === 'processing';
    paused ||= item.status === 'paused';
    cancelling ||= item.status === 'cancelling';
    error ||= item.status === 'error';
    canResume ||= item.status === 'paused' && !item.isRecovery;
    canCancel ||= transferCanCancel(item);
    canClear &&= canClearTransfer(item);
  }
  const done = items.length > 0 && completed === items.length;
  const canceled = items.length > 0 && cancelled === items.length;
  const label = processing
    ? 'Transferindo'
    : paused
      ? 'Pausado'
      : cancelling
        ? 'Cancelando'
        : done
          ? 'Concluído'
          : error
            ? 'Falhou'
            : canceled
              ? 'Cancelado'
              : 'Pendente';
  const progress = Math.round(
    total > 0 ? (bytes * 100) / total : progressSum / Math.max(1, items.length),
  );
  return {
    completed,
    total,
    bytes,
    label,
    progress,
    canClear,
    canResume,
    canCancel,
    canPause: processing,
    fill: { done, error, paused: paused && !processing, canceled },
  };
}
export function isMoveTerminal(status: string): boolean {
  return ['completed', 'cancelled', 'failed'].includes(status);
}
