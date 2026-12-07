<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { formatBytes } from '@/shared/utils/format-bytes';
import { formatMediaTime } from '../lib/media-format';

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2] as const;

const props = withDefaults(
  defineProps<{
    fileName: string;
    sizeBytes?: number;
    mediaUrl: string;
    error: string | null;
    sharedMode?: boolean;
    downloading?: boolean;
    downloadProgress?: number | null;
    hasPrev?: boolean;
    hasNext?: boolean;
  }>(),
  {
    sizeBytes: 0,
    sharedMode: false,
    downloading: false,
    downloadProgress: null,
    hasPrev: false,
    hasNext: false,
  },
);

const emit = defineEmits<{
  close: [];
  download: [];
  'audio-error': [];
  prev: [];
  next: [];
}>();

const audioEl = ref<HTMLAudioElement | null>(null);
const isPlaying = ref(false);
const currentTime = ref(0);
const duration = ref(0);
const volume = ref(1);
const isMuted = ref(false);
const isLooping = ref(false);
const playbackSpeed = ref<number>(1);

const fileExtension = computed(() => {
  const dot = props.fileName.lastIndexOf('.');
  if (dot < 0 || dot === props.fileName.length - 1) return 'ÁUDIO';
  return props.fileName.slice(dot + 1).toUpperCase();
});

const formattedSize = computed(() => (props.sizeBytes > 0 ? formatBytes(props.sizeBytes) : ''));

const volumeIcon = computed(() => {
  if (isMuted.value || volume.value === 0) return 'volume_off';
  return volume.value < 0.5 ? 'volume_down' : 'volume_up';
});

const progressPercent = computed(() => {
  if (!Number.isFinite(duration.value) || duration.value <= 0) return 0;
  return Math.max(0, Math.min(100, (currentTime.value / duration.value) * 100));
});

function resetPlaybackState(): void {
  isPlaying.value = false;
  currentTime.value = 0;
  duration.value = 0;
}

function clearMediaSession(): void {
  if (
    typeof navigator === 'undefined' ||
    !('mediaSession' in navigator) ||
    !navigator.mediaSession
  ) {
    return;
  }
  const session = navigator.mediaSession;
  try {
    session.metadata = null;
  } catch {
    // Ignore read-only MediaSession environments
  }
  for (const action of [
    'play',
    'pause',
    'seekbackward',
    'seekforward',
    'previoustrack',
    'nexttrack',
  ] as const) {
    try {
      session.setActionHandler(action, null);
    } catch {
      // Ignore unsupported actions
    }
  }
}

function syncMediaSession(): void {
  if (!props.mediaUrl || props.error) {
    clearMediaSession();
    return;
  }
  if (
    typeof navigator === 'undefined' ||
    !('mediaSession' in navigator) ||
    !navigator.mediaSession
  ) {
    return;
  }
  const session = navigator.mediaSession;
  try {
    if (typeof MediaMetadata === 'function') {
      session.metadata = new MediaMetadata({
        title: props.fileName,
        artist: 'Nanika',
      });
    }
  } catch {
    // Ignore unsupported MediaMetadata
  }
  const safeSet = (
    action: Parameters<typeof session.setActionHandler>[0],
    handler: Parameters<typeof session.setActionHandler>[1],
  ) => {
    try {
      session.setActionHandler(action, handler);
    } catch {
      // Ignore unsupported action
    }
  };
  safeSet('play', () => {
    void audioEl.value?.play()?.catch(() => undefined);
  });
  safeSet('pause', () => {
    audioEl.value?.pause();
  });
  safeSet('seekbackward', (details) => {
    skip(-(details?.seekOffset ?? 5));
  });
  safeSet('seekforward', (details) => {
    skip(details?.seekOffset ?? 5);
  });
  safeSet('previoustrack', props.hasPrev ? () => emit('prev') : null);
  safeSet('nexttrack', props.hasNext ? () => emit('next') : null);
}

watch(
  () => [props.mediaUrl, props.fileName, props.error, props.hasPrev, props.hasNext] as const,
  ([url, , err]) => {
    if (!url) resetPlaybackState();
    if (!url || err) {
      clearMediaSession();
      return;
    }
    syncMediaSession();
  },
  { immediate: true },
);

function syncFromElement(): void {
  const el = audioEl.value;
  if (!el) return;
  if (Number.isFinite(el.duration) && el.duration >= 0) {
    duration.value = el.duration;
  }
  if (Number.isFinite(el.currentTime) && el.currentTime >= 0) {
    currentTime.value = el.currentTime;
  }
  el.playbackRate = playbackSpeed.value;
  el.loop = isLooping.value;
  isPlaying.value = !el.paused && !el.ended;
}

function togglePlay(): void {
  const el = audioEl.value;
  if (!el || !props.mediaUrl) return;
  if (el.paused || el.ended) {
    const maybePromise = el.play?.();
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => undefined);
    }
    isPlaying.value = true;
  } else {
    el.pause();
    isPlaying.value = false;
  }
}

function seekTo(seconds: number): void {
  const el = audioEl.value;
  if (!el) return;
  const maxDuration = Number.isFinite(duration.value) && duration.value > 0 ? duration.value : 0;
  const clamped = Math.max(0, Math.min(maxDuration, seconds));
  el.currentTime = clamped;
  currentTime.value = clamped;
}

function skip(deltaSeconds: number): void {
  seekTo(currentTime.value + deltaSeconds);
}

function onSeekInput(event: Event): void {
  const target = event.target as HTMLInputElement;
  seekTo(Number(target.value));
}

function setVolume(nextVolume: number): void {
  const clamped = Math.max(0, Math.min(1, nextVolume));
  volume.value = clamped;
  isMuted.value = clamped === 0;
  if (audioEl.value) {
    audioEl.value.volume = clamped;
    audioEl.value.muted = isMuted.value;
  }
}

function onVolumeInput(event: Event): void {
  const target = event.target as HTMLInputElement;
  setVolume(Number(target.value));
}

function toggleMute(): void {
  const nextMuted = !isMuted.value;
  isMuted.value = nextMuted;
  if (!nextMuted && volume.value === 0) {
    volume.value = 1;
  }
  if (audioEl.value) {
    audioEl.value.volume = volume.value;
    audioEl.value.muted = nextMuted;
  }
}

function cycleSpeed(): void {
  const idx = SPEED_OPTIONS.indexOf(playbackSpeed.value as (typeof SPEED_OPTIONS)[number]);
  const next = SPEED_OPTIONS[(idx + 1) % SPEED_OPTIONS.length] ?? 1;
  playbackSpeed.value = next;
  if (audioEl.value) {
    audioEl.value.playbackRate = next;
  }
}

function toggleLoop(): void {
  isLooping.value = !isLooping.value;
  if (audioEl.value) {
    audioEl.value.loop = isLooping.value;
  }
}

function onElementVolumeChange(): void {
  const el = audioEl.value;
  if (!el) return;
  volume.value = el.volume;
  isMuted.value = el.muted || el.volume === 0;
}

function onKeydown(event: KeyboardEvent): void {
  if (!props.mediaUrl || props.error || event.defaultPrevented) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const target = event.target as HTMLElement | null;
  const tag = target?.tagName?.toLowerCase();
  if (tag === 'input' && (target as HTMLInputElement).type !== 'range') return;
  if (tag === 'textarea' || tag === 'select') return;
  if (event.key === ' ' && target instanceof Element && target.closest('button')) return;

  switch (event.key) {
    case ' ':
      event.preventDefault();
      togglePlay();
      break;
    case 'ArrowLeft':
      event.preventDefault();
      skip(-5);
      break;
    case 'ArrowRight':
      event.preventDefault();
      skip(5);
      break;
    case 'm':
    case 'M':
      event.preventDefault();
      toggleMute();
      break;
  }
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown);
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown);
  clearMediaSession();
});
</script>

<template>
  <section class="audio-player-card" aria-label="Reprodutor de áudio" @click.stop>
    <header class="audio-player-header">
      <div class="audio-player-title">
        <span class="material-symbols-outlined">audio_file</span>
        <span :title="fileName">{{ fileName }}</span>
      </div>
      <div class="audio-player-header-meta">
        <span class="audio-meta-badge">{{ fileExtension }}</span>
        <span v-if="formattedSize" class="audio-meta-size">{{ formattedSize }}</span>
        <button
          v-if="!sharedMode"
          class="audio-player-close"
          type="button"
          aria-label="Fechar"
          @click="emit('close')"
        >
          <span class="material-symbols-outlined">close</span>
        </button>
      </div>
    </header>

    <div class="audio-player-body">
      <p v-if="!mediaUrl && !error" class="audio-player-status">
        Carregando e descriptografando...
      </p>

      <template v-else-if="mediaUrl">
        <audio
          ref="audioEl"
          class="audio-native-engine"
          :src="mediaUrl"
          :loop="isLooping"
          @loadedmetadata="syncFromElement"
          @durationchange="syncFromElement"
          @timeupdate="syncFromElement"
          @play="isPlaying = true"
          @pause="isPlaying = false"
          @ended="isPlaying = false"
          @volumechange="onElementVolumeChange"
          @error="emit('audio-error')"
        />

        <div class="audio-custom-controls">
          <div class="audio-seek-row">
            <span class="audio-time-label">{{ formatMediaTime(currentTime) }}</span>
            <div class="audio-seek-track">
              <div class="audio-seek-fill" :style="{ width: `${progressPercent}%` }"></div>
              <input
                class="audio-seek-slider"
                type="range"
                aria-label="Progresso da faixa"
                min="0"
                :max="duration > 0 ? duration : 0"
                step="0.1"
                :value="currentTime"
                @input="onSeekInput"
              />
            </div>
            <span class="audio-time-label">{{ formatMediaTime(duration) }}</span>
          </div>

          <div class="audio-controls-bar">
            <div class="audio-transport-group">
              <button
                v-if="hasPrev"
                type="button"
                class="audio-ctrl-btn"
                title="Faixa anterior"
                aria-label="Faixa anterior"
                @click="emit('prev')"
              >
                <span class="material-symbols-outlined">skip_previous</span>
              </button>
              <button
                type="button"
                class="audio-ctrl-btn"
                title="Voltar 5s (←)"
                aria-label="Voltar 5 segundos"
                @click="skip(-5)"
              >
                <span class="material-symbols-outlined">replay_5</span>
              </button>
              <button
                type="button"
                class="audio-play-btn"
                :title="isPlaying ? 'Pausar (Espaço)' : 'Reproduzir (Espaço)'"
                :aria-label="isPlaying ? 'Pausar' : 'Reproduzir'"
                @click="togglePlay"
              >
                <span class="material-symbols-outlined">{{
                  isPlaying ? 'pause' : 'play_arrow'
                }}</span>
              </button>
              <button
                type="button"
                class="audio-ctrl-btn"
                title="Avançar 5s (→)"
                aria-label="Avançar 5 segundos"
                @click="skip(5)"
              >
                <span class="material-symbols-outlined">forward_5</span>
              </button>
              <button
                v-if="hasNext"
                type="button"
                class="audio-ctrl-btn"
                title="Próxima faixa"
                aria-label="Próxima faixa"
                @click="emit('next')"
              >
                <span class="material-symbols-outlined">skip_next</span>
              </button>
            </div>

            <div class="audio-options-group">
              <div class="audio-volume-group">
                <button
                  type="button"
                  class="audio-ctrl-btn"
                  :title="isMuted ? 'Ativar som (M)' : 'Silenciar (M)'"
                  :aria-label="isMuted ? 'Ativar som' : 'Silenciar'"
                  @click="toggleMute"
                >
                  <span class="material-symbols-outlined">{{ volumeIcon }}</span>
                </button>
                <input
                  class="audio-volume-slider"
                  type="range"
                  aria-label="Volume"
                  min="0"
                  max="1"
                  step="0.05"
                  :value="isMuted ? 0 : volume"
                  @input="onVolumeInput"
                />
              </div>

              <button
                type="button"
                class="audio-chip-btn audio-speed-btn"
                title="Velocidade de reprodução"
                aria-label="Velocidade de reprodução"
                @click="cycleSpeed"
              >
                {{ playbackSpeed }}x
              </button>

              <button
                type="button"
                class="audio-ctrl-btn audio-loop-btn"
                :class="{ active: isLooping }"
                title="Repetir faixa"
                aria-label="Repetir faixa"
                :aria-pressed="isLooping"
                @click="toggleLoop"
              >
                <span class="material-symbols-outlined">repeat</span>
              </button>
            </div>
          </div>
        </div>

        <p v-if="error" class="audio-player-status audio-player-error">{{ error }}</p>
        <button
          v-if="error"
          type="button"
          class="audio-player-download"
          :disabled="downloading"
          @click="emit('download')"
        >
          {{
            downloading
              ? `Baixando${downloadProgress !== null ? ` ${downloadProgress}%` : '...'}`
              : 'Baixar arquivo'
          }}
        </button>
      </template>

      <template v-else-if="error">
        <p class="audio-player-status audio-player-error">{{ error }}</p>
        <button
          type="button"
          class="audio-player-download"
          :disabled="downloading"
          @click="emit('download')"
        >
          {{
            downloading
              ? `Baixando${downloadProgress !== null ? ` ${downloadProgress}%` : '...'}`
              : 'Baixar arquivo'
          }}
        </button>
      </template>
    </div>
  </section>
</template>

<style scoped>
.audio-player-card {
  width: min(600px, calc(100vw - 32px));
  max-width: 100%;
  background: var(--default-workspace-surface);
  border: 1px solid var(--default-workspace-border);
  border-radius: var(--default-workspace-radius);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.35);
  color: var(--default-workspace-text);
  overflow: hidden;
}

.audio-player-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--default-workspace-border);
}

.audio-player-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-weight: 500;
}

.audio-player-title span:last-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.audio-player-header-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.audio-meta-badge {
  padding: 2px 7px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  border: 1px solid var(--default-workspace-border);
  color: var(--default-workspace-muted);
}

.audio-meta-size {
  font-size: 12px;
  color: var(--default-workspace-muted);
  white-space: nowrap;
}

.audio-player-close {
  display: grid;
  place-items: center;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  border-radius: 50%;
  padding: 6px;
}

.audio-player-close:hover {
  background: rgba(127, 127, 127, 0.15);
}

.audio-player-body {
  padding: 22px 20px;
}

.audio-native-engine {
  position: absolute;
  width: 0;
  height: 0;
  opacity: 0;
  pointer-events: none;
}

.audio-custom-controls {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.audio-seek-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.audio-time-label {
  min-width: 38px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--default-workspace-muted);
  text-align: center;
}

.audio-seek-track {
  position: relative;
  flex: 1;
  height: 6px;
  background: rgba(255, 255, 255, 0.16);
  display: flex;
  align-items: center;
}

.audio-seek-fill {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  background: var(--default-accent, #58a6ff);
  pointer-events: none;
}

.audio-seek-slider {
  position: relative;
  width: 100%;
  height: 20px;
  margin: 0;
  background: transparent;
  cursor: pointer;
  accent-color: var(--default-accent, #58a6ff);
}

.audio-controls-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.audio-transport-group,
.audio-options-group,
.audio-volume-group {
  display: flex;
  align-items: center;
  gap: 6px;
}

.audio-ctrl-btn,
.audio-play-btn,
.audio-chip-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid transparent;
  background: transparent;
  color: inherit;
  cursor: pointer;
  font: inherit;
}

.audio-ctrl-btn {
  width: 36px;
  height: 36px;
}

.audio-ctrl-btn:hover,
.audio-chip-btn:hover {
  background: rgba(255, 255, 255, 0.08);
  border-color: var(--default-workspace-border);
}

.audio-ctrl-btn.active {
  color: var(--default-accent, #58a6ff);
  border-color: var(--default-accent, #58a6ff);
}

.audio-play-btn {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background: var(--default-accent, #58a6ff);
  color: #0d1117;
}

.audio-play-btn:hover {
  filter: brightness(1.08);
}

.audio-chip-btn {
  height: 32px;
  padding: 0 10px;
  font-size: 12px;
  font-weight: 600;
  border-color: var(--default-workspace-border);
}

.audio-volume-slider {
  width: 82px;
  cursor: pointer;
  accent-color: var(--default-accent, #58a6ff);
}

.audio-player-status {
  margin: 12px 0 0;
  text-align: center;
  color: var(--default-workspace-muted);
}

.audio-player-status:first-child {
  margin-top: 0;
}

.audio-player-error {
  color: #f28b82;
}

.audio-player-download {
  display: block;
  margin: 14px auto 0;
  padding: 8px 14px;
  border: 1px solid var(--default-workspace-border);
  border-radius: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

@media (max-width: 540px) {
  .audio-player-body {
    padding: 18px 14px;
  }

  .audio-controls-bar {
    justify-content: center;
  }

  .audio-volume-slider {
    width: 64px;
  }

  .audio-meta-size {
    display: none;
  }
}
</style>
