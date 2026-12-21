import { ApiError } from '@/shared/api/api-client';

export function pubshareOperationMessage(error: unknown, fallback: string): string {
  const code =
    error instanceof ApiError ? (error.data as { code?: string } | null)?.code : undefined;
  if (code === 'NAME_CONFLICT') return 'Já existe um item com esse nome.';
  if (error instanceof ApiError && error.status >= 500) return fallback;
  return error instanceof Error ? error.message : fallback;
}
