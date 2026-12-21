<script setup lang="ts">
import { computed, ref } from 'vue';
import { useDialogFocus } from '@/shared/ui/useDialogFocus';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';

const props = defineProps<{
  opener?: HTMLElement | null;
  files: readonly DriveEntry[];
}>();

const emit = defineEmits<{
  confirmed: [entries: Array<{ entry: DriveEntry; name: string }>];
  cancelled: [];
}>();

const names = ref<string[]>(
  props.files.map((file) => file.decryptedName || file.encryptedName || ''),
);
const backdropMouseDown = ref(false);

const validationError = computed(() => {
  const trimmed = names.value.map((name) => name.trim());
  if (trimmed.some((name) => name.length === 0)) {
    return 'Todos os nomes precisam ser preenchidos.';
  }
  if (trimmed.some((name) => /[\\/]/.test(name))) {
    return 'Nomes não podem conter / ou \\.';
  }
  const seen = new Set<string>();
  for (const name of trimmed) {
    const key = name.toLocaleLowerCase();
    if (seen.has(key)) return 'Não é possível usar nomes duplicados no mesmo lote.';
    seen.add(key);
  }
  return null;
});

const canConfirm = computed(() => validationError.value === null);

function displayName(entry: DriveEntry): string {
  return entry.decryptedName || entry.encryptedName;
}

function updateName(index: number, event: Event): void {
  const value = (event.target as HTMLInputElement).value;
  names.value = names.value.map((name, current) => (current === index ? value : name));
}

function confirm(): void {
  if (!canConfirm.value) return;
  emit(
    'confirmed',
    props.files.map((entry, index) => ({ entry, name: names.value[index]!.trim() })),
  );
}

function onBackdropMouseDown(event: MouseEvent): void {
  backdropMouseDown.value = (event.target as HTMLElement).classList.contains('rename-backdrop');
}

function onBackdropClick(event: MouseEvent): void {
  const clickedBackdrop = (event.target as HTMLElement).classList.contains('rename-backdrop');
  if (backdropMouseDown.value && clickedBackdrop) emit('cancelled');
  backdropMouseDown.value = false;
}

const dialog = ref<HTMLElement | null>(null);
useDialogFocus(dialog, {
  getOpener: () => props.opener,
  initialFocus: 'input',
  onEscape: () => emit('cancelled'),
  inertBackground: true,
});
</script>

<template>
  <div class="rename-backdrop" @mousedown="onBackdropMouseDown" @click="onBackdropClick">
    <section
      ref="dialog"
      tabindex="-1"
      class="rename-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="batch-rename-title"
      @mousedown.stop
      @click.stop
    >
      <header class="rename-header">
        <div>
          <h2 id="batch-rename-title">Renomear em lote</h2>
          <p>{{ files.length }} {{ files.length === 1 ? 'item' : 'itens' }} selecionado(s).</p>
        </div>
        <button class="rename-close" type="button" aria-label="Fechar" @click="emit('cancelled')">
          <span class="material-symbols-outlined">close</span>
        </button>
      </header>

      <div class="rename-list">
        <label v-for="(file, index) in files" :key="file.id" class="rename-row">
          <span class="material-symbols-outlined">{{
            file.kind === 'folder' ? 'folder' : 'description'
          }}</span>
          <span class="rename-original" :title="displayName(file)">{{ displayName(file) }}</span>
          <input
            type="text"
            :value="names[index]"
            :aria-label="`Novo nome para ${displayName(file)}`"
            @input="updateName(index, $event)"
          />
        </label>
      </div>

      <p v-if="validationError" class="rename-error" role="alert">{{ validationError }}</p>

      <footer class="rename-footer">
        <button class="rename-btn" type="button" @click="emit('cancelled')">Cancelar</button>
        <button class="rename-btn primary" type="button" :disabled="!canConfirm" @click="confirm">
          Renomear
        </button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.rename-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2500;
  display: grid;
  place-items: center;
  padding: 16px;
  background: rgba(0, 0, 0, 0.55);
  box-sizing: border-box;
}

.rename-dialog {
  width: min(620px, 100%);
  max-height: min(680px, 84vh);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--default-window-bg, #fff);
  color: var(--default-text, #202124);
  border: 1px solid var(--default-border-strong, #dadce0);
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.35);
  font-family: 'Segoe UI', sans-serif;
}

.rename-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 16px 18px;
  border-bottom: 1px solid var(--default-border, #e2e8f0);
}

.rename-header h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.rename-header p {
  margin: 4px 0 0;
  color: var(--default-muted, #5f6368);
  font-size: 12px;
}

.rename-close {
  display: inline-flex;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 2px;
}

.rename-close .material-symbols-outlined {
  font-size: 20px;
}

.rename-error {
  margin: 0;
  padding: 8px 16px 0;
  color: var(--default-danger, #c42b1c);
  font-size: 12px;
}

.rename-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.rename-row {
  display: grid;
  grid-template-columns: 20px minmax(0, 1fr) minmax(180px, 1.1fr);
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.rename-row > .material-symbols-outlined {
  font-size: 18px;
  color: var(--default-muted, #5f6368);
}

.rename-original {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--default-muted, #5f6368);
}

.rename-row input {
  width: 100%;
  height: 30px;
  padding: 0 8px;
  border: 1px solid var(--default-border-strong, #dadce0);
  background: var(--default-surface, #fff);
  color: inherit;
  font: inherit;
  box-sizing: border-box;
}

.rename-row input:focus {
  outline: 1px solid var(--default-accent, #1a73e8);
  outline-offset: -1px;
}

.rename-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--default-border, #e2e8f0);
}

.rename-btn {
  height: 32px;
  padding: 0 14px;
  border: 1px solid var(--default-border-strong, #dadce0);
  border-radius: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.rename-btn:hover {
  background: var(--default-hover, #f1f3f4);
}

.rename-btn.primary {
  background: var(--default-accent, #1a73e8);
  border-color: var(--default-accent, #1a73e8);
  color: #fff;
}

.rename-btn.primary:disabled {
  opacity: 0.5;
  cursor: default;
}

@media (max-width: 560px) {
  .rename-backdrop {
    padding: 12px;
    height: 100dvh;
  }

  .rename-dialog {
    max-height: calc(100dvh - 24px);
  }

  .rename-row {
    grid-template-columns: 20px minmax(0, 1fr);
    gap: 6px 8px;
    padding: 8px 0;
  }

  .rename-row input {
    grid-column: 1 / -1;
    height: 38px;
    font-size: 14px;
  }

  .rename-footer {
    flex-wrap: wrap;
  }
}
</style>
