<script setup lang="ts">
import { computed, ref } from 'vue';
import { useDialogFocus } from '@/shared/ui/useDialogFocus';
import type { DriveEntry, StorageTarget } from '@/entities/drive-entry/model/drive-state';
import { isOnStorageTarget } from '@/features/storage-move/model/storage-move';
import { formatBytes } from '@/shared/utils/format-bytes';

const props = defineProps<{
  opener?: HTMLElement | null;
  file: DriveEntry;
  folderFiles?: readonly DriveEntry[];
  selectionLabel?: string;
  targets: readonly StorageTarget[];
  busy?: boolean;
  loadingTargets?: boolean;
  checkingDestination?: boolean;
  destinationConflict?: boolean;
  error?: string | null;
}>();
const emit = defineEmits<{
  confirmed: [target: StorageTarget];
  cancelled: [];
  'destination-change': [target: StorageTarget];
}>();

const selected = ref<StorageTarget | null>(null);

const sourceLabel = computed(() => {
  const source = props.folderFiles?.[0] ?? props.file;
  return (
    props.targets.find((target) => isOnStorageTarget(source, target))?.label ??
    (source.storageProvider === 'local' ? 'Local' : 'Google Drive')
  );
});
function requiredBytes(target: StorageTarget): number {
  if (!props.folderFiles) return props.file.sizeBytes;
  return props.folderFiles.reduce(
    (total, file) => total + (isOnStorageTarget(file, target) ? 0 : file.sizeBytes),
    0,
  );
}

function isCurrent(target: StorageTarget): boolean {
  return props.folderFiles
    ? props.folderFiles.every((file) => isOnStorageTarget(file, target))
    : isOnStorageTarget(props.file, target);
}

function disabled(target: StorageTarget): boolean {
  return (
    target.status !== 'ready' ||
    isCurrent(target) ||
    (target.availableBytes !== null && target.availableBytes < requiredBytes(target))
  );
}

function reason(target: StorageTarget): string {
  if (props.folderFiles?.length === 0) return 'Pasta vazia';
  if (isCurrent(target)) return 'Armazenamento atual';
  if (target.status !== 'ready') {
    return target.status === 'unlinking' ? 'Desvinculando' : 'Indisponível';
  }
  if (target.availableBytes !== null && target.availableBytes < requiredBytes(target)) {
    return 'Espaço insuficiente';
  }
  return target.availableBytes === null
    ? 'Espaço disponível desconhecido'
    : `${formatBytes(target.availableBytes)} disponíveis`;
}

const canConfirm = computed(() => {
  const target = selected.value;
  return (
    !props.busy &&
    !props.loadingTargets &&
    !props.checkingDestination &&
    !props.destinationConflict &&
    target !== null &&
    !disabled(target)
  );
});

function confirm(): void {
  if (canConfirm.value && selected.value) emit('confirmed', selected.value);
}

let mouseDownInsideDialog = false;

function onBackdropMouseDown(event: MouseEvent): void {
  mouseDownInsideDialog = event.target !== event.currentTarget;
}

function onBackdropClick(): void {
  if (!mouseDownInsideDialog && !props.busy) emit('cancelled');
  mouseDownInsideDialog = false;
}

const dialog = ref<HTMLElement | null>(null);
useDialogFocus(dialog, {
  getOpener: () => props.opener,
  initialFocus: '[role="radio"]:not(:disabled)',
  onEscape: () => {
    if (!props.busy) emit('cancelled');
  },
  inertBackground: true,
});
</script>

<template>
  <div class="backdrop" @mousedown="onBackdropMouseDown" @click.self="onBackdropClick">
    <section
      ref="dialog"
      tabindex="-1"
      class="picker"
      role="dialog"
      aria-modal="true"
      aria-labelledby="move-title"
    >
      <h2 id="move-title">Mover para...</h2>
      <p>
        <strong>{{ selectionLabel || file.decryptedName || file.encryptedName }}</strong> ·
        {{
          folderFiles
            ? folderFiles.length === 1
              ? '1 arquivo'
              : `${folderFiles.length} arquivos`
            : formatBytes(file.sizeBytes)
        }}
      </p>
      <p class="route">{{ sourceLabel }} → {{ selected?.label || 'Escolha um destino' }}</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-if="loadingTargets" aria-live="polite">Atualizando destinos...</p>
      <p v-if="checkingDestination" role="status">Verificando o destino...</p>
      <div class="targets" role="radiogroup" aria-label="Armazenamento de destino">
        <button
          v-for="target in targets"
          :key="target.key"
          type="button"
          role="radio"
          :aria-checked="selected?.key === target.key"
          :class="{ selected: selected?.key === target.key }"
          :disabled="busy || loadingTargets || disabled(target)"
          @click="
            selected = target;
            emit('destination-change', target);
          "
        >
          <span class="material-symbols-outlined">
            {{ target.provider === 'local' ? 'hard_drive' : 'cloud' }}
          </span>
          <span>{{ target.label }}</span>
          <small>{{ reason(target) }}</small>
        </button>
      </div>
      <p class="notice">
        {{
          folderFiles
            ? 'Os arquivos mudam de disco um por vez. A estrutura de pastas do Meu Drive será preservada.'
            : 'O arquivo muda de disco após validar o destino e continua na mesma pasta do Meu Drive. Mover para a Lixeira remove esse arquivo do disco em que ele estiver.'
        }}
      </p>
      <footer>
        <button type="button" :disabled="busy" @click="emit('cancelled')">Cancelar</button>
        <button
          class="primary storage-move-primary"
          type="button"
          :disabled="!canConfirm"
          @click="confirm"
        >
          {{ busy ? 'Movendo...' : 'Mover' }}
        </button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.backdrop {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: grid;
  place-items: center;
  padding: 20px;
  background: #0008;
}

.picker {
  width: min(520px, 100%);
  max-height: 80vh;
  overflow: auto;
  padding: 18px;
  border: 1px solid var(--default-context-border);
  border-radius: 0;
  background: var(--default-context-bg);
  color: var(--default-context-text);
  box-shadow: 0 20px 50px #000a;
  font-family: 'Segoe UI', sans-serif;
}

h2 {
  margin: 0 0 10px;
  font-size: 18px;
}

p {
  color: var(--default-muted);
  font-size: 13px;
}

.route {
  color: var(--default-text);
}

.targets {
  display: grid;
  gap: 6px;
  margin: 14px 0;
}

.targets button {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr);
  gap: 2px 8px;
  align-items: center;
  padding: 9px;
  border: 1px solid var(--default-border);
  border-radius: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.targets button:not(:disabled):hover,
.targets button.selected {
  border-color: var(--default-accent);
  background: var(--default-hover);
}

.targets button:disabled {
  opacity: 0.5;
  cursor: default;
}

.targets small {
  grid-column: 2;
  color: var(--default-muted);
}

.notice {
  padding: 8px;
  border-radius: 0;
  background: var(--default-surface);
}

.error {
  color: var(--default-danger, #c42b1c);
}

footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}

footer button {
  padding: 7px 14px;
  border: 1px solid var(--default-border-strong);
  border-radius: 0;
  background: var(--default-surface);
  color: inherit;
  line-height: normal;
  cursor: pointer;
}

footer .primary {
  background: var(--default-accent);
  color: white;
}

@media (max-width: 600px) {
  .backdrop {
    padding: 12px;
    height: 100dvh;
    box-sizing: border-box;
  }

  .picker {
    max-height: calc(100dvh - 24px);
    padding: 16px;
    box-sizing: border-box;
  }

  p strong,
  .route,
  .targets button > span:not(.material-symbols-outlined),
  .targets small {
    min-width: 0;
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  footer {
    flex-wrap: wrap;
  }
}
</style>
