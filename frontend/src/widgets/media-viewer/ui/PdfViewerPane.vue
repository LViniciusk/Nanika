<script setup lang="ts">
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { formatBytes } from '@/shared/utils/format-bytes';
import {
  MAX_PDF_PREVIEW_BYTES,
  MAX_PDF_ZOOM,
  MIN_PDF_ZOOM,
  PDF_ZOOM_STEP,
  type PdfRotation,
  clampPdfPage,
  clampPdfZoom,
  fitPdfZoom,
  mapPdfErrorToMessage,
  normalizePdfRotation,
} from '../lib/pdf-viewer-utils';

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

const totalPages = ref(0);
const currentPage = ref(1);
const pageInput = ref('1');
const zoom = ref(1);
const fitWidth = ref(true);
const rotation = ref<PdfRotation>(0);
const localError = ref<string | null>(null);
const loadingDoc = ref(false);
const renderingPage = ref(false);

const canvasRef = ref<HTMLCanvasElement | null>(null);
const stageRef = ref<HTMLElement | null>(null);

let loadGeneration = 0;
let renderGeneration = 0;
let activeLoadingTask: PDFDocumentLoadingTask | null = null;
let activePdfDoc: PDFDocumentProxy | null = null;
let activeRenderTask: RenderTask | null = null;
let workerConfigured = false;

const effectiveError = computed(() => props.error || localError.value);
const zoomPercent = computed(() => Math.round(zoom.value * 100));

function cancelActiveRender(): void {
  if (activeRenderTask) {
    try {
      activeRenderTask.cancel();
    } catch {
      // Ignore cancellation errors on torn-down tasks.
    }
    activeRenderTask = null;
  }
}

async function destroyActiveDocument(): Promise<void> {
  cancelActiveRender();
  const doc = activePdfDoc;
  const task = activeLoadingTask;
  activePdfDoc = null;
  activeLoadingTask = null;

  const canvas = canvasRef.value;
  if (canvas) {
    canvas.width = 0;
    canvas.height = 0;
  }

  if (doc) {
    try {
      await doc.cleanup();
    } catch {
      // Ignore cleanup failures during teardown.
    }
  }
  if (task) {
    try {
      await task.destroy();
    } catch {
      // Ignore cleanup failures during teardown.
    }
  }
}

function isCancelledRenderError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'RenderingCancelledException' || err.message.includes('Rendering cancelled');
}

async function renderCurrentPage(): Promise<void> {
  const doc = activePdfDoc;
  const canvas = canvasRef.value;
  if (!doc || !canvas || totalPages.value <= 0) return;

  const generation = ++renderGeneration;
  cancelActiveRender();
  renderingPage.value = true;

  try {
    const safePage = clampPdfPage(currentPage.value, totalPages.value);
    const page = await doc.getPage(safePage);
    if (generation !== renderGeneration || activePdfDoc !== doc) return;

    let effectiveZoom = zoom.value;
    if (fitWidth.value) {
      const baseViewport = page.getViewport({ scale: 1, rotation: rotation.value });
      const stage = stageRef.value;
      if (stage?.clientWidth) {
        const style = getComputedStyle(stage);
        const padding =
          (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
        effectiveZoom = fitPdfZoom(stage.clientWidth - padding, baseViewport.width);
        zoom.value = effectiveZoom;
      }
    }

    const viewport = page.getViewport({ scale: effectiveZoom, rotation: rotation.value });
    const outputScale =
      typeof window !== 'undefined' ? Math.max(window.devicePixelRatio || 1, 1) : 1;

    canvas.width = Math.max(1, Math.floor(viewport.width * outputScale));
    canvas.height = Math.max(1, Math.floor(viewport.height * outputScale));
    canvas.style.width = `${Math.max(1, Math.floor(viewport.width))}px`;
    canvas.style.height = `${Math.max(1, Math.floor(viewport.height))}px`;

    const transform = outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined;
    const task = page.render({
      canvas,
      viewport,
      ...(transform ? { transform } : {}),
    });
    activeRenderTask = task;
    await task.promise;
    if (generation === renderGeneration) {
      activeRenderTask = null;
      localError.value = null;
    }
  } catch (err) {
    if (generation === renderGeneration && !isCancelledRenderError(err)) {
      localError.value = mapPdfErrorToMessage(err);
    }
  } finally {
    if (generation === renderGeneration) {
      renderingPage.value = false;
    }
  }
}

function goToPage(nextPage: number): void {
  if (totalPages.value <= 0) return;
  const clamped = clampPdfPage(nextPage, totalPages.value);
  currentPage.value = clamped;
  pageInput.value = String(clamped);
}

function commitPageInput(): void {
  const parsed = Number.parseInt(pageInput.value, 10);
  if (Number.isNaN(parsed)) {
    pageInput.value = String(currentPage.value);
    return;
  }
  goToPage(parsed);
}

function adjustZoom(delta: number): void {
  fitWidth.value = false;
  zoom.value = clampPdfZoom(zoom.value + delta);
}

function resetZoom(): void {
  fitWidth.value = false;
  zoom.value = 1;
}

function toggleFitWidth(): void {
  fitWidth.value = !fitWidth.value;
}

function rotateClockwise(): void {
  rotation.value = normalizePdfRotation(rotation.value + 90);
}

watch(
  () => props.blob,
  async (nextBlob) => {
    const generation = ++loadGeneration;
    localError.value = null;
    loadingDoc.value = Boolean(nextBlob);
    totalPages.value = 0;
    currentPage.value = 1;
    pageInput.value = '1';
    zoom.value = 1;
    fitWidth.value = true;
    rotation.value = 0;
    await destroyActiveDocument();
    if (generation !== loadGeneration || !nextBlob) {
      if (generation === loadGeneration) loadingDoc.value = false;
      return;
    }

    if (nextBlob.size > MAX_PDF_PREVIEW_BYTES) {
      loadingDoc.value = false;
      localError.value = `PDF excede o limite de visualização em memória (${formatBytes(MAX_PDF_PREVIEW_BYTES)}).`;
      return;
    }

    try {
      const pdfjs = await import('pdfjs-dist');
      if (generation !== loadGeneration) return;

      if (!workerConfigured) {
        pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
        workerConfigured = true;
      }

      const buffer = await nextBlob.arrayBuffer();
      if (generation !== loadGeneration) return;

      const loadingTask = pdfjs.getDocument({
        data: new Uint8Array(buffer),
        useWorkerFetch: false,
        useSystemFonts: true,
      });
      activeLoadingTask = loadingTask;

      const pdfDoc = await loadingTask.promise;
      if (generation !== loadGeneration) {
        await pdfDoc.cleanup();
        await loadingTask.destroy();
        return;
      }

      activePdfDoc = pdfDoc;
      totalPages.value = Math.max(pdfDoc.numPages || 1, 1);
      currentPage.value = 1;
      pageInput.value = '1';
      loadingDoc.value = false;
      await nextTick();
      if (generation === loadGeneration) {
        await renderCurrentPage();
      }
    } catch (err) {
      if (generation === loadGeneration) {
        localError.value = mapPdfErrorToMessage(err);
      }
    } finally {
      if (generation === loadGeneration) {
        loadingDoc.value = false;
      }
    }
  },
  { immediate: true },
);

watch([currentPage, () => (fitWidth.value ? null : zoom.value), rotation], () => {
  if (!activePdfDoc || loadingDoc.value) return;
  void renderCurrentPage();
});

watch(stageRef, (stage, _, onCleanup) => {
  if (!stage || typeof ResizeObserver === 'undefined') return;
  let previousWidth = stage.clientWidth;
  const observer = new ResizeObserver(() => {
    if (stage.clientWidth === previousWidth) return;
    previousWidth = stage.clientWidth;
    if (fitWidth.value) void renderCurrentPage();
  });
  observer.observe(stage);
  onCleanup(() => observer.disconnect());
});

onBeforeUnmount(() => {
  loadGeneration++;
  renderGeneration++;
  void destroyActiveDocument();
});
</script>

<template>
  <section
    class="document-viewer-card pdf-viewer-card"
    aria-label="Visualizador de PDF"
    @click.stop
  >
    <div v-if="effectiveError" class="document-fallback-state">
      <span class="material-symbols-outlined fallback-icon">picture_as_pdf</span>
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

    <div v-else-if="!blob || loadingDoc" class="document-loading-placeholder">
      {{ loadingDoc ? 'Carregando páginas do PDF...' : 'Carregando e descriptografando...' }}
    </div>

    <template v-else>
      <header class="pdf-toolbar">
        <div class="pdf-meta">
          <span class="pdf-badge">PDF</span>
          <span class="pdf-file-name" :title="fileName">{{ fileName }}</span>
          <span v-if="sizeBytes > 0" class="pdf-meta-info">{{ formatBytes(sizeBytes) }}</span>
        </div>

        <div class="pdf-nav-group">
          <button
            type="button"
            class="pdf-tool-btn"
            aria-label="Página anterior"
            :disabled="currentPage <= 1"
            @click="goToPage(currentPage - 1)"
          >
            <span class="material-symbols-outlined">chevron_left</span>
          </button>
          <label class="pdf-page-jump">
            <input
              v-model="pageInput"
              type="text"
              inputmode="numeric"
              class="pdf-page-input"
              aria-label="Página atual"
              @keydown.enter.prevent="commitPageInput"
              @blur="commitPageInput"
            />
            <span class="pdf-page-total">/ {{ totalPages }}</span>
          </label>
          <button
            type="button"
            class="pdf-tool-btn"
            aria-label="Próxima página"
            :disabled="currentPage >= totalPages"
            @click="goToPage(currentPage + 1)"
          >
            <span class="material-symbols-outlined">chevron_right</span>
          </button>
        </div>

        <div class="pdf-zoom-group">
          <button
            type="button"
            class="pdf-tool-btn"
            aria-label="Diminuir zoom"
            :disabled="!fitWidth && zoom <= MIN_PDF_ZOOM"
            @click="adjustZoom(-PDF_ZOOM_STEP)"
          >
            <span class="material-symbols-outlined">zoom_out</span>
          </button>
          <span class="pdf-zoom-value">{{ zoomPercent }}%</span>
          <button
            type="button"
            class="pdf-tool-btn"
            aria-label="Aumentar zoom"
            :disabled="!fitWidth && zoom >= MAX_PDF_ZOOM"
            @click="adjustZoom(PDF_ZOOM_STEP)"
          >
            <span class="material-symbols-outlined">zoom_in</span>
          </button>
          <button
            type="button"
            class="pdf-tool-btn text-pill"
            :class="{ active: fitWidth }"
            :aria-pressed="fitWidth"
            @click="toggleFitWidth"
          >
            Ajustar
          </button>
          <button type="button" class="pdf-tool-btn text-pill" @click="resetZoom">100%</button>
          <button
            type="button"
            class="pdf-tool-btn"
            aria-label="Girar 90 graus"
            @click="rotateClockwise"
          >
            <span class="material-symbols-outlined">rotate_right</span>
          </button>
        </div>
      </header>

      <div ref="stageRef" class="pdf-stage">
        <canvas ref="canvasRef" class="pdf-canvas" aria-label="Página do PDF"></canvas>
      </div>
    </template>
  </section>
</template>

<style scoped>
.pdf-viewer-card {
  width: min(1040px, 94vw);
  max-width: 100%;
  min-width: 0;
  height: min(84vh, 780px);
  display: flex;
  flex-direction: column;
  background: var(--bg-surface, #16181f);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 0;
  overflow: hidden;
  color: var(--text-main, #f1f3f8);
  box-shadow: 0 24px 72px rgba(0, 0, 0, 0.52);
}

.document-fallback-state,
.document-loading-placeholder {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  padding: 32px;
  text-align: center;
}

.fallback-icon {
  font-size: 48px;
  color: rgba(255, 138, 128, 0.9);
}

.document-error-text {
  margin: 0;
  max-width: 460px;
  color: var(--text-sub, #cdd3df);
  line-height: 1.5;
}

.document-download-btn {
  padding: 9px 18px;
  border-radius: 0;
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: rgba(108, 158, 255, 0.18);
  color: #fff;
  font-weight: 500;
  cursor: pointer;
}

.document-download-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.pdf-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.1);
  background: rgba(255, 255, 255, 0.03);
}

.pdf-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 0.84rem;
}

.pdf-badge {
  padding: 2px 8px;
  border-radius: 0;
  background: rgba(255, 118, 118, 0.2);
  color: #ffb8b8;
  font-weight: 600;
  font-size: 0.75rem;
}

.pdf-file-name {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-main, #f1f3f8);
}

.pdf-meta-info {
  color: var(--text-sub, #aeb6c7);
}

.pdf-nav-group,
.pdf-zoom-group {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  max-width: 100%;
  gap: 6px;
}

.pdf-page-jump {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 0.85rem;
}

.pdf-page-input {
  width: 46px;
  padding: 4px 6px;
  border-radius: 0;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(0, 0, 0, 0.28);
  color: inherit;
  text-align: center;
  font-size: 0.84rem;
}

.pdf-page-total,
.pdf-zoom-value {
  font-size: 0.84rem;
  color: var(--text-sub, #aeb6c7);
  min-width: 40px;
  text-align: center;
}

.pdf-tool-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 30px;
  min-width: 30px;
  padding: 0 7px;
  border-radius: 0;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.05);
  color: var(--text-main, #f1f3f8);
  font-size: 0.8rem;
  cursor: pointer;
}

.pdf-tool-btn.active {
  border-color: rgba(108, 158, 255, 0.65);
  background: rgba(108, 158, 255, 0.22);
}

.pdf-tool-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.pdf-stage {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  align-items: flex-start;
  padding: clamp(8px, 3vw, 20px);
  background: rgba(8, 10, 14, 0.72);
}

.pdf-canvas {
  display: block;
  flex: none;
  margin-inline: auto;
  background: #ffffff;
  border-radius: 0;
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
}
</style>
