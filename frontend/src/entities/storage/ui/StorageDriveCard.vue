<script setup lang="ts">
import { computed, ref } from 'vue';
import DriveTile from '@/entities/drive-entry/ui/DriveTile.vue';
import type { StorageTarget } from '@/entities/drive-entry/model/drive-state';
import { formatBytes } from '@/shared/utils/format-bytes';
import { isSafeAvatarUrl } from '@/shared/utils/safe-media';

const props = defineProps<{ target: StorageTarget }>();
const emit = defineEmits<{ opened: [target: StorageTarget] }>();

const failedPictureUrl = ref<string | null>(null);
const showPicture = computed(() => {
  const picture = props.target.accountPicture?.trim();
  return isSafeAvatarUrl(picture) && picture !== failedPictureUrl.value;
});
const usedPercent = computed(() => {
  const max = props.target.maxBytes;
  const used = props.target.usedBytes;
  return max && used !== null ? Math.min((used / max) * 100, 100) : 0;
});
const capacityLabel = computed(() => {
  const target = props.target;
  if (target.availableBytes === null || target.maxBytes === null) {
    return 'Espaço disponível desconhecido';
  }
  return `${formatBytes(target.availableBytes)} livre(s) de ${formatBytes(target.maxBytes)}`;
});

function onPictureError(): void {
  failedPictureUrl.value = props.target.accountPicture?.trim() ?? null;
}
</script>

<template>
  <DriveTile
    :label="target.label"
    :icon="target.provider === 'local' ? 'hard_drive' : 'cloud'"
    :disabled="target.status !== 'ready'"
    @open="emit('opened', target)"
  >
    <template v-if="showPicture" #icon>
      <img
        :src="target.accountPicture"
        alt=""
        referrerpolicy="no-referrer"
        decoding="async"
        loading="lazy"
        @error="onPictureError"
      />
    </template>
    <span class="capacity"><span :style="{ width: `${usedPercent}%` }"></span></span>
    <span class="capacity-label">{{ capacityLabel }}</span>
    <span v-if="target.provider === 'google_drive'" class="nanika-usage">
      Nanika: {{ formatBytes(target.nanikaUsedBytes) }}
    </span>
    <span v-if="target.status !== 'ready'" class="unavailable">
      {{ target.status === 'unlinking' ? 'Desvinculando' : 'Indisponível' }}
    </span>
  </DriveTile>
</template>

<style scoped>
img {
  width: 48px;
  height: 48px;
  border-radius: 50%;
  object-fit: cover;
}

.capacity {
  height: 14px;
  overflow: hidden;
  border: 1px solid var(--default-border-strong);
  background: var(--default-surface);
}

.capacity > span {
  display: block;
  height: 100%;
  background: var(--default-accent);
}

.capacity-label,
.nanika-usage,
.unavailable {
  color: var(--default-muted);
  font-size: 12px;
}

.unavailable {
  color: var(--danger-color, #ef5350);
}
</style>
