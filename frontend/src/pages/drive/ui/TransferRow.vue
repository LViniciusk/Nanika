<script setup lang="ts">
import { formatBytes } from '@/shared/utils/format-bytes';
import {
  canClearTransfer,
  transferCanCancel,
  transferCanRetry,
  type TransferItem,
} from '@/features/file-transfer/model/transfer-queue';
import type { TransferActions } from './transfer-panel';
defineProps<{ transfer: TransferItem; actions: TransferActions }>();
function transferStatusLabel(transfer: TransferItem): string {
  switch (transfer.status) {
    case 'pending':
      return 'Pendente';
    case 'processing':
      return transfer.type === 'upload' ? 'Enviando' : 'Baixando';
    case 'paused':
      return 'Pausado';
    case 'cancelling':
      return 'Cancelando...';
    case 'cancelled':
      return 'Cancelado';
    case 'success':
      return 'Concluído';
    case 'error':
      return transfer.error || 'Falhou';
    default:
      return '';
  }
}

function transferCanPause(transfer: TransferItem): boolean {
  return transfer.status === 'processing';
}

function transferCanResume(transfer: TransferItem): boolean {
  return transfer.status === 'paused' && !transfer.isRecovery;
}

function transferCanRecover(transfer: TransferItem): boolean {
  return transfer.status === 'paused' && transfer.isRecovery;
}

function transferFillClass(transfer: TransferItem): Record<string, boolean> {
  return {
    done: transfer.status === 'success',
    error: transfer.status === 'error',
    paused: transfer.status === 'paused',
    canceled: transfer.status === 'cancelled',
  };
}
</script>
<template>
  <div class="upload-row">
    <div class="upload-copy">
      <span :title="transfer.name">{{ transfer.name }}</span>
      <span class="upload-side">
        <span :class="{ 'upload-error': transfer.status === 'error' }">
          {{ transferStatusLabel(transfer)
          }}<template v-if="transfer.status === 'processing'"> · {{ transfer.progress }}%</template>
        </span>
        <span class="upload-actions">
          <button
            v-if="transferCanPause(transfer)"
            class="upload-action"
            type="button"
            title="Pausar"
            aria-label="Pausar"
            @click="actions.pauseTransfer(transfer)"
          >
            <span class="material-symbols-outlined">pause</span>
          </button>
          <button
            v-else-if="transferCanResume(transfer)"
            class="upload-action"
            type="button"
            title="Retomar"
            aria-label="Retomar"
            @click="actions.resumeTransfer(transfer)"
          >
            <span class="material-symbols-outlined">play_arrow</span>
          </button>
          <button
            v-else-if="transferCanRecover(transfer)"
            class="upload-action"
            type="button"
            title="Selecionar arquivo para retomar"
            aria-label="Selecionar arquivo para retomar"
            @click="actions.openRecoveryPicker(transfer)"
          >
            <span class="material-symbols-outlined">upload_file</span>
          </button>
          <button
            v-if="transferCanRetry(transfer)"
            class="upload-action"
            type="button"
            title="Tentar novamente"
            aria-label="Tentar novamente"
            @click="actions.retryTransfer(transfer)"
          >
            <span class="material-symbols-outlined">replay</span>
          </button>
          <button
            v-if="transferCanCancel(transfer)"
            class="upload-action"
            type="button"
            title="Cancelar"
            aria-label="Cancelar"
            @click="actions.cancelTransfer(transfer)"
          >
            <span class="material-symbols-outlined">close</span>
          </button>
          <button
            v-if="canClearTransfer(transfer)"
            class="upload-action"
            type="button"
            title="Limpar"
            aria-label="Limpar"
            @click="actions.clearTransfer(transfer)"
          >
            <span class="material-symbols-outlined">delete</span>
          </button>
        </span>
      </span>
    </div>
    <div
      v-if="
        transfer.status === 'processing' ||
        transfer.totalBytes > 0 ||
        transfer.statusMessage ||
        transfer.error
      "
      class="upload-subline"
      :class="{ 'upload-error': Boolean(transfer.error) }"
    >
      <span v-if="transfer.error">{{ transfer.error }}</span>
      <template v-else>
        <span v-if="transfer.status === 'processing'">
          <template v-if="transfer.statusMessage">{{ transfer.statusMessage }} · </template
          >{{ transfer.speed || 'Calculando...'
          }}<template v-if="transfer.eta"> · {{ transfer.eta }}</template>
        </span>
        <span v-else-if="transfer.statusMessage">{{ transfer.statusMessage }}</span>
        <span v-if="transfer.totalBytes > 0" title="Bytes processados na transferência">
          {{ formatBytes(transfer.bytesTransferred) }} /
          {{ formatBytes(transfer.totalBytes) }}
        </span>
      </template>
    </div>
    <div class="upload-track">
      <div
        class="upload-fill"
        :class="transferFillClass(transfer)"
        :style="{ width: `${transfer.progress}%` }"
      ></div>
    </div>
  </div>
</template>
