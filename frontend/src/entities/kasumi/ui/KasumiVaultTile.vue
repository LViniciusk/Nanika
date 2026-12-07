<script setup lang="ts">
import { computed } from 'vue';
import type { KasumiVaultRecord } from '@/entities/kasumi/api/kasumi-api';
import FileTypeIcon from '@/shared/ui/FileTypeIcon.vue';
import { formatFolderIconPreset } from '@/shared/lib/papirus';

const props = withDefaults(
  defineProps<{
    vault: KasumiVaultRecord;
    unlocked: boolean;
    selected?: boolean;
  }>(),
  { selected: false },
);
const emit = defineEmits<{ select: []; open: [opener: HTMLElement]; remove: []; lock: [] }>();

const vaultFolderIcon = computed(() => {
  const raw = (props.vault.icon_color ?? '').trim();
  if (!raw) return 'folder-sync';
  if (raw === 'folder' || raw.startsWith('folder-') || raw.startsWith('folder:')) {
    return raw;
  }
  return formatFolderIconPreset('folder-sync', raw);
});

function handleClick(event: Event): void {
  if (typeof window !== 'undefined' && window.innerWidth <= 768) {
    emit('open', event.currentTarget as HTMLElement);
    return;
  }
  emit('select');
}

function handleOpen(event: Event): void {
  emit('open', event.currentTarget as HTMLElement);
}

function handleSpaceSelect(): void {
  emit('select');
}
</script>

<template>
  <div
    class="vault-card"
    :class="{ selected }"
    role="button"
    tabindex="0"
    :aria-selected="selected"
    :aria-label="unlocked ? vault.name : `${vault.name} (bloqueado)`"
    :title="vault.name"
    @click.stop="handleClick"
    @dblclick.stop="handleOpen"
    @keydown.enter.prevent="handleOpen"
    @keydown.space.prevent="handleSpaceSelect"
  >
    <div class="vault-preview-viewport" aria-hidden="true">
      <FileTypeIcon
        class="vault-sync-icon"
        file-type="folder"
        :folder-icon="vaultFolderIcon"
        size="xl"
      />
      <span
        v-if="!unlocked"
        class="material-symbols-outlined vault-lock-badge"
        title="Cofre bloqueado"
      >
        lock
      </span>
    </div>
    <div class="vault-card-content">
      <span class="vault-name">{{ vault.name }}</span>
    </div>
  </div>
</template>

<style scoped>
.vault-card {
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
  align-items: stretch;
  width: 160px;
  min-width: 0;
  height: auto;
  padding: 6px 6px 5px;
  box-sizing: border-box;
  border: 1px solid transparent;
  border-radius: 0;
  background: transparent;
  position: relative;
  cursor: pointer;
  user-select: none;
  overflow: hidden;
}

.vault-card:hover {
  border-color: var(--default-workspace-border);
  background: var(--default-workspace-hover);
}

.vault-card.selected {
  border-color: var(--default-item-selected-border);
  background: var(--default-item-selected-bg);
}

.vault-card:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: -2px;
}

.vault-preview-viewport {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 148px;
  height: 83px;
  flex: 0 0 83px;
  margin: 0 0 4px;
  box-sizing: border-box;
  overflow: hidden;
}

.vault-sync-icon {
  flex: 0 0 auto;
}

.vault-lock-badge {
  position: absolute;
  right: 20px;
  bottom: 4px;
  width: 22px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--default-workspace-surface);
  border: 1px solid var(--default-workspace-border);
  border-radius: 0;
  font-size: 14px;
  color: var(--default-workspace-text);
}

.vault-card-content {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  width: 100%;
  min-height: 32px;
  padding: 0 2px;
  box-sizing: border-box;
}

.vault-name {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  max-height: 32px;
  color: var(--default-workspace-text);
  font-size: 12px;
  font-weight: 400;
  line-height: 1.3;
  text-align: center;
  white-space: normal;
  overflow: hidden;
  overflow-wrap: anywhere;
}

@media (max-width: 768px) {
  .vault-card {
    width: 100%;
    max-width: 180px;
  }

  .vault-preview-viewport {
    width: 100%;
    height: auto;
    aspect-ratio: 16 / 9;
    flex: 0 0 auto;
  }
}
</style>
