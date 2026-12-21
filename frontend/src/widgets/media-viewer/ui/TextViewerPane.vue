<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { formatBytes } from '@/shared/utils/format-bytes';
import { parseMarkdown } from '../lib/markdown-parser';
import {
  MAX_TEXT_PREVIEW_BYTES,
  decodeTextBytes,
  findTextMatches,
  splitTextLines,
  tryFormatJson,
} from '../lib/text-viewer-utils';
import MarkdownInlines from './MarkdownInlines.vue';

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

const rawText = ref('');
const binaryDetected = ref(false);
const localError = ref<string | null>(null);
const wordWrap = ref(true);
const prettyJson = ref(false);
const markdownMode = ref<'preview' | 'code'>('preview');
const copied = ref(false);
const searchQuery = ref('');
const activeMatchCursor = ref(0);
const searchInputRef = ref<HTMLInputElement | null>(null);
const scrollBodyRef = ref<HTMLElement | null>(null);

let readGeneration = 0;
let copyTimer: ReturnType<typeof setTimeout> | null = null;

const extension = computed(() => {
  const dot = props.fileName.lastIndexOf('.');
  return dot >= 0 ? props.fileName.slice(dot + 1).toLowerCase() : '';
});

const isJson = computed(() => extension.value === 'json');
const isMarkdown = computed(() => extension.value === 'md' || extension.value === 'markdown');
const showMarkdownPreview = computed(() => isMarkdown.value && markdownMode.value === 'preview');
const markdownBlocks = computed(() =>
  showMarkdownPreview.value ? parseMarkdown(rawText.value) : [],
);

const jsonPrettyResult = computed(() =>
  isJson.value && prettyJson.value
    ? tryFormatJson(rawText.value)
    : { formatted: rawText.value, valid: true },
);

const displayText = computed(() => jsonPrettyResult.value.formatted);
const lines = computed(() => (displayText.value ? splitTextLines(displayText.value) : ['']));
const searchResult = computed(() => findTextMatches(lines.value, searchQuery.value));

const effectiveError = computed(() => {
  if (props.error) return props.error;
  if (localError.value) return localError.value;
  if (binaryDetected.value) {
    return 'Este arquivo contém dados binários e não pode ser exibido como texto.';
  }
  return null;
});

watch(
  () => props.blob,
  async (nextBlob) => {
    const generation = ++readGeneration;
    rawText.value = '';
    binaryDetected.value = false;
    localError.value = null;
    prettyJson.value = false;
    markdownMode.value = 'preview';
    searchQuery.value = '';
    activeMatchCursor.value = 0;

    if (!nextBlob) return;
    if (nextBlob.size > MAX_TEXT_PREVIEW_BYTES) {
      localError.value = `Arquivo excede o limite de visualização em memória (${formatBytes(MAX_TEXT_PREVIEW_BYTES)}).`;
      return;
    }
    try {
      const buffer = await nextBlob.arrayBuffer();
      if (generation !== readGeneration) return;
      const decoded = decodeTextBytes(new Uint8Array(buffer));
      if (decoded.isBinary) {
        binaryDetected.value = true;
        return;
      }
      rawText.value = decoded.text;
    } catch {
      if (generation !== readGeneration) return;
      localError.value = 'Não foi possível ler o conteúdo deste arquivo como texto.';
    }
  },
  { immediate: true },
);

watch(searchResult, () => {
  activeMatchCursor.value = 0;
  if (searchQuery.value.trim() && showMarkdownPreview.value) markdownMode.value = 'code';
  void scrollToActiveMatch();
});

async function scrollToActiveMatch(): Promise<void> {
  await nextTick();
  scrollBodyRef.value
    ?.querySelector('mark.is-active-match')
    ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

function stepMatch(delta: number): void {
  const total = searchResult.value.count;
  if (total === 0) return;
  activeMatchCursor.value = (activeMatchCursor.value + delta + total) % total;
  void scrollToActiveMatch();
}

async function copyContent(): Promise<void> {
  if (!displayText.value || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
    return;
  }
  try {
    await navigator.clipboard.writeText(displayText.value);
    copied.value = true;
    if (copyTimer) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copied.value = false;
      copyTimer = null;
    }, 2000);
  } catch {
    copied.value = false;
  }
}

function onKeydown(event: KeyboardEvent): void {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f') {
    if (!props.blob || effectiveError.value) return;
    event.preventDefault();
    searchInputRef.value?.focus();
    searchInputRef.value?.select();
  }
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown);
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown);
  if (copyTimer) {
    clearTimeout(copyTimer);
    copyTimer = null;
  }
  rawText.value = '';
});
</script>

<template>
  <section
    class="document-viewer-card text-viewer-card"
    aria-label="Visualizador de texto"
    @click.stop
  >
    <div v-if="effectiveError" class="document-fallback-state">
      <span class="material-symbols-outlined fallback-icon">description</span>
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
      <header class="text-toolbar">
        <div class="text-meta">
          <span class="text-ext-badge">{{ (extension || 'TXT').toUpperCase() }}</span>
          <span class="text-meta-info"
            >{{ lines.length }} {{ lines.length === 1 ? 'linha' : 'linhas' }}</span
          >
          <span v-if="sizeBytes > 0" class="text-meta-info">{{ formatBytes(sizeBytes) }}</span>
        </div>

        <div class="text-search-box">
          <input
            ref="searchInputRef"
            v-model="searchQuery"
            type="search"
            class="text-search-input"
            placeholder="Buscar no texto (Ctrl+F)"
            aria-label="Buscar no texto"
            @keydown.enter.prevent="stepMatch(1)"
          />
          <span v-if="searchQuery.trim()" class="text-match-count">
            {{
              searchResult.count > 0
                ? `${activeMatchCursor + 1}/${searchResult.count}${searchResult.limited ? '+' : ''}`
                : '0'
            }}
          </span>
          <button
            v-if="searchResult.count > 0"
            type="button"
            class="text-tool-btn"
            aria-label="Ocorrência anterior"
            @click="stepMatch(-1)"
          >
            <span class="material-symbols-outlined">keyboard_arrow_up</span>
          </button>
          <button
            v-if="searchResult.count > 0"
            type="button"
            class="text-tool-btn"
            aria-label="Próxima ocorrência"
            @click="stepMatch(1)"
          >
            <span class="material-symbols-outlined">keyboard_arrow_down</span>
          </button>
        </div>

        <div class="text-actions">
          <template v-if="isMarkdown">
            <button
              type="button"
              class="text-tool-btn"
              :class="{ active: markdownMode === 'preview' }"
              :aria-pressed="markdownMode === 'preview'"
              @click="markdownMode = 'preview'"
            >
              Visualização
            </button>
            <button
              type="button"
              class="text-tool-btn"
              :class="{ active: markdownMode === 'code' }"
              :aria-pressed="markdownMode === 'code'"
              @click="markdownMode = 'code'"
            >
              Código
            </button>
          </template>
          <button
            v-if="isJson"
            type="button"
            class="text-tool-btn"
            :class="{ active: prettyJson }"
            @click="prettyJson = !prettyJson"
          >
            Formatar JSON
          </button>
          <button
            v-if="!showMarkdownPreview"
            type="button"
            class="text-tool-btn"
            :class="{ active: wordWrap }"
            :aria-pressed="wordWrap"
            @click="wordWrap = !wordWrap"
          >
            Quebrar linha
          </button>
          <button type="button" class="text-tool-btn" @click="copyContent">
            {{ copied ? 'Copiado' : 'Copiar' }}
          </button>
        </div>
      </header>

      <div ref="scrollBodyRef" class="text-scroll-body" :class="{ wrapped: wordWrap }">
        <article
          v-if="showMarkdownPreview"
          class="markdown-preview"
          role="region"
          aria-label="Visualização Markdown"
        >
          <template v-for="(block, idx) in markdownBlocks" :key="idx">
            <component :is="`h${block.level}`" v-if="block.type === 'heading'" class="md-heading">
              <MarkdownInlines :inlines="block.inlines" />
            </component>
            <p v-else-if="block.type === 'paragraph'" class="md-paragraph">
              <MarkdownInlines :inlines="block.inlines" />
            </p>
            <blockquote v-else-if="block.type === 'blockquote'" class="md-blockquote">
              <MarkdownInlines :inlines="block.inlines" />
            </blockquote>
            <pre
              v-else-if="block.type === 'code'"
              class="md-code-block"
            ><code>{{ block.code }}</code></pre>
            <ul v-else-if="block.type === 'list' && !block.ordered" class="md-list">
              <li v-for="(item, itemIdx) in block.items" :key="itemIdx">
                <MarkdownInlines :inlines="item" />
              </li>
            </ul>
            <ol v-else-if="block.type === 'list' && block.ordered" class="md-list ordered">
              <li v-for="(item, itemIdx) in block.items" :key="itemIdx">
                <MarkdownInlines :inlines="item" />
              </li>
            </ol>
            <hr v-else-if="block.type === 'hr'" class="md-hr" />
          </template>
        </article>
        <div v-else class="text-lines" role="region" aria-label="Conteúdo do arquivo">
          <div
            v-for="(line, index) in lines"
            :key="index"
            :data-line-number="index + 1"
            class="text-line-row"
          >
            <span class="text-line-num" aria-hidden="true">{{ index + 1 }}</span>
            <span v-if="!searchResult.matches[index]" class="text-line-code">{{
              line || ' '
            }}</span>
            <span v-else class="text-line-code"
              ><template v-for="(match, position) in searchResult.matches[index]" :key="match.index"
                >{{ line.slice(searchResult.matches[index]?.[position - 1]?.end ?? 0, match.start)
                }}<mark :class="{ 'is-active-match': match.index === activeMatchCursor }">{{
                  line.slice(match.start, match.end)
                }}</mark></template
              >{{ line.slice(searchResult.matches[index]?.at(-1)?.end) }}</span
            >
          </div>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.text-viewer-card {
  width: min(1040px, calc(100vw - 32px));
  height: min(82vh, calc(100vh - 110px));
  display: flex;
  flex-direction: column;
  background: var(--default-workspace-surface, #16181c);
  border: 1px solid var(--default-workspace-border, #2f333a);
  color: var(--default-workspace-text, #e8eaed);
  overflow: hidden;
  user-select: text;
}

.text-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--default-workspace-border, #2f333a);
  background: var(--default-workspace-surface-alt, #1c1f24);
}

.text-meta,
.text-search-box,
.text-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.text-ext-badge {
  padding: 2px 6px;
  border: 1px solid var(--default-workspace-border, #2f333a);
  font-size: 11px;
  font-weight: 600;
}

.text-meta-info {
  font-size: 12px;
  color: var(--default-workspace-muted, #9aa0a6);
}

.text-search-input {
  width: 190px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--default-workspace-border, #2f333a);
  background: var(--default-workspace-bg, #111317);
  color: inherit;
  font-size: 12px;
}

.text-match-count {
  font-size: 12px;
  color: var(--default-workspace-muted, #9aa0a6);
  font-variant-numeric: tabular-nums;
}

.text-tool-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--default-workspace-border, #2f333a);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.text-tool-btn:hover {
  background: rgba(255, 255, 255, 0.08);
}

.text-tool-btn.active {
  border-color: var(--default-accent, #58a6ff);
  color: var(--default-accent, #58a6ff);
}

.text-scroll-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 10px 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 13px;
  line-height: 1.55;
}

.text-line-row {
  display: flex;
  align-items: flex-start;
  padding: 0 12px;
}

.text-line-code mark {
  background: #f1cc62;
  color: #191919;
}

.text-line-code mark.is-active-match {
  background: #8cc5ff;
  outline: 1px solid #1f69b7;
}

.text-line-num {
  flex: 0 0 52px;
  padding-right: 12px;
  text-align: right;
  color: var(--default-workspace-muted, #7d8590);
  user-select: none;
}

.text-line-code {
  flex: 1;
  min-width: 0;
  white-space: pre;
}

.text-scroll-body.wrapped .text-line-code {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.markdown-preview {
  padding: 20px 24px;
  max-width: 78ch;
  line-height: 1.65;
  font-size: 14px;
}

:deep(.md-inline-image) {
  max-width: 100%;
  height: auto;
}

.md-heading {
  margin: 18px 0 8px;
  font-weight: 600;
  line-height: 1.3;
}

.md-paragraph {
  margin: 0 0 12px;
}

.md-blockquote {
  margin: 12px 0;
  padding: 6px 14px;
  border-left: 3px solid var(--default-accent, #58a6ff);
  color: var(--default-workspace-muted, #aeb6c7);
  background: rgba(255, 255, 255, 0.03);
}

.md-code-block {
  margin: 12px 0;
  padding: 12px;
  border-radius: 0;
  border: 1px solid var(--default-workspace-border, #2f333a);
  background: var(--default-workspace-bg, #111317);
  overflow-x: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
}

.md-list {
  margin: 8px 0 12px;
  padding-left: 22px;
}

.md-hr {
  border: 0;
  border-top: 1px solid var(--default-workspace-border, #2f333a);
  margin: 16px 0;
}

:deep(.md-inline-code) {
  padding: 1px 5px;
  border-radius: 0;
  background: rgba(255, 255, 255, 0.08);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.9em;
}

:deep(.md-link) {
  color: var(--default-accent, #58a6ff);
  text-decoration: underline;
}

:deep(.md-image-placeholder),
:deep(.md-blocked-link) {
  color: var(--default-workspace-muted, #9aa0a6);
  font-style: italic;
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
  color: var(--default-workspace-muted, #9aa0a6);
}

.document-error-text {
  margin: 0;
  max-width: 440px;
  color: #f28b82;
}

.document-download-btn {
  padding: 9px 16px;
  border: 1px solid var(--default-workspace-border, #2f333a);
  background: var(--default-accent, #58a6ff);
  color: #0d1117;
  font-weight: 600;
  cursor: pointer;
}

@media (max-width: 640px) {
  .text-viewer-card {
    width: calc(100vw - 16px);
    height: calc(100dvh - 88px);
  }

  .text-search-input {
    width: 140px;
  }
}
</style>
