<script setup lang="ts">
import FileTypeIcon from '@/shared/ui/FileTypeIcon.vue';
import { formatBytes } from '@/shared/utils/format-bytes';

withDefaults(
  defineProps<{
    fileName: string;
    sizeBytes: number;
    icon: string;
    externalError?: string | null;
    downloading?: boolean;
    downloadProgress?: number | null;
  }>(),
  {
    externalError: null,
    downloading: false,
    downloadProgress: null,
  },
);

const emit = defineEmits<{
  download: [];
}>();
</script>

<template>
  <div class="no-preview-wrapper" @click.stop>
    <div class="share-card-dark">
      <div class="brand-header">
        <span class="brand-title">Nenhuma visualização disponível</span>
      </div>
      <div class="file-details-container">
        <div class="file-icon-wrapper">
          <FileTypeIcon
            class="file-large-icon"
            file-type="default"
            :file-name="fileName"
            :fallback-material-icon="icon"
            size="lg"
          />
        </div>
        <h1 class="file-name" :title="fileName">
          {{ fileName }}
        </h1>
        <p class="file-size">Tamanho: {{ formatBytes(sizeBytes) }}</p>
        <p v-if="externalError" class="shared-card-error" role="alert">{{ externalError }}</p>
        <div class="actions-container">
          <button
            class="download-btn"
            type="button"
            :disabled="downloading"
            @click="emit('download')"
          >
            <span v-if="downloading" class="download-spinner btn-spinner" aria-hidden="true"></span>
            <span v-else class="material-symbols-outlined btn-icon">download</span>
            {{
              downloading
                ? `Baixando${downloadProgress !== null ? ` ${downloadProgress}%` : '...'}`
                : 'Baixar Arquivo'
            }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.no-preview-wrapper {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 24px;
}

.share-card-dark {
  background: #4c494c;
  border-radius: 0;
  box-shadow:
    0 10px 25px -5px rgba(0, 0, 0, 0.5),
    0 8px 10px -6px rgba(0, 0, 0, 0.5);
  width: 100%;
  max-width: 460px;
  padding: 32px;
  box-sizing: border-box;
}

.brand-header {
  text-align: center;
  margin-bottom: 28px;
}

.brand-title {
  font-size: 18px;
  font-weight: 600;
  color: #f8fafc;
  letter-spacing: -0.025em;
}

.file-details-container {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
}

.file-icon-wrapper {
  width: 80px;
  height: 80px;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.1);
  display: flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 20px;
}

.file-large-icon {
  font-size: 40px;
  color: #f8fafc;
}

.file-name {
  font-size: 18px;
  font-weight: 600;
  color: #f8fafc;
  margin: 0 0 6px;
  word-break: break-all;
  max-width: 100%;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.file-size {
  font-size: 14px;
  color: #94a3b8;
  margin: 0 0 28px;
}

.actions-container {
  width: 100%;
}

.download-btn {
  width: 100%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: #2563eb;
  color: white;
  border: none;
  padding: 12px 24px;
  border-radius: 0;
  font-weight: 500;
  cursor: pointer;
  font-size: 15px;
  transition: background 0.2s;
}

.download-btn:hover {
  background: #1d4ed8;
}

.download-btn:disabled {
  opacity: 0.7;
  cursor: wait;
}

.download-spinner.btn-spinner {
  display: inline-block;
  width: 16px;
  height: 16px;
  box-sizing: border-box;
  border: 2px solid rgba(255, 255, 255, 0.28);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
  flex-shrink: 0;
}

.shared-card-error {
  margin: 0 0 16px;
  color: #fca5a5;
  font-size: 13px;
  line-height: 1.4;
}

@media (max-width: 768px) {
  .no-preview-wrapper {
    padding: 16px;
    box-sizing: border-box;
  }

  .share-card-dark {
    padding: 20px;
    max-width: 100%;
  }
}

@keyframes spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
</style>
