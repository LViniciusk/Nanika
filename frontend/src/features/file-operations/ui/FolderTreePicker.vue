<script setup lang="ts">
import { computed, ref } from 'vue';
import { useDialogFocus } from '@/shared/ui/useDialogFocus';
import FileTypeIcon from '@/shared/ui/FileTypeIcon.vue';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';

interface Props {
  opener?: HTMLElement | null;
  folders: readonly DriveEntry[];
  rootLabel?: string;
  currentLocation?: number | null;
  excludedIds?: ReadonlySet<number>;
  busy?: boolean;
  error?: string | null;
}

const props = withDefaults(defineProps<Props>(), {
  rootLabel: 'Meu Drive',
  excludedIds: () => new Set<number>(),
  busy: false,
  error: null,
});

const emit = defineEmits<{
  'selection-change': [];
  confirmed: [folderId: number | null];
  cancelled: [];
}>();

interface FolderTreeNode {
  id: number | null;
  label: string;
  folderIcon?: string | null;
  depth: number;
  disabled: boolean;
  hasChildren: boolean;
}

const selected = ref<number | null | undefined>(undefined);
const collapsed = ref<ReadonlySet<number>>(new Set<number>());

const childrenByParent = computed(() => {
  const map = new Map<number | null, DriveEntry[]>();
  for (const folder of props.folders) {
    if (folder.kind !== 'folder' || folder.id === -9999 || folder.isHidden) continue;
    const parent = folder.parentId ?? null;
    const list = map.get(parent) ?? [];
    list.push(folder);
    map.set(parent, list);
  }
  for (const list of map.values()) {
    list.sort((a, b) =>
      (a.decryptedName || a.encryptedName).localeCompare(
        b.decryptedName || b.encryptedName,
        'pt-BR',
      ),
    );
  }
  return map;
});

const blockedIds = computed(() => {
  const blocked = new Set<number>(props.excludedIds);
  const visited = new Set<number>();
  const walk = (parent: number | null): void => {
    for (const child of childrenByParent.value.get(parent) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      if (blocked.has(parent as number)) blocked.add(child.id);
      walk(child.id);
    }
  };
  walk(null);
  return blocked;
});

const visibleNodes = computed<FolderTreeNode[]>(() => {
  const nodes: FolderTreeNode[] = [
    {
      id: null,
      label: props.rootLabel,
      depth: 0,
      disabled: props.currentLocation === null,
      hasChildren: (childrenByParent.value.get(null) ?? []).length > 0,
    },
  ];
  const visited = new Set<number>();
  const walk = (parent: number | null, depth: number): void => {
    const children = childrenByParent.value.get(parent) ?? [];
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      const childChildren = childrenByParent.value.get(child.id) ?? [];
      nodes.push({
        id: child.id,
        label: child.decryptedName || child.encryptedName || 'Pasta',
        folderIcon: child.folderIcon ?? null,
        depth,
        disabled: blockedIds.value.has(child.id) || child.id === props.currentLocation,
        hasChildren: childChildren.length > 0,
      });
      if (!collapsed.value.has(child.id)) walk(child.id, depth + 1);
    }
  };
  walk(null, 1);
  return nodes;
});

function isExpanded(id: number): boolean {
  return !collapsed.value.has(id);
}

function toggle(event: Event, id: number): void {
  event.stopPropagation();
  const next = new Set(collapsed.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  collapsed.value = next;
}

function select(node: FolderTreeNode): void {
  if (node.disabled) return;
  if (selected.value === node.id) return;
  selected.value = node.id;
  emit('selection-change');
}

function confirmSelection(): void {
  if (props.busy || selected.value === undefined) return;
  emit('confirmed', selected.value);
}

function cancel(): void {
  if (!props.busy) emit('cancelled');
}

let mouseDownInsideDialog = false;

function onBackdropMouseDown(event: MouseEvent): void {
  mouseDownInsideDialog = event.target !== event.currentTarget;
}

function onBackdropClick(): void {
  if (!mouseDownInsideDialog) cancel();
  mouseDownInsideDialog = false;
}

const dialog = ref<HTMLElement | null>(null);
useDialogFocus(dialog, {
  getOpener: () => props.opener,
  onEscape: cancel,
  inertBackground: true,
});
</script>

<template>
  <div class="picker-backdrop" @mousedown="onBackdropMouseDown" @click.self="onBackdropClick">
    <section
      ref="dialog"
      tabindex="-1"
      class="picker"
      role="dialog"
      aria-modal="true"
      aria-labelledby="folder-picker-title"
      @click.stop
    >
      <header class="picker-header">
        <div>
          <h2 id="folder-picker-title">Mover para...</h2>
          <p>Escolha a pasta de destino.</p>
        </div>
        <button
          class="picker-close"
          type="button"
          aria-label="Fechar"
          :disabled="busy"
          @click="cancel"
        >
          <span class="material-symbols-outlined">close</span>
        </button>
      </header>

      <div class="picker-tree" role="tree" aria-label="Pastas">
        <button
          v-for="node in visibleNodes"
          :key="node.id ?? 'root'"
          class="tree-row"
          type="button"
          role="treeitem"
          :class="{ selected: selected === node.id, disabled: node.disabled }"
          :disabled="busy || node.disabled"
          :style="{ paddingLeft: `${12 + node.depth * 20}px` }"
          @click="select(node)"
        >
          <span
            v-if="node.id !== null && node.hasChildren"
            class="tree-chevron material-symbols-outlined"
            @click="toggle($event, node.id)"
          >
            {{ isExpanded(node.id) ? 'expand_more' : 'chevron_right' }}
          </span>
          <span v-else class="tree-chevron-spacer"></span>
          <span v-if="node.id === null" class="material-symbols-outlined tree-folder">home</span>
          <FileTypeIcon
            v-else
            class="tree-folder"
            file-type="folder"
            :folder-icon="node.folderIcon"
            size="sm"
          />
          <span class="tree-label">{{ node.label }}</span>
          <span v-if="node.disabled" class="tree-blocked">Indisponível</span>
        </button>
      </div>

      <p v-if="error" class="picker-error" role="alert">{{ error }}</p>
      <footer class="picker-footer">
        <button class="picker-btn" type="button" :disabled="busy" @click="cancel">Cancelar</button>
        <button
          class="picker-btn primary"
          type="button"
          :disabled="busy || selected === undefined"
          @click="confirmSelection"
        >
          {{ busy ? 'Movendo...' : 'Mover para cá' }}
        </button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.picker-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2500;
  display: grid;
  place-items: center;
  padding: 16px;
  background: rgba(0, 0, 0, 0.55);
  box-sizing: border-box;
}

.picker {
  width: min(460px, 100%);
  max-height: min(620px, 82vh);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--default-window-bg, #fff);
  color: var(--default-text, #202124);
  border: 1px solid var(--default-border-strong, #dadce0);
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.35);
  font-family: 'Segoe UI', sans-serif;
}

.picker-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 16px 18px;
  border-bottom: 1px solid var(--default-border, #e2e8f0);
}

.picker-header h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.picker-header p {
  margin: 4px 0 0;
  color: var(--default-muted, #5f6368);
  font-size: 12px;
}

.picker-close {
  display: inline-flex;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 2px;
}

.picker-close .material-symbols-outlined {
  font-size: 20px;
}

.picker-tree {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 8px;
}

.tree-row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 34px;
  padding: 4px 10px;
  border: 1px solid transparent;
  border-radius: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}

.tree-row:hover:not(:disabled) {
  background: var(--default-hover, #e8eaed);
}

.tree-row.selected {
  background: var(--default-item-selected-bg, #333333);
  border-color: var(--default-item-selected-border, #6b6b6b);
}

.tree-row.disabled {
  opacity: 0.55;
  cursor: default;
}

.tree-chevron {
  font-size: 18px;
  color: var(--default-muted, #5f6368);
  cursor: pointer;
}

.tree-chevron-spacer {
  width: 18px;
  flex: 0 0 18px;
}

.tree-folder {
  font-size: 18px;
  color: var(--default-folder, #f4b41a);
}

.tree-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tree-blocked {
  color: var(--default-muted, #5f6368);
  font-size: 11px;
  white-space: nowrap;
}

.picker-error {
  margin: 0;
  padding: 8px 16px;
  color: var(--default-danger, #c42b1c);
  font-size: 13px;
}

.picker-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--default-border, #e2e8f0);
}

.picker-btn {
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

.picker-btn:hover {
  background: var(--default-hover, #f1f3f4);
}

.picker-btn.primary {
  background: var(--default-accent, #1a73e8);
  border-color: var(--default-accent, #1a73e8);
  color: #fff;
}

.picker-btn.primary:disabled {
  opacity: 0.5;
  cursor: default;
}

@media (max-width: 600px) {
  .picker-backdrop {
    padding: 12px;
    height: 100dvh;
  }

  .picker {
    max-height: calc(100dvh - 24px);
  }

  .picker-tree {
    overflow-x: auto;
  }

  .tree-row {
    min-height: 40px;
  }

  .tree-chevron {
    width: 28px;
    height: 28px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .tree-chevron-spacer {
    width: 28px;
    flex: 0 0 28px;
  }

  .picker-footer {
    flex-wrap: wrap;
  }
}
</style>
