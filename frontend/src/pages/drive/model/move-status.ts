import { ApiError } from '@/shared/api/api-client';

export function isMoveTerminal(status: string): boolean {
  return ['completed', 'cancelled', 'failed'].includes(status);
}

export function storageMoveMessage(error: unknown): string {
  const code =
    error instanceof ApiError
      ? (error.data as { error_code?: string } | null)?.error_code
      : error instanceof Error
        ? error.message
        : null;
  if (code === 'SAME_STORAGE_TARGET') return 'O arquivo já está no disco de destino.';
  if (code === 'STORAGE_MOVE_ALREADY_ACTIVE')
    return 'Este arquivo já está sendo movido. Confira o painel de transferências.';
  if (code === 'STORAGE_MOVE_TARGET_CONFLICT') {
    return 'Já existe um item com esse nome no destino. Os arquivos foram preservados.';
  }
  return error instanceof Error ? error.message : 'Não foi possível iniciar a transferência.';
}
