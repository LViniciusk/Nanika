<script setup lang="ts">
import { computed } from 'vue';
import FileTypeIcon from './FileTypeIcon.vue';
import {
  PAPIRUS_FOLDER_COLORS,
  PAPIRUS_FOLDER_ICONS,
  PAPIRUS_FOLDER_PALETTES,
  formatFolderIconPreset,
  parseFolderIconPreset,
} from '@/shared/lib/papirus';

const props = withDefaults(
  defineProps<{
    modelValue?: string;
    disabled?: boolean;
  }>(),
  {
    modelValue: '',
    disabled: false,
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: string];
}>();

const parsed = computed(() => parseFolderIconPreset(props.modelValue));
const selectedIcon = computed(() => parsed.value.iconKey);
const selectedColor = computed(() => parsed.value.color);

const selectedIconLabel = computed(
  () => PAPIRUS_FOLDER_ICONS.find((item) => item.key === selectedIcon.value)?.label ?? 'Padrão',
);

const selectedColorLabel = computed(() => {
  if (!selectedColor.value) return 'Padrão';
  return selectedColor.value.charAt(0).toUpperCase() + selectedColor.value.slice(1);
});

function selectColor(color: string): void {
  if (props.disabled) return;
  emit('update:modelValue', formatFolderIconPreset(selectedIcon.value, color));
}

function selectIcon(iconKey: string): void {
  if (props.disabled) return;
  emit('update:modelValue', formatFolderIconPreset(iconKey, selectedColor.value));
}

function resetPreset(): void {
  if (props.disabled) return;
  emit('update:modelValue', '');
}

function navigateOptions(event: KeyboardEvent): void {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key))
    return;
  const buttons = [
    ...(event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>(
      'button:not(:disabled)',
    ),
  ];
  const current = buttons.indexOf(event.target as HTMLButtonElement);
  if (current < 0) return;
  const previous = event.key === 'ArrowLeft' || event.key === 'ArrowUp';
  const index =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? buttons.length - 1
        : (current + (previous ? -1 : 1) + buttons.length) % buttons.length;
  event.preventDefault();
  buttons[index]?.click();
  buttons[index]?.focus();
}
</script>

<template>
  <div class="folder-icon-picker">
    <div class="picker-preview-bar">
      <div class="picker-preview-info">
        <FileTypeIcon file-type="folder" :folder-icon="modelValue" size="lg" />
        <div class="picker-preview-meta">
          <span class="picker-preview-label">Ícone selecionado</span>
          <strong class="picker-preview-name"
            >{{ selectedIconLabel }} · {{ selectedColorLabel }}</strong
          >
        </div>
      </div>
      <button
        v-if="modelValue"
        type="button"
        class="picker-reset-btn"
        aria-label="Restaurar ícone e cor padrão"
        :disabled="disabled"
        @click="resetPreset"
      >
        Padrão
      </button>
    </div>

    <div class="picker-section">
      <span class="picker-section-label">Cor</span>
      <div
        class="picker-color-row"
        role="group"
        aria-label="Cor da pasta"
        @keydown="navigateOptions"
      >
        <button
          type="button"
          class="picker-color-swatch default-swatch"
          :class="{ active: selectedColor === '' }"
          :aria-pressed="selectedColor === ''"
          :tabindex="selectedColor === '' ? 0 : -1"
          :disabled="disabled"
          title="Cor padrão das configurações"
          @click="selectColor('')"
        >
          Padrão
        </button>
        <button
          v-for="color in PAPIRUS_FOLDER_COLORS"
          :key="color"
          type="button"
          class="picker-color-swatch"
          :class="{ active: selectedColor === color }"
          :aria-pressed="selectedColor === color"
          :tabindex="selectedColor === color ? 0 : -1"
          :aria-label="color"
          :title="color"
          :disabled="disabled"
          :style="{ '--swatch-color': PAPIRUS_FOLDER_PALETTES[color]?.front ?? '#42a5f5' }"
          @click="selectColor(color)"
        >
          <span class="swatch-square" />
        </button>
      </div>
    </div>

    <div class="picker-section">
      <span class="picker-section-label">Estilo</span>
      <div
        class="picker-icon-grid"
        role="group"
        aria-label="Ícone da pasta"
        @keydown="navigateOptions"
      >
        <button
          v-for="item in PAPIRUS_FOLDER_ICONS"
          :key="item.key"
          type="button"
          class="picker-icon-tile"
          :class="{ active: selectedIcon === item.key }"
          :aria-pressed="selectedIcon === item.key"
          :tabindex="selectedIcon === item.key ? 0 : -1"
          :aria-label="item.label"
          :disabled="disabled"
          @click="selectIcon(item.key)"
        >
          <FileTypeIcon
            file-type="folder"
            :folder-icon="formatFolderIconPreset(item.key, selectedColor)"
            size="md"
          />
          <span class="picker-icon-label">{{ item.label }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.folder-icon-picker {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 12px;
}

.picker-preview-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 10px;
  border: 1px solid var(--default-context-border);
  border-radius: 0;
  background: var(--default-workspace-surface-alt);
}

.picker-preview-info {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.picker-preview-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.picker-preview-label {
  font-size: 11px;
  color: var(--default-workspace-muted);
}

.picker-preview-name {
  font-size: 12px;
  font-weight: 500;
  color: var(--default-workspace-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.picker-reset-btn {
  padding: 4px 10px;
  border: 1px solid var(--default-context-border);
  border-radius: 0;
  background: var(--default-workspace-surface);
  color: var(--default-workspace-text);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  flex-shrink: 0;
}

.picker-reset-btn:hover:not(:disabled) {
  background: var(--default-workspace-hover);
}

.picker-reset-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.picker-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.picker-section-label {
  font-size: 11px;
  font-weight: 500;
  color: var(--default-workspace-muted);
}

.picker-color-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  align-items: center;
}

.picker-color-swatch {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 24px;
  padding: 2px;
  border: 1px solid var(--default-context-border);
  border-radius: 0;
  background: var(--default-workspace-surface);
  color: var(--default-workspace-text);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  box-sizing: border-box;
}

.picker-color-swatch:not(.default-swatch) {
  width: 24px;
}

.picker-color-swatch.default-swatch {
  padding: 0 8px;
}

.picker-color-swatch:hover:not(:disabled) {
  border-color: var(--default-workspace-text);
}

.picker-color-swatch.active {
  border-color: var(--default-item-selected-border);
  background: var(--default-item-selected-bg);
}

.swatch-square {
  display: block;
  width: 100%;
  height: 100%;
  background: var(--swatch-color, #42a5f5);
}

.picker-icon-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(76px, 1fr));
  gap: 6px;
  max-height: 176px;
  overflow-y: auto;
  padding: 6px;
  border: 1px solid var(--default-context-border);
  border-radius: 0;
  background: var(--default-workspace-surface-alt);
}

.picker-icon-tile {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 8px 4px;
  border: 1px solid transparent;
  border-radius: 0;
  background: transparent;
  color: var(--default-workspace-text);
  font: inherit;
  cursor: pointer;
}

.picker-icon-tile:hover:not(:disabled) {
  border-color: var(--default-context-border);
  background: var(--default-workspace-hover);
}

.picker-icon-tile.active {
  border-color: var(--default-item-selected-border);
  background: var(--default-item-selected-bg);
}

.picker-icon-tile:disabled,
.picker-color-swatch:disabled {
  opacity: 0.6;
  cursor: default;
}

.picker-icon-label {
  font-size: 11px;
  line-height: 1.2;
  text-align: center;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
