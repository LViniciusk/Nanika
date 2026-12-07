<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { resolvePapirusIcon, useFolderColor } from '@/shared/lib/papirus';

const props = withDefaults(
  defineProps<{
    fileType: string;
    fileName?: string;
    open?: boolean;
    size?: 'sm' | 'md' | 'lg' | 'xl';
    fallbackMaterialIcon?: string;
    folderIcon?: string | null;
  }>(),
  {
    fileName: '',
    open: false,
    size: 'md',
    fallbackMaterialIcon: 'insert_drive_file',
    folderIcon: null,
  },
);

const { folderColor } = useFolderColor();
const imgFailed = ref(false);

const resolved = computed(() =>
  resolvePapirusIcon({
    fileType: props.fileType,
    fileName: props.fileName,
    open: props.open,
    folderColor: folderColor.value,
    folderIcon: props.folderIcon,
  }),
);

watch(
  () => resolved.value.url,
  () => {
    imgFailed.value = false;
  },
);
</script>

<template>
  <span
    class="file-type-icon"
    :class="`size-${size}`"
    :data-icon-name="resolved.iconKey"
    aria-hidden="true"
  >
    <img
      v-if="resolved.url && !imgFailed"
      :src="resolved.url"
      alt=""
      class="papirus-img"
      decoding="async"
      draggable="false"
      @error="imgFailed = true"
    />
    <span v-else class="material-symbols-outlined fallback-glyph">
      {{ fallbackMaterialIcon }}
    </span>
  </span>
</template>

<style scoped>
.file-type-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  line-height: 1;
}

.file-type-icon.size-sm {
  width: 20px;
  height: 20px;
}

.file-type-icon.size-md {
  width: 26px;
  height: 26px;
}

.file-type-icon.size-lg {
  width: 48px;
  height: 48px;
}

.file-type-icon.size-xl {
  width: 84px;
  height: 84px;
}

.papirus-img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  user-select: none;
}

.fallback-glyph {
  font-size: inherit;
  line-height: 1;
}
</style>
