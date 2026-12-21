<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useDialogFocus } from '@/shared/ui/useDialogFocus';
import { normalizeSearchText } from '@/shared/utils/search-text';

export interface PaletteCommand {
  id: string;
  label: string;
  icon: string;
  hint?: string;
  keywords?: string;
}

const open = defineModel<boolean>('open', { default: false });
const props = defineProps<{ commands: readonly PaletteCommand[] }>();
const emit = defineEmits<{ selected: [id: string] }>();

const query = ref('');
const activeIndex = ref(0);
const dialog = ref<HTMLElement | null>(null);
let backdropMouseDown = false;

useDialogFocus(dialog, {
  initialFocus: 'input',
  onEscape: () => {
    open.value = false;
  },
  inertBackground: true,
});

const filteredCommands = computed(() => {
  const normalized = normalizeSearchText(query.value.trim());
  if (!normalized) return props.commands;
  return props.commands.filter((command) => {
    const haystack = normalizeSearchText(
      `${command.label} ${command.hint ?? ''} ${command.keywords ?? ''}`,
    );
    return haystack.includes(normalized);
  });
});

watch(open, (isOpen) => {
  if (!isOpen) return;
  query.value = '';
  activeIndex.value = 0;
});

watch(filteredCommands, (commands) => {
  if (activeIndex.value >= commands.length) {
    activeIndex.value = Math.max(0, commands.length - 1);
  }
});

function onQueryInput(event: Event): void {
  query.value = (event.target as HTMLInputElement).value;
  activeIndex.value = 0;
}

function onKeydown(event: KeyboardEvent): void {
  const commands = filteredCommands.value;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    if (commands.length) activeIndex.value = (activeIndex.value + 1) % commands.length;
    return;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    if (commands.length) {
      activeIndex.value = (activeIndex.value - 1 + commands.length) % commands.length;
    }
    return;
  }
  if (event.key === 'Enter') {
    if (event.target instanceof HTMLButtonElement) return;
    event.preventDefault();
    const command = commands[activeIndex.value];
    if (command) choose(command);
    return;
  }
}

function choose(command: PaletteCommand): void {
  emit('selected', command.id);
  open.value = false;
}

function onBackdropMouseDown(event: MouseEvent): void {
  backdropMouseDown = (event.target as HTMLElement).classList.contains('palette-backdrop');
}

function onBackdropClick(event: MouseEvent): void {
  if (backdropMouseDown && (event.target as HTMLElement).classList.contains('palette-backdrop')) {
    open.value = false;
  }
  backdropMouseDown = false;
}
</script>

<template>
  <div
    v-if="open"
    class="palette-backdrop"
    @mousedown="onBackdropMouseDown"
    @click="onBackdropClick"
  >
    <section
      ref="dialog"
      tabindex="-1"
      class="palette"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      @keydown="onKeydown"
      @mousedown.stop
      @click.stop
    >
      <div class="palette-search">
        <span class="material-symbols-outlined">search</span>
        <input
          type="text"
          :value="query"
          placeholder="Digite um comando..."
          aria-label="Buscar comando"
          @input="onQueryInput"
        />
        <kbd @click="open = false">Esc</kbd>
      </div>

      <div class="palette-list" role="listbox">
        <button
          v-for="(command, index) in filteredCommands"
          :key="command.id"
          class="palette-item"
          :class="{ active: index === activeIndex }"
          role="option"
          :aria-selected="index === activeIndex"
          @mouseenter="activeIndex = index"
          @focus="activeIndex = index"
          @click="choose(command)"
        >
          <span class="material-symbols-outlined palette-icon">{{ command.icon }}</span>
          <span class="palette-label">{{ command.label }}</span>
          <span v-if="command.hint" class="palette-hint">{{ command.hint }}</span>
        </button>
        <div v-if="filteredCommands.length === 0" class="palette-empty">
          Nenhum comando encontrado.
        </div>
      </div>

      <footer class="palette-footer">
        <span>Setas para navegar</span>
        <span><kbd>Enter</kbd> executar</span>
        <span><kbd>Esc</kbd> fechar</span>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.palette-backdrop {
  position: fixed;
  inset: 0;
  z-index: 3000;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 12vh 16px 16px;
  background: rgba(0, 0, 0, 0.55);
  box-sizing: border-box;
}

.palette {
  width: min(620px, 100%);
  max-height: 68vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--default-window-bg, #202020);
  color: var(--default-text, #e8e8e8);
  border: 1px solid var(--default-border-strong, #555);
  border-radius: 0;
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.55);
  font-family: 'Segoe UI', sans-serif;
}

.palette-search {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--default-border, #3a3a3a);
}

.palette-search .material-symbols-outlined {
  font-size: 20px;
  color: var(--default-muted, #aaa);
}

.palette-search input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 15px;
}

.palette-search input::placeholder {
  color: var(--default-muted, #888);
}

kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 5px;
  border: 1px solid var(--default-border-strong, #555);
  border-radius: 0;
  background: var(--default-surface, #2a2a2a);
  color: var(--default-muted, #aaa);
  font: inherit;
  font-size: 11px;
  box-sizing: border-box;
}

.palette-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
}

.palette-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid transparent;
  border-radius: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.palette-item.active {
  background: var(--default-item-selected-bg, #333333);
  border-color: var(--default-item-selected-border, #6b6b6b);
}

.palette-icon {
  font-size: 19px;
  color: var(--default-muted, #aaa);
}

.palette-item.active .palette-icon {
  color: inherit;
}

.palette-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.palette-hint {
  color: var(--default-muted, #999);
  font-size: 11px;
  white-space: nowrap;
}

.palette-empty {
  padding: 24px 16px;
  text-align: center;
  color: var(--default-muted, #999);
  font-size: 13px;
}

.palette-footer {
  display: flex;
  gap: 18px;
  padding: 8px 14px;
  border-top: 1px solid var(--default-border, #3a3a3a);
  color: var(--default-muted, #999);
  font-size: 11px;
}

.palette-footer span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

@media (max-width: 768px) {
  .palette-search kbd {
    cursor: pointer;
  }
}

@media (max-width: 600px) {
  .palette-backdrop {
    padding: 16px;
    height: 100dvh;
  }

  .palette {
    max-height: calc(100dvh - 32px);
  }

  .palette-footer {
    flex-wrap: wrap;
    gap: 6px 12px;
  }
}
</style>
