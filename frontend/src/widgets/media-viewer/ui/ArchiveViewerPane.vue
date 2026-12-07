<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import FileTypeIcon from '@/shared/ui/FileTypeIcon.vue';
import { formatBytes } from '@/shared/utils/format-bytes';
import {
  type ArchiveEntryItem,
  MAX_ARCHIVE_PREVIEW_BYTES,
  extractZipEntry,
  inspectZipDirectory,
  safeArchiveEntryFilename,
} from '../lib/archive-viewer-utils';

const props = withDefaults(
  defineProps<{
    fileName: string;
    sizeBytes?: number;
    blob: Blob | null;
    error?: string | null;
    downloading?: boolean;
    downloadProgress?: number | null;
  }>(),
  {
    sizeBytes: 0,
    error: null,
    downloading: false,
    downloadProgress: null,
  },
);

const emit = defineEmits<{
  download: [];
}>();

const entries = ref<ArchiveEntryItem[]>([]);
const fileCount = ref(0);
const totalUncompressedBytes = ref(0);
const filterQuery = ref('');
const localError = ref<string | null>(null);
const extractionError = ref<string | null>(null);
const extractingPath = ref<string | null>(null);
const archiveBytes = shallowRef<Uint8Array | null>(null);

let loadGeneration = 0;

const effectiveError = computed(() => props.error || localError.value);
const filteredEntries = computed(() => {
  const query = filterQuery.value.trim().toLowerCase();
  if (!query) return entries.value;
  return entries.value.filter((entry) => entry.path.toLowerCase().includes(query));
});

function downloadArchiveEntry(item: ArchiveEntryItem): void {
  const bytes = archiveBytes.value;
  if (!bytes || item.isDirectory) return;

  extractionError.value = null;
  extractingPath.value = item.path;
  try {
    const content = extractZipEntry(bytes, item.path);
    const bufferCopy = new Uint8Array(content.byteLength);
    bufferCopy.set(content);
    const entryBlob = new Blob([bufferCopy.buffer], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(entryBlob);
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = safeArchiveEntryFilename(item.path);
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      link.remove();
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch (err) {
    extractionError.value =
      err instanceof Error ? err.message : 'Não foi possível extrair o item selecionado.';
  } finally {
    extractingPath.value = null;
  }
}

watch(
  () => props.blob,
  async (nextBlob) => {
    const generation = ++loadGeneration;
    entries.value = [];
    fileCount.value = 0;
    totalUncompressedBytes.value = 0;
    filterQuery.value = '';
    localError.value = null;
    extractionError.value = null;
    archiveBytes.value = null;

    if (!nextBlob) return;
    if (nextBlob.size > MAX_ARCHIVE_PREVIEW_BYTES) {
      localError.value = `Arquivo ZIP excede o limite de visualização (${formatBytes(MAX_ARCHIVE_PREVIEW_BYTES)}).`;
      return;
    }

    try {
      const buffer = await nextBlob.arrayBuffer();
      if (generation !== loadGeneration) return;
      const bytes = new Uint8Array(buffer);
      const summary = inspectZipDirectory(bytes);
      archiveBytes.value = bytes;
      entries.value = summary.entries;
      fileCount.value = summary.fileCount;
      totalUncompressedBytes.value = summary.totalUncompressedBytes;
    } catch {
      if (generation === loadGeneration) {
        localError.value =
          'Não foi possível abrir este ZIP. Verifique se o arquivo está completo ou baixe-o para abrir em outro aplicativo.';
      }
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  loadGeneration++;
  entries.value = [];
  archiveBytes.value = null;
});
</script>

<template>
  <section
    class="document-viewer-card archive-viewer-card"
    aria-label="Visualizador de arquivo ZIP"
    @click.stop
  >
    <div v-if="effectiveError" class="document-fallback-state">
      <span class="material-symbols-outlined fallback-icon">folder_zip</span>
      <p class="document-error-text" role="alert">{{ effectiveError }}</p>
      <button
        type="button"
        class="document-download-btn"
        :disabled="downloading"
        @click="emit('download')"
      >
        {{
          downloading
            ? `Baixando${downloadProgress !== null ? ` ${downloadProgress}%` : '...'}`
            : 'Baixar arquivo'
        }}
      </button>
    </div>

    <div v-else-if="!blob" class="document-loading-placeholder">
      Carregando e descriptografando...
    </div>

    <template v-else>
      <header class="archive-toolbar">
        <div class="archive-meta">
          <span class="archive-badge">ZIP</span>
          <span class="archive-meta-info">{{ fileCount }} arquivos</span>
          <span class="archive-meta-info">
            {{ formatBytes(totalUncompressedBytes) }} descompactado
          </span>
          <span v-if="sizeBytes > 0" class="archive-meta-info">{{ formatBytes(sizeBytes) }}</span>
        </div>

        <input
          v-model="filterQuery"
          type="search"
          class="archive-filter-input"
          placeholder="Filtrar conteúdo..."
          aria-label="Filtrar conteúdo do ZIP"
        />
      </header>

      <div v-if="extractionError" class="archive-inline-error" role="alert">
        {{ extractionError }}
      </div>

      <div class="archive-list" role="region" aria-label="Conteúdo do arquivo ZIP">
        <div v-if="filteredEntries.length === 0" class="archive-empty">
          Nenhum item encontrado no arquivo ZIP.
        </div>

        <div
          v-for="item in filteredEntries"
          :key="item.path"
          class="archive-entry-row"
          :class="{ 'is-dir': item.isDirectory }"
        >
          <div class="archive-entry-main">
            <FileTypeIcon
              class="entry-icon"
              :file-type="item.isDirectory ? 'folder' : 'default'"
              :file-name="item.name"
              :fallback-material-icon="item.isDirectory ? 'folder' : 'draft'"
              size="sm"
            />
            <span class="archive-entry-path" :title="item.path">{{ item.path }}</span>
          </div>

          <div class="archive-entry-actions">
            <span v-if="!item.isDirectory" class="archive-entry-size">
              {{ formatBytes(item.originalSize) }}
            </span>
            <button
              v-if="!item.isDirectory"
              type="button"
              class="archive-extract-btn"
              :disabled="extractingPath === item.path"
              @click="downloadArchiveEntry(item)"
            >
              {{ extractingPath === item.path ? 'Extraindo...' : 'Baixar' }}
            </button>
          </div>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.archive-viewer-card {
  width: min(920px, calc(100vw - 32px));
  height: min(80vh, calc(100vh - 110px));
  display: flex;
  flex-direction: column;
  background: var(--default-workspace-surface, #16181c);
  border: 1px solid var(--default-workspace-border, #2f333a);
  border-radius: 0;
  color: var(--default-workspace-text, #e8eaed);
  overflow: hidden;
  user-select: text;
}

.archive-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--default-workspace-border, #2f333a);
  background: var(--default-workspace-surface-alt, #1c1f24);
}

.archive-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.archive-badge {
  padding: 2px 8px;
  border-radius: 0;
  background: rgba(251, 191, 36, 0.18);
  color: #fde68a;
  font-size: 11px;
  font-weight: 600;
}

.archive-meta-info {
  font-size: 12px;
  color: var(--default-workspace-muted, #9aa0a6);
}

.archive-filter-input {
  width: 210px;
  height: 30px;
  padding: 0 10px;
  border-radius: 0;
  border: 1px solid var(--default-workspace-border, #2f333a);
  background: var(--default-workspace-bg, #111317);
  color: inherit;
  font-size: 12.5px;
}

.archive-inline-error {
  padding: 8px 14px;
  background: rgba(242, 139, 130, 0.14);
  color: #f28b82;
  font-size: 12.5px;
}

.archive-list {
  flex: 1;
  overflow: auto;
  padding: 6px 0;
}

.archive-empty {
  padding: 28px;
  text-align: center;
  color: var(--default-workspace-muted, #9aa0a6);
}

.archive-entry-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 14px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.05);
}

.archive-entry-row.is-dir {
  color: var(--default-workspace-muted, #aeb6c7);
}

.archive-entry-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.entry-icon {
  font-size: 18px;
  color: var(--default-workspace-muted, #9aa0a6);
}

.archive-entry-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
}

.archive-entry-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.archive-entry-size {
  font-size: 12px;
  color: var(--default-workspace-muted, #9aa0a6);
}

.archive-extract-btn,
.document-download-btn {
  padding: 5px 12px;
  border-radius: 0;
  border: 1px solid var(--default-workspace-border, #2f333a);
  background: rgba(108, 158, 255, 0.16);
  color: #fff;
  font-size: 12px;
  cursor: pointer;
}

.archive-extract-btn:disabled,
.document-download-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.document-fallback-state,
.document-loading-placeholder {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  padding: 24px;
  text-align: center;
}

.fallback-icon {
  font-size: 42px;
  color: #fde68a;
}

.document-error-text {
  margin: 0;
  max-width: 440px;
  color: #f28b82;
}
</style>
