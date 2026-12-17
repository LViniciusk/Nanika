<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { formatBytes } from '@/shared/utils/format-bytes';
import {
  MAX_TABLE_PREVIEW_BYTES,
  TABLE_ROW_WINDOW_STEP,
  detectTableDelimiter,
  parseDelimitedText,
  sortTableRows,
} from '../lib/csv-parser';
import { decodeTextBytes } from '../lib/text-viewer-utils';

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

const parsedRows = ref<string[][]>([]);
const localError = ref<string | null>(null);
const filterQuery = ref('');
const sortColumn = ref<number | null>(null);
const sortDirection = ref<'asc' | 'desc'>('asc');
const visibleLimit = ref(TABLE_ROW_WINDOW_STEP);

let loadGeneration = 0;

const extension = computed(() => {
  const dot = props.fileName.lastIndexOf('.');
  return dot >= 0 ? props.fileName.slice(dot + 1).toUpperCase() : 'CSV';
});

const columnCount = computed(() =>
  parsedRows.value.reduce((max, row) => Math.max(max, row.length), 0),
);

const headers = computed(() => {
  const first = parsedRows.value[0] ?? [];
  return Array.from(
    { length: columnCount.value },
    (_, index) => first[index] || `Coluna ${index + 1}`,
  );
});

const bodyRows = computed(() => parsedRows.value.slice(1));

const filteredRows = computed(() => {
  const query = filterQuery.value.trim().toLowerCase();
  const base = query
    ? bodyRows.value.filter((row) => row.some((cell) => cell.toLowerCase().includes(query)))
    : bodyRows.value;

  if (sortColumn.value === null) return base;
  return sortTableRows(base, sortColumn.value, sortDirection.value);
});

const visibleRows = computed(() => filteredRows.value.slice(0, visibleLimit.value));
const hasMoreRows = computed(() => visibleRows.value.length < filteredRows.value.length);
const effectiveError = computed(() => props.error || localError.value);

function toggleSort(columnIndex: number): void {
  if (sortColumn.value === columnIndex) {
    if (sortDirection.value === 'asc') {
      sortDirection.value = 'desc';
    } else {
      sortColumn.value = null;
      sortDirection.value = 'asc';
    }
  } else {
    sortColumn.value = columnIndex;
    sortDirection.value = 'asc';
  }
}

watch(filterQuery, () => {
  visibleLimit.value = TABLE_ROW_WINDOW_STEP;
});

watch(
  () => props.blob,
  async (nextBlob) => {
    const generation = ++loadGeneration;
    parsedRows.value = [];
    localError.value = null;
    filterQuery.value = '';
    sortColumn.value = null;
    sortDirection.value = 'asc';
    visibleLimit.value = TABLE_ROW_WINDOW_STEP;

    if (!nextBlob) return;
    if (nextBlob.size > MAX_TABLE_PREVIEW_BYTES) {
      localError.value = `Planilha excede o limite de visualização (${formatBytes(MAX_TABLE_PREVIEW_BYTES)}).`;
      return;
    }

    try {
      const buffer = await nextBlob.arrayBuffer();
      if (generation !== loadGeneration) return;
      const decoded = decodeTextBytes(new Uint8Array(buffer));
      if (decoded.isBinary) {
        localError.value = 'Este arquivo contém dados binários e não pode ser exibido como tabela.';
        return;
      }
      const delimiter = detectTableDelimiter(props.fileName, decoded.text);
      parsedRows.value = parseDelimitedText(decoded.text, delimiter);
    } catch {
      if (generation === loadGeneration) {
        localError.value = 'Não foi possível interpretar esta planilha.';
      }
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  loadGeneration++;
  parsedRows.value = [];
});
</script>

<template>
  <section
    class="document-viewer-card table-viewer-card"
    aria-label="Visualizador de tabela"
    @click.stop
  >
    <div v-if="effectiveError" class="document-fallback-state">
      <span class="material-symbols-outlined fallback-icon">table_chart</span>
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
      <header class="table-toolbar">
        <div class="table-meta">
          <span class="table-badge">{{ extension || 'CSV' }}</span>
          <span class="table-meta-info">
            {{ filteredRows.length }} / {{ bodyRows.length }} linhas
          </span>
          <span class="table-meta-info">{{ headers.length }} colunas</span>
          <span v-if="sizeBytes > 0" class="table-meta-info">{{ formatBytes(sizeBytes) }}</span>
        </div>

        <div class="table-controls">
          <input
            v-model="filterQuery"
            type="search"
            class="table-filter-input"
            placeholder="Filtrar linhas..."
            aria-label="Filtrar linhas"
          />
        </div>
      </header>

      <div v-if="headers.length === 0" class="document-loading-placeholder">Tabela vazia.</div>

      <div v-else class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th class="row-num-col" aria-label="Linha">#</th>
              <th v-for="(header, colIndex) in headers" :key="colIndex">
                <button type="button" class="sort-header-btn" @click="toggleSort(colIndex)">
                  <span>{{ header }}</span>
                  <span v-if="sortColumn === colIndex" class="sort-indicator">
                    {{ sortDirection === 'asc' ? '▲' : '▼' }}
                  </span>
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, rowIndex) in visibleRows" :key="rowIndex">
              <td class="row-num-col">{{ rowIndex + 1 }}</td>
              <td v-for="(_, colIndex) in headers" :key="colIndex">
                {{ row[colIndex] ?? '' }}
              </td>
            </tr>
            <tr v-if="visibleRows.length === 0">
              <td :colspan="headers.length + 1" class="empty-filter-cell">
                Nenhuma linha encontrada para "{{ filterQuery }}".
              </td>
            </tr>
          </tbody>
        </table>

        <div v-if="hasMoreRows" class="load-more-rows">
          <button
            type="button"
            class="table-more-btn"
            @click="visibleLimit += TABLE_ROW_WINDOW_STEP"
          >
            Mostrar mais ({{ filteredRows.length - visibleRows.length }} restantes)
          </button>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.table-viewer-card {
  width: min(1080px, calc(100vw - 32px));
  height: min(82vh, calc(100vh - 110px));
  display: flex;
  flex-direction: column;
  background: var(--default-workspace-surface, #16181c);
  border: 1px solid var(--default-workspace-border, #2f333a);
  border-radius: 0;
  color: var(--default-workspace-text, #e8eaed);
  overflow: hidden;
  user-select: text;
}

.table-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--default-workspace-border, #2f333a);
  background: var(--default-workspace-surface-alt, #1c1f24);
}

.table-meta,
.table-controls {
  display: flex;
  align-items: center;
  gap: 8px;
}

.table-badge {
  padding: 2px 8px;
  border-radius: 0;
  background: rgba(74, 222, 128, 0.16);
  color: #86efac;
  font-size: 11px;
  font-weight: 600;
}

.table-meta-info {
  font-size: 12px;
  color: var(--default-workspace-muted, #9aa0a6);
}

.table-filter-input {
  width: 210px;
  height: 30px;
  padding: 0 10px;
  border-radius: 0;
  border: 1px solid var(--default-workspace-border, #2f333a);
  background: var(--default-workspace-bg, #111317);
  color: inherit;
  font-size: 12.5px;
}

.table-scroll {
  flex: 1;
  overflow: auto;
}

.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.data-table th,
.data-table td {
  padding: 7px 10px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  border-right: 1px solid rgba(255, 255, 255, 0.05);
  text-align: left;
  vertical-align: top;
  white-space: nowrap;
  max-width: 340px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.data-table thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: #1d2129;
  font-weight: 600;
}

.row-num-col {
  width: 48px;
  text-align: right !important;
  color: var(--default-workspace-muted, #9aa0a6);
}

.sort-header-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.sort-indicator {
  font-size: 10px;
  color: #86efac;
}

.empty-filter-cell {
  text-align: center !important;
  padding: 24px !important;
  color: var(--default-workspace-muted, #9aa0a6);
}

.load-more-rows {
  padding: 12px;
  display: flex;
  justify-content: center;
}

.table-more-btn,
.document-download-btn {
  padding: 8px 16px;
  border-radius: 0;
  border: 1px solid var(--default-workspace-border, #2f333a);
  background: rgba(108, 158, 255, 0.18);
  color: #fff;
  font-weight: 500;
  cursor: pointer;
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
  color: #86efac;
}

.document-error-text {
  margin: 0;
  max-width: 440px;
  color: #f28b82;
}
</style>
