<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import DriveFileList from '@/widgets/drive-explorer/ui/DriveFileList.vue';
import type { DialogOpener } from '@/shared/ui/useDialogFocus';
import StorageDriveCard from '@/entities/storage/ui/StorageDriveCard.vue';
import type { ComputerState } from '@/entities/storage/model/computer-state';
import type { DriveEntry, DriveState } from '@/entities/drive-entry/model/drive-state';

const props = defineProps<{
  computer: ComputerState;
  driveState: DriveState;
  locked?: boolean;
  storageCatalog?: readonly DriveEntry[];
}>();

const emit = defineEmits<{
  unlock: [];
  preview: [entry: DriveEntry, opener?: DialogOpener];
  download: [entry: DriveEntry];
  share: [entry: DriveEntry];
  'storage-move': [entry: DriveEntry, opener?: HTMLElement];
}>();

const rootMenuOpen = ref(false);
const rootMenuPosition = ref({ x: 0, y: 0 });

function closeRootMenu(): void {
  rootMenuOpen.value = false;
}

function onRootContextMenu(event: MouseEvent): void {
  if (props.computer.selectedTarget.value !== null) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest('.computer-context-menu, button')) return;
  event.preventDefault();
  const menuWidth = 200;
  const menuHeight = 60;
  rootMenuPosition.value = {
    x: Math.min(event.clientX, window.innerWidth - menuWidth - 10),
    y: Math.min(event.clientY, window.innerHeight - menuHeight - 10),
  };
  rootMenuOpen.value = true;
}

function runRootRefresh(): void {
  closeRootMenu();
  void props.computer.loadTargets({ force: true });
}

function runRootUnlock(): void {
  closeRootMenu();
  emit('unlock');
}

function onGlobalKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') closeRootMenu();
}

onMounted(() => {
  window.addEventListener('click', closeRootMenu);
  window.addEventListener('keydown', onGlobalKeydown);
});

onUnmounted(() => {
  window.removeEventListener('click', closeRootMenu);
  window.removeEventListener('keydown', onGlobalKeydown);
});
</script>

<template>
  <div
    class="computer-view"
    :class="{ 'has-target': computer.selectedTarget.value !== null }"
    @contextmenu="onRootContextMenu"
  >
    <template v-if="!computer.selectedTarget.value">
      <header><h1>Este Computador</h1></header>
      <section aria-labelledby="drives-title">
        <h2 id="drives-title">
          <span class="material-symbols-outlined">expand_more</span>
          Dispositivos e unidades
        </h2>
        <p v-if="computer.loading.value" class="state">Carregando...</p>
        <p v-else-if="computer.error.value" class="state" role="alert">
          {{ computer.error.value }}
          <button type="button" @click="computer.loadTargets({ force: true })">
            Tentar novamente
          </button>
        </p>
        <div v-else class="drives">
          <StorageDriveCard
            v-for="target in computer.targets.value"
            :key="target.key"
            :target="target"
            @opened="computer.openTarget"
          />
        </div>
      </section>
    </template>

    <template v-else>
      <div
        v-if="computer.error.value && computer.files.value.length === 0"
        class="state"
        role="alert"
      >
        {{ computer.error.value }}
        <button type="button" @click="computer.refresh()">Tentar novamente</button>
      </div>
      <div
        v-else-if="computer.loading.value && computer.files.value.length === 0"
        class="state"
        aria-live="polite"
      >
        Carregando...
      </div>
      <template v-else>
        <DriveFileList
          :state="driveState"
          computer-mode
          :storage-catalog="storageCatalog"
          :locked="locked"
          @unlock="emit('unlock')"
          @refresh="computer.refresh()"
          @preview="(entry, opener) => emit('preview', entry, opener)"
          @download="emit('download', $event)"
          @share="emit('share', $event)"
          @storage-move="(entry, opener) => emit('storage-move', entry, opener)"
        />
        <div v-if="computer.hasMore.value" class="load-more">
          <button type="button" :disabled="computer.loading.value" @click="computer.loadMore()">
            {{ computer.loading.value ? 'Carregando...' : 'Carregar mais' }}
          </button>
        </div>
      </template>
    </template>

    <div
      v-if="rootMenuOpen"
      class="computer-context-menu"
      :style="{ top: `${rootMenuPosition.y}px`, left: `${rootMenuPosition.x}px` }"
      @click.stop
      @contextmenu.prevent
    >
      <button v-if="locked" type="button" class="menu-item" @click="runRootUnlock">
        <span class="material-symbols-outlined">lock_open</span>
        Desbloquear Cofre
      </button>
      <button v-else type="button" class="menu-item" @click="runRootRefresh">
        <span class="material-symbols-outlined">refresh</span>
        Atualizar
      </button>
    </div>
  </div>
</template>

<style scoped>
.computer-view {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  background: var(--default-content-bg);
  color: var(--default-text);
}

.computer-view.has-target {
  overflow: hidden;
}

.computer-view :deep(.file-list-container) {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
}

header {
  padding: 16px 20px 6px;
}

h1 {
  margin: 0;
  font-size: 20px;
  font-weight: 500;
}

section {
  padding: 6px 12px 24px;
}

h2 {
  display: flex;
  align-items: center;
  gap: 3px;
  margin: 0 0 8px;
  padding-bottom: 5px;
  border-bottom: 1px solid var(--default-border);
  font-size: 14px;
  font-weight: 400;
}

h2 .material-symbols-outlined {
  font-size: 18px;
}

.drives {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 360px));
  gap: 4px 12px;
}

.state {
  color: var(--default-muted);
}

.load-more {
  display: flex;
  justify-content: center;
  padding: 4px 12px 16px;
}

.load-more button {
  padding: 7px 14px;
  border: 1px solid var(--default-border-strong);
  border-radius: 0;
  background: var(--default-surface);
  color: inherit;
  cursor: pointer;
}

.load-more button:disabled {
  opacity: 0.5;
  cursor: default;
}

.computer-context-menu {
  position: fixed;
  z-index: 1000;
  display: flex;
  flex-direction: column;
  width: min(220px, calc(100vw - 16px));
  padding: 4px;
  background: var(--default-context-bg);
  border: 1px solid var(--default-context-border);
  box-shadow: var(--default-context-shadow);
}

.computer-context-menu .menu-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 30px;
  padding: 5px 10px;
  border: 0;
  background: transparent;
  color: var(--default-workspace-text);
  font:
    12px 'Segoe UI',
    sans-serif;
  text-align: left;
  cursor: pointer;
}

.computer-context-menu .menu-item:hover {
  background: var(--default-context-hover);
}

.computer-context-menu .menu-item .material-symbols-outlined {
  font-size: 16px;
}

@media (max-width: 768px) {
  .drives {
    grid-template-columns: 1fr;
    gap: 8px;
  }
}

@media (max-width: 480px) {
  .computer-view {
    padding: 12px;
  }

  .computer-view.has-target {
    padding: 0;
  }

  header {
    padding: 0 0 6px;
  }

  section {
    padding: 6px 0 12px;
  }
}
</style>
