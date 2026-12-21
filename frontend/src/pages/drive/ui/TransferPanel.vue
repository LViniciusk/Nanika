<script setup lang="ts">
import { computed } from 'vue';
import { formatBytes } from '@/shared/utils/format-bytes';
import type { TransferItem, TransferGroup } from '@/features/file-transfer/model/transfer-queue';
import type { StorageMoveEngine } from '@/features/storage-move/model/storage-move';
import { isMoveTerminal } from '../model/move-status';
import { summarizeTransfers, type TransferActions } from './transfer-panel';
import TransferRow from './TransferRow.vue';

const props = defineProps<{
  activeTransferCount: number;
  hasCompletedTransfers: boolean;
  closingTransfers: boolean;
  hasRunningTransfers: boolean;
  transferCloseFailed: boolean;
  isUnlocked: boolean;
  moveEngine: StorageMoveEngine;
  transferGroups: TransferGroup[];
  ungroupedTransfers: TransferItem[];
  groupItems: (group: TransferGroup) => TransferItem[];
  actions: TransferActions;
}>();
const emit = defineEmits<{
  close: [];
  clearCompleted: [];
  pauseGroup: [group: TransferGroup];
  resumeGroup: [group: TransferGroup];
  clearGroup: [group: TransferGroup];
  cancelGroup: [group: TransferGroup];
  toggleGroup: [group: TransferGroup];
}>();
const transfersMinimized = defineModel<boolean>('minimized', { required: true });
const rows = computed(() =>
  props.transferGroups.map((group) => {
    const items = props.groupItems(group);
    return { group, items, stats: summarizeTransfers(items) };
  }),
);
function moveFillClass(move: { status: string }): Record<string, boolean> {
  return {
    done: move.status === 'completed',
    error: move.status === 'failed',
    paused: move.status === 'paused',
    canceled: move.status === 'cancelled',
  };
}

function moveStatusLabel(status: string): string {
  return (
    {
      prepared: 'Preparando',
      transferring: 'Transferindo',
      paused: 'Pausado',
      target_uploaded: 'Validando destino',
      committing: 'Finalizando',
      cleanup_pending: 'Limpeza pendente',
      completed: 'Concluído',
      cancelled: 'Cancelado',
      failed: 'Falhou',
    }[status] ?? status
  );
}

function moveProgress(move: { totalBytes: number; transferredBytes: number }): number {
  return move.totalBytes > 0
    ? Math.min(100, Math.round((move.transferredBytes / move.totalBytes) * 100))
    : 0;
}
</script>
<template>
  <div class="upload-panel" role="status">
    <div class="upload-panel-title">
      <span>
        {{
          activeTransferCount > 0
            ? `Transferindo ${activeTransferCount} arquivo${activeTransferCount > 1 ? 's' : ''}`
            : 'Transferências'
        }}
      </span>
      <div class="upload-panel-header-actions">
        <button
          v-if="hasCompletedTransfers"
          class="upload-panel-clear"
          type="button"
          aria-label="Limpar concluídos"
          title="Limpar concluídos"
          :disabled="closingTransfers"
          @click="emit('clearCompleted')"
        >
          <span class="material-symbols-outlined">clear_all</span>
        </button>
        <button
          class="upload-panel-minimize"
          type="button"
          :aria-label="transfersMinimized ? 'Expandir transferências' : 'Minimizar transferências'"
          :title="transfersMinimized ? 'Expandir transferências' : 'Minimizar transferências'"
          @click="transfersMinimized = !transfersMinimized"
        >
          <span class="material-symbols-outlined">{{
            transfersMinimized ? 'expand_less' : 'expand_more'
          }}</span>
        </button>
        <button
          class="upload-panel-close"
          type="button"
          aria-label="Fechar transferências"
          :title="
            closingTransfers
              ? 'Cancelando e limpando transferências'
              : hasRunningTransfers
                ? 'Não é possível fechar enquanto há transferências em andamento'
                : 'Fechar e cancelar pendências'
          "
          :disabled="hasRunningTransfers || closingTransfers"
          @click="emit('close')"
        >
          <span class="material-symbols-outlined">close</span>
        </button>
      </div>
    </div>

    <div v-if="transferCloseFailed" class="upload-close-error" role="alert">
      Não foi possível cancelar ou limpar todas as transferências. Tente fechar novamente.
    </div>
    <div
      v-show="!transfersMinimized"
      class="upload-panel-body"
      :inert="closingTransfers || undefined"
    >
      <div v-for="move in moveEngine.jobs.value" :key="`move-${move.id}`" class="upload-row">
        <div class="upload-copy">
          <span :title="isUnlocked ? move.fileName : undefined">{{
            isUnlocked ? move.fileName : `Arquivo ${move.fileId}`
          }}</span>
          <span class="upload-side">
            <span :class="{ 'upload-error': move.status === 'failed' }">
              {{ moveStatusLabel(move.status)
              }}<template v-if="!isMoveTerminal(move.status)">
                · {{ moveProgress(move) }}%</template
              >
            </span>
            <span class="upload-actions">
              <button
                v-if="move.status === 'paused'"
                class="upload-action"
                type="button"
                title="Retomar"
                aria-label="Retomar"
                @click="moveEngine.resume(move.id)"
              >
                <span class="material-symbols-outlined">play_arrow</span>
              </button>
              <button
                v-else-if="move.status === 'transferring' || move.status === 'prepared'"
                class="upload-action"
                type="button"
                title="Pausar"
                aria-label="Pausar"
                @click="moveEngine.pause(move.id)"
              >
                <span class="material-symbols-outlined">pause</span>
              </button>
              <button
                v-if="!isMoveTerminal(move.status) && move.status !== 'cleanup_pending'"
                class="upload-action"
                type="button"
                title="Cancelar"
                aria-label="Cancelar"
                @click="moveEngine.cancel(move.id)"
              >
                <span class="material-symbols-outlined">close</span>
              </button>
              <button
                v-else-if="isMoveTerminal(move.status)"
                class="upload-action"
                type="button"
                title="Limpar"
                aria-label="Limpar"
                @click="moveEngine.clear(move.id)"
              >
                <span class="material-symbols-outlined">delete</span>
              </button>
            </span>
          </span>
        </div>
        <div class="upload-subline">
          <span>{{ move.sourceLabel }} → {{ move.targetLabel }}</span>
          <span>{{ formatBytes(move.transferredBytes) }} / {{ formatBytes(move.totalBytes) }}</span>
        </div>
        <div v-if="move.errorDetail" class="upload-subline upload-error">
          {{ move.errorDetail }}
        </div>
        <div class="upload-track">
          <div
            class="upload-fill"
            :class="moveFillClass(move)"
            :style="{ width: `${moveProgress(move)}%` }"
          ></div>
        </div>
      </div>

      <div v-for="{ group, items, stats } in rows" :key="`group-${group.id}`" class="upload-group">
        <div class="upload-group-top">
          <button class="upload-group-header" type="button" @click="emit('toggleGroup', group)">
            <span class="material-symbols-outlined upload-group-chevron">{{
              group.expanded ? 'expand_more' : 'chevron_right'
            }}</span>
            <span class="upload-group-name" :title="group.label">{{ group.label }}</span>
            <span class="upload-group-count">{{ stats.completed }}/{{ group.itemIds.length }}</span>
            <span class="upload-group-status">{{ stats.label }} · {{ stats.progress }}%</span>
          </button>
          <span class="upload-actions upload-group-actions">
            <button
              v-if="stats.canPause"
              class="upload-action"
              type="button"
              title="Pausar grupo"
              aria-label="Pausar grupo"
              @click="emit('pauseGroup', group)"
            >
              <span class="material-symbols-outlined">pause</span>
            </button>
            <button
              v-if="stats.canResume"
              class="upload-action"
              type="button"
              title="Retomar grupo"
              aria-label="Retomar grupo"
              @click="emit('resumeGroup', group)"
            >
              <span class="material-symbols-outlined">play_arrow</span>
            </button>
            <button
              v-if="stats.canCancel"
              class="upload-action"
              type="button"
              title="Cancelar grupo"
              aria-label="Cancelar grupo"
              @click="emit('cancelGroup', group)"
            >
              <span class="material-symbols-outlined">close</span>
            </button>
            <button
              v-if="stats.canClear"
              class="upload-action"
              type="button"
              title="Limpar grupo"
              aria-label="Limpar grupo"
              @click="emit('clearGroup', group)"
            >
              <span class="material-symbols-outlined">delete</span>
            </button>
          </span>
        </div>
        <div v-if="stats.total > 0" class="upload-subline upload-group-subline">
          <span>{{ formatBytes(stats.bytes) }} / {{ formatBytes(stats.total) }}</span>
        </div>
        <div class="upload-track upload-group-track">
          <div
            class="upload-fill"
            :class="stats.fill"
            :style="{ width: `${stats.progress}%` }"
          ></div>
        </div>
        <div v-if="group.expanded" class="upload-group-items">
          <TransferRow
            v-for="transfer in items"
            :key="transfer.id"
            class="upload-row-nested"
            :transfer="transfer"
            :actions="actions"
          />
        </div>
      </div>

      <TransferRow
        v-for="transfer in ungroupedTransfers"
        :key="transfer.id"
        :transfer="transfer"
        :actions="actions"
      />
    </div>
  </div>
</template>
<style scoped>
.upload-panel {
  position: fixed;
  right: 24px;
  bottom: 24px;
  width: min(410px, calc(100vw - 48px));
  border: 1px solid var(--default-workspace-border, #dadce0);
  border-radius: 0;
  background: var(--default-workspace-surface, #fff);
  color: var(--default-workspace-text, #202124);
  box-shadow: var(--default-context-shadow, 0 4px 12px rgba(0, 0, 0, 0.25));
  z-index: 35;
  overflow: hidden;
  font-family: inherit;
}

.upload-panel-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px;
  font-size: 12px;
  font-weight: 600;
  background: var(--default-workspace-surface-alt, #f1f3f4);
}

.upload-panel-header-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.upload-panel-clear,
.upload-panel-close,
.upload-panel-minimize {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--default-workspace-muted, #5f6368);
  cursor: pointer;
}

.upload-panel-clear:hover:not(:disabled),
.upload-panel-close:hover:not(:disabled),
.upload-panel-minimize:hover {
  background: var(--default-context-hover, #f1f3f4);
  color: var(--default-workspace-text, #202124);
}

.upload-panel-clear:disabled,
.upload-panel-close:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.upload-panel-clear .material-symbols-outlined,
.upload-panel-close .material-symbols-outlined,
.upload-panel-minimize .material-symbols-outlined {
  font-size: 16px;
}

.upload-panel-body {
  max-height: min(60vh, 420px);
  overflow-y: auto;
}

.upload-close-error {
  padding: 8px 10px;
  border-top: 1px solid var(--default-workspace-border, #e8eaed);
}

.upload-row {
  padding: 8px 10px;
  border-top: 1px solid var(--default-workspace-border, #e8eaed);
}

:deep(.upload-copy) {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  font-size: 11px;
}

:deep(.upload-copy > span:first-child) {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

:deep(.upload-subline) {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  margin-top: 3px;
  font-size: 10px;
  color: var(--default-workspace-muted, #5f6368);
}

:deep(.upload-subline > span) {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

:deep(.upload-side) {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--default-workspace-muted, #5f6368);
  white-space: nowrap;
}

:deep(.upload-actions) {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

:deep(.upload-action) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--default-workspace-muted, #5f6368);
  cursor: pointer;
}

:deep(.upload-action:hover) {
  background: var(--default-context-hover, #f1f3f4);
  color: var(--default-workspace-text, #202124);
}

:deep(.upload-action .material-symbols-outlined) {
  font-size: 16px;
}

:deep(.upload-error) {
  color: #f28b82 !important;
}

:deep(.upload-track) {
  height: 4px;
  margin-top: 6px;
  border-radius: 0;
  background: var(--default-workspace-border, #dadce0);
  overflow: hidden;
}

:deep(.upload-fill) {
  height: 100%;
  background: var(--default-accent, #1a73e8);
  transition: width 0.2s ease;
}

:deep(.upload-fill.done) {
  background: #1e8e3e;
}

:deep(.upload-fill.error) {
  background: #d93025;
}

:deep(.upload-fill.paused) {
  background: #f9ab00;
}

:deep(.upload-fill.canceled) {
  background: #9aa0a6;
}

.upload-group {
  border-top: 1px solid var(--default-workspace-border, #e8eaed);
}

.upload-group-top {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-right: 6px;
}

.upload-group-top:hover {
  background: var(--default-context-hover, #f1f3f4);
}

.upload-group-header {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 4px 8px 10px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.upload-group-actions {
  flex-shrink: 0;
}

.upload-group-subline {
  padding: 0 10px 2px 32px;
  margin-top: 0;
}

.upload-group-chevron {
  font-size: 16px;
  color: var(--default-workspace-muted, #5f6368);
}

.upload-group-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 600;
}

.upload-group-count,
.upload-group-status {
  color: var(--default-workspace-muted, #5f6368);
  font-size: 11px;
  white-space: nowrap;
}

.upload-group-track {
  margin: 4px 10px 8px;
}

.upload-row-nested {
  padding-left: 20px;
}

.upload-group-items .upload-row {
  border-top: 1px solid var(--default-workspace-border, #e8eaed);
}

@media (max-width: 768px) {
  .upload-panel {
    left: 12px;
    right: 12px;
    bottom: calc(12px + env(safe-area-inset-bottom, 0px));
    width: auto;
  }

  .upload-panel-body {
    max-height: min(50dvh, 340px);
  }

  .upload-panel-clear,
  .upload-panel-close,
  .upload-panel-minimize,
  :deep(.upload-action) {
    width: 30px;
    height: 30px;
  }

  .upload-group-header {
    gap: 6px;
  }

  .upload-group-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
}
</style>
