<script setup lang="ts">
import { useDialogFocus, type DialogOpener } from '@/shared/ui/useDialogFocus';
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
} from 'vue';
import { decryptEntry } from '@/features/file-transfer/model/file-transfer';
import { fileType } from '@/entities/drive-entry/lib/file-list-sort';
import {
  isMp4VideoEntry,
  needsVideoTranscodeFallback,
  previewKind,
  type PreviewKind,
} from '@/entities/drive-entry/lib/preview-kind';
import FileTypeIcon from '@/shared/ui/FileTypeIcon.vue';
import { reportMediaTiming, type MediaView } from '@/shared/lib/observability/browser-telemetry';
import { loadThumbnail, thumbnails } from '@/entities/drive-entry/lib/thumbnail-loader';
import { videoTranscoder } from '@/entities/drive-entry/lib/video-transcoder';
import type { VideoStreamService } from '@/entities/drive-entry/lib/video-stream';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';
import { readMediaBlob } from '@/shared/lib/transfers/bounded-media-response';
import { withDeadlineSignal } from '@/shared/lib/transfers/transfer-limits';
import { formatBytes } from '@/shared/utils/format-bytes';
import { isSafeThumbnailDisplayUrl, sanitizePreviewImageBlob } from '@/shared/utils/safe-media';
import ShareModal from '@/features/file-share/ui/ShareModal.vue';
import { MAX_ARCHIVE_PREVIEW_BYTES } from '../lib/archive-viewer-utils';
import { MAX_TABLE_PREVIEW_BYTES } from '../lib/csv-parser';
import { formatMediaTime } from '../lib/media-format';
import { MAX_PDF_PREVIEW_BYTES } from '../lib/pdf-viewer-utils';
import { MAX_TEXT_PREVIEW_BYTES } from '../lib/text-viewer-utils';
import NoPreviewCard from './NoPreviewCard.vue';

const ArchiveViewerPane = Object.assign(
  defineAsyncComponent(() => import('./ArchiveViewerPane.vue')),
  { name: 'ArchiveViewerPane' },
);
const AudioViewerPane = Object.assign(
  defineAsyncComponent(() => import('./AudioViewerPane.vue')),
  { name: 'AudioViewerPane' },
);
const PdfViewerPane = Object.assign(
  defineAsyncComponent(() => import('./PdfViewerPane.vue')),
  { name: 'PdfViewerPane' },
);
const TableViewerPane = Object.assign(
  defineAsyncComponent(() => import('./TableViewerPane.vue')),
  { name: 'TableViewerPane' },
);
const TextViewerPane = Object.assign(
  defineAsyncComponent(() => import('./TextViewerPane.vue')),
  { name: 'TextViewerPane' },
);

const DOCUMENT_MAX_PREVIEW_BYTES: Partial<Record<NonNullable<PreviewKind>, number>> = {
  text: MAX_TEXT_PREVIEW_BYTES,
  pdf: MAX_PDF_PREVIEW_BYTES,
  table: MAX_TABLE_PREVIEW_BYTES,
  archive: MAX_ARCHIVE_PREVIEW_BYTES,
};

const props = withDefaults(
  defineProps<{
    entry: DriveEntry;
    opener?: DialogOpener | null;
    playlist?: DriveEntry[];
    thumbnailUrl?: string;
    thumbnailStarted?: number;
    sharedMode?: boolean;
    readonlyMode?: boolean;
    retryMutedOnPlaybackBlock?: boolean;
    downloading?: boolean;
    downloadProgress?: number | null;
    externalError?: string | null;
    decryptBlob?: (
      entry: DriveEntry,
      signal: AbortSignal,
      onProgress?: (progress: { loaded: number; total: number }) => void,
    ) => Promise<Blob>;
    attachVideoStream?: (
      videoEl: HTMLVideoElement,
      entry: DriveEntry,
      onError: (error: Error) => void,
      startPlayback: () => void,
    ) => { destroy: () => void } | null;
  }>(),
  {
    playlist: () => [],
    thumbnailUrl: '',
    sharedMode: false,
    readonlyMode: false,
    retryMutedOnPlaybackBlock: false,
    downloading: false,
    downloadProgress: null,
    externalError: null,
    decryptBlob: undefined,
    attachVideoStream: undefined,
  },
);

const emit = defineEmits<{
  close: [];
  download: [entry: DriveEntry];
  change: [entry: DriveEntry];
  'share-status': [entryId: number, active: boolean];
}>();

const kind = computed(() => previewKind(props.entry));
const currentIndex = computed(() => props.playlist.findIndex((item) => item.id === props.entry.id));
const publicPlaintext = computed(
  () => props.entry.pubsharePlaintext === true && !!props.entry.pubshareUrl,
);
const canShare = computed(
  () =>
    !props.sharedMode &&
    !props.readonlyMode &&
    !props.entry.pubsharePlaintext &&
    props.entry.kind === 'file',
);
const icon = computed(() => {
  switch (kind.value) {
    case 'image':
      return 'image';
    case 'video':
      return 'movie';
    case 'audio':
      return 'audio_file';
    case 'pdf':
      return 'picture_as_pdf';
    case 'table':
      return 'table_chart';
    case 'archive':
      return 'folder_zip';
    default:
      return 'description';
  }
});

const headerIconClass = computed(() => {
  switch (kind.value) {
    case 'image':
    case 'video':
      return 'type-image';
    case 'audio':
      return 'type-audio';
    case 'pdf':
      return 'type-pdf';
    case 'table':
      return 'type-table';
    case 'archive':
      return 'type-archive';
    default:
      return 'type-default';
  }
});

const imageUrl = ref('');
const imageLoading = ref(false);
const previewImage = shallowRef<ImageBitmap | null>(null);
const previewEntryId = ref<number | null>(null);
const imageCanvas = ref<HTMLCanvasElement | null>(null);
const mediaUrl = ref('');
const documentBlob = shallowRef<Blob | null>(null);
const videoThumbnail = computed(() => {
  const candidate = props.thumbnailUrl || thumbnails.value[props.entry.id] || '';
  return isSafeThumbnailDisplayUrl(candidate) ? candidate : '';
});
let thumbnailTimingStart: number | null = null;
let playTimingStart: number | null = null;

function mediaView(): MediaView {
  return publicPlaintext.value ? 'pubshare' : props.sharedMode ? 'shared' : 'private';
}

function finishThumbnailTiming(outcome: 'success' | 'error'): void {
  if (thumbnailTimingStart === null) return;
  reportMediaTiming('thumbnail', mediaView(), outcome, thumbnailTimingStart);
  thumbnailTimingStart = null;
}

function finishPlayTiming(outcome: 'success' | 'error', started = playTimingStart): void {
  if (started === null || started !== playTimingStart) return;
  reportMediaTiming('first_frame', mediaView(), outcome, started);
  playTimingStart = null;
}

const error = ref<string | null>(null);
const progress = ref(0);
const zoom = ref(1);
const translateX = ref(0);
const translateY = ref(0);
const swipeOffsetX = ref(0);
const dragging = ref(false);
let suppressBackdropClick = false;
const imageCacheVersion = ref(0);
const outgoingSlideUrl = ref('');
const outgoingSlidePreview = shallowRef<ImageBitmap | null>(null);
const outgoingSlideKind = ref<'image' | 'video' | null>(null);
const slideTransitionDirection = ref<'next' | 'prev' | null>(null);
const slideStartOffsetPx = ref(0);
const prevNeighborCanvas = ref<HTMLCanvasElement | null>(null);
const nextNeighborCanvas = ref<HTMLCanvasElement | null>(null);
const outgoingSlideCanvas = ref<HTMLCanvasElement | null>(null);
let lastReleaseSwipeOffsetX = 0;
let slideTransitionTimer: ReturnType<typeof setTimeout> | null = null;
const shareOpen = ref(false);
const videoSpawned = ref(false);
const videoReady = ref(false);
const videoLoading = ref(false);
let dragStartX = 0;
let dragStartY = 0;
let loadGeneration = 0;

const PREVIEW_MAX_WIDTH = 1920;
const MANDATORY_PREFETCH_DISTANCE = 5;
const PREVIEW_KEEP_DISTANCE = 5;
const MAX_PREFETCH_SOURCE_BYTES = 48 * 1024 * 1024;
const MAX_PREFETCH_CONCURRENCY = 3;
const MAX_PREFETCH_PREVIEW_DISTANCE = 5;
const PREFETCH_RADIUS = 6;

interface CachedImage {
  url: string;
  blob?: Blob;
  preview?: ImageBitmap;
  sizeBytes: number;
}

const imageCache = new Map<number, CachedImage>();
const prefetching = new Map<number, Promise<void>>();
const prefetchingBytes = new Map<number, number>();
const prefetchControllers = new Map<number, AbortController>();
let prefetchGeneration = 0;
let prefetchedForId = -1;
let foregroundController: AbortController | null = null;

function predecodeImageUrl(url: string): void {
  if (typeof Image === 'undefined' || !url) return;
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    void img.decode?.().catch(() => undefined);
  } catch {
    // Ignore decode errors in non-browser environments.
  }
}

function abortPrefetchSession(keepIds?: Set<number>): void {
  if (!keepIds) {
    for (const controller of prefetchControllers.values()) {
      controller.abort();
    }
    prefetchControllers.clear();
    prefetchGeneration += 1;
    prefetching.clear();
    prefetchingBytes.clear();
    return;
  }
  for (const [id, controller] of prefetchControllers) {
    if (keepIds.has(id)) continue;
    controller.abort();
    prefetchControllers.delete(id);
    prefetching.delete(id);
    prefetchingBytes.delete(id);
  }
}

const playerRoot = ref<HTMLElement | null>(null);
useDialogFocus(
  computed(() => (props.sharedMode ? null : playerRoot.value)),
  {
    initialFocus: (dialog) =>
      kind.value === 'audio' ? dialog : dialog.querySelector('.default-close-btn'),
    getOpener: () => props.opener,
  },
);
const videoEl = ref<HTMLVideoElement | null>(null);
const videoSrc = computed(() => mediaUrl.value || undefined);
const transcodeMessage = ref<string | null>(null);
const videoStream = shallowRef<VideoStreamService | null>(null);
let customVideoStreamHandle: { destroy: () => void } | null = null;
let videoStreamLoading: Promise<VideoStreamService> | null = null;
let cachedVideoRawBlob: Blob | null = null;
let videoTranscodeTried = false;
let nativeVideoRetryTried = false;
let videoPlayController: AbortController | null = null;

async function ensureVideoStream(): Promise<VideoStreamService> {
  if (videoStream.value) return videoStream.value;
  if (!videoStreamLoading) {
    videoStreamLoading = import('@/entities/drive-entry/lib/video-stream')
      .then(({ VideoStreamService }) => {
        const instance = new VideoStreamService();
        videoStream.value = instance;
        return instance;
      })
      .finally(() => {
        videoStreamLoading = null;
      });
  }
  return videoStreamLoading;
}
const isPlaying = ref(false);
const videoBuffering = ref(false);
const duration = ref(0);
const currentTime = ref(0);
const bufferedAmount = ref(0);
const volume = ref(1);
const isMuted = ref(false);
const isVolumeHovered = ref(false);
const isSpeedMenuOpen = ref(false);
const playbackSpeed = ref(1);
const showControls = ref(true);
const centerFlashIcon = ref<string | null>(null);
const isFullscreen = ref(false);
let lastFullscreenExit = -Infinity;
const videoRenderedWidth = ref(0);
let controlsTimer: ReturnType<typeof setTimeout> | null = null;
let flashTimer: ReturnType<typeof setTimeout> | null = null;

const progressPercent = computed(() =>
  duration.value > 0 ? (currentTime.value / duration.value) * 100 : 0,
);

const isForegroundLoading = computed(() => {
  if (error.value) return false;
  if (kind.value === 'image') {
    const hasCurrentPreview =
      Boolean(previewImage.value) && previewEntryId.value === props.entry.id;
    return !hasCurrentPreview && (!imageUrl.value || imageLoading.value);
  }
  return false;
});

const loadingText = computed(() => {
  if (kind.value === 'image' && publicPlaintext.value) return 'Carregando imagem...';
  if (kind.value && DOCUMENT_MAX_PREVIEW_BYTES[kind.value] !== undefined && publicPlaintext.value) {
    return 'Carregando arquivo...';
  }
  return 'Carregando e descriptografando...';
});

const imageDisplayUrl = computed(() => {
  void imageCacheVersion.value;
  if (zoom.value > 1) {
    const cached = imageCache.get(props.entry.id);
    if (cached?.preview && cached.url) return cached.url;
  }
  return imageUrl.value;
});

function getEntrySlideDisplayUrl(item: DriveEntry | null | undefined): string {
  void imageCacheVersion.value;
  if (!item) return '';
  const itemKind = previewKind(item);
  if (itemKind === 'image') {
    const cached = imageCache.get(item.id);
    if (cached?.url && isSafeThumbnailDisplayUrl(cached.url)) return cached.url;
    if (item.pubsharePlaintext && item.pubshareUrl && isSafeThumbnailDisplayUrl(item.pubshareUrl)) {
      return item.pubshareUrl;
    }
  }
  const thumb =
    (item.id === props.entry.id && props.thumbnailUrl ? props.thumbnailUrl : '') ||
    thumbnails.value[item.id] ||
    '';
  return isSafeThumbnailDisplayUrl(thumb) ? thumb : '';
}

function getEntrySlidePreview(item: DriveEntry | null | undefined): ImageBitmap | null {
  void imageCacheVersion.value;
  if (!item || previewKind(item) !== 'image') return null;
  return imageCache.get(item.id)?.preview ?? null;
}

const prevNeighborEntry = computed(() =>
  currentIndex.value > 0 ? (props.playlist[currentIndex.value - 1] ?? null) : null,
);
const nextNeighborEntry = computed(() =>
  currentIndex.value >= 0 && currentIndex.value < props.playlist.length - 1
    ? (props.playlist[currentIndex.value + 1] ?? null)
    : null,
);
const prevNeighborPreview = computed(() => getEntrySlidePreview(prevNeighborEntry.value));
const nextNeighborPreview = computed(() => getEntrySlidePreview(nextNeighborEntry.value));
const prevNeighborUrl = computed(() => getEntrySlideDisplayUrl(prevNeighborEntry.value));
const nextNeighborUrl = computed(() => getEntrySlideDisplayUrl(nextNeighborEntry.value));
const prevNeighborIsVideo = computed(() =>
  Boolean(prevNeighborEntry.value && previewKind(prevNeighborEntry.value) === 'video'),
);
const nextNeighborIsVideo = computed(() =>
  Boolean(nextNeighborEntry.value && previewKind(nextNeighborEntry.value) === 'video'),
);

function formatTime(value: number): string {
  return formatMediaTime(value);
}

function formatDuration(value: number): string {
  return formatTime(value);
}

function getVolumeIcon(): string {
  if (isMuted.value || volume.value === 0) return 'volume_off';
  return volume.value < 0.5 ? 'volume_down' : 'volume_up';
}

function flash(icon: string): void {
  centerFlashIcon.value = icon;
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    centerFlashIcon.value = null;
    flashTimer = null;
  }, 500);
}

function scheduleHideControls(): void {
  if (controlsTimer) clearTimeout(controlsTimer);
  controlsTimer = setTimeout(() => {
    if (isPlaying.value) showControls.value = false;
  }, 2500);
}

function onPlayerMouseMove(): void {
  showControls.value = true;
  scheduleHideControls();
}

function onBackdropClick(): void {
  if (suppressBackdropClick) {
    suppressBackdropClick = false;
    return;
  }
  if (window.getSelection()?.toString()) return;
  if (props.sharedMode) return;
  // In the default theme an active video is closed back to its thumbnail by
  // the X button; image/audio previews still close by clicking outside.
  if (kind.value === 'video' && (videoSpawned.value || videoReady.value)) return;
  emit('close');
}

function onVideoClick(event?: MouseEvent): void {
  const video = videoEl.value;
  if (
    event &&
    video &&
    video.videoWidth > 0 &&
    video.videoHeight > 0 &&
    video.clientWidth > 0 &&
    video.clientHeight > 0
  ) {
    const rect = video.getBoundingClientRect();
    const scale = Math.min(
      video.clientWidth / video.videoWidth,
      video.clientHeight / video.videoHeight,
    );
    const emptyX = (video.clientWidth - video.videoWidth * scale) / 2;
    const emptyY = (video.clientHeight - video.videoHeight * scale) / 2;
    const clickX = event.clientX - rect.left;
    const clickY = event.clientY - rect.top;
    if (
      clickX < emptyX - 4 ||
      clickX > video.clientWidth - emptyX + 4 ||
      clickY < emptyY - 4 ||
      clickY > video.clientHeight - emptyY + 4
    ) {
      return;
    }
  }
  togglePlay();
}

function togglePlay(): void {
  const video = videoEl.value;
  if (!video) return;
  const atEnd =
    video.ended ||
    (Number.isFinite(video.duration) && video.duration > 0 && video.currentTime >= video.duration);
  if (atEnd || video.paused) {
    if (atEnd) {
      const seekable = video.seekable;
      video.currentTime = seekable.length > 0 ? seekable.start(0) : 0;
      currentTime.value = video.currentTime;
    }
    const signal = videoPlayController?.signal;
    if (signal) void startVideoPlayback(video, signal);
    flash('play_arrow');
  } else {
    video.pause();
    flash('pause');
  }
}

function onTimeUpdate(): void {
  if (!videoEl.value) return;
  currentTime.value = videoEl.value.currentTime;
}

function onLoadedMetadata(): void {
  const video = videoEl.value;
  if (!video) return;
  duration.value = Number.isFinite(video.duration) ? video.duration : 0;
  videoRenderedWidth.value = video.clientWidth;
}

function onVideoLoadedData(): void {
  videoLoading.value = false;
  videoReady.value = true;
  const video = videoEl.value;
  const started = playTimingStart;
  if (started === null) return;
  if (video && typeof video.requestVideoFrameCallback === 'function') {
    video.requestVideoFrameCallback(() => finishPlayTiming('success', started));
  } else {
    finishPlayTiming('success', started);
  }
}

function updateBuffer(): void {
  const video = videoEl.value;
  if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
  const buffered = video.buffered;
  let end = 0;
  for (let index = 0; index < buffered.length; index += 1) {
    if (buffered.start(index) <= video.currentTime + 0.5) end = buffered.end(index);
  }
  bufferedAmount.value = (end / video.duration) * 100;
}

function onSeek(event: Event): void {
  const video = videoEl.value;
  if (!video) return;
  video.currentTime = Number((event.target as HTMLInputElement).value);
  currentTime.value = video.currentTime;
}

function onVolumeInput(event: Event): void {
  const video = videoEl.value;
  if (!video) return;
  volume.value = Number((event.target as HTMLInputElement).value);
  video.volume = volume.value;
  video.muted = volume.value === 0;
  isMuted.value = video.muted;
}

function toggleMute(): void {
  const video = videoEl.value;
  if (!video) return;
  video.muted = !video.muted;
  isMuted.value = video.muted;
}

function setSpeed(speed: number): void {
  playbackSpeed.value = speed;
  if (videoEl.value) videoEl.value.playbackRate = speed;
  isSpeedMenuOpen.value = false;
}

function togglePiP(): void {
  const video = videoEl.value;
  if (!video) return;
  if (document.pictureInPictureElement) {
    void document.exitPictureInPicture();
  } else if (document.pictureInPictureEnabled) {
    void video.requestPictureInPicture();
  }
}

function onFullscreenChange(): void {
  const root = playerRoot.value;
  const fullscreen = Boolean(
    document.fullscreenElement && root && document.fullscreenElement === root,
  );
  if (isFullscreen.value && !fullscreen) {
    lastFullscreenExit = performance.now();
    showControls.value = true;
    scheduleHideControls();
  }
  isFullscreen.value = fullscreen;
}

function exitPictureInPictureIfActive(): void {
  const video = videoEl.value;
  if (
    typeof document !== 'undefined' &&
    document.pictureInPictureElement &&
    (!video || document.pictureInPictureElement === video)
  ) {
    void document.exitPictureInPicture?.().catch(() => undefined);
  }
}

function toggleFullscreen(): void {
  if (document.fullscreenElement) {
    void document.exitFullscreen?.().catch(() => undefined);
    return;
  }
  void playerRoot.value?.requestFullscreen?.().catch(() => undefined);
}

function resetVideoState(): void {
  videoBuffering.value = false;
  videoReady.value = false;
  isPlaying.value = false;
  currentTime.value = 0;
  duration.value = 0;
  bufferedAmount.value = 0;
  videoRenderedWidth.value = 0;
  isSpeedMenuOpen.value = false;
  playbackSpeed.value = 1;
  showControls.value = true;
}

function onVideoPlay(): void {
  isPlaying.value = true;
  scheduleHideControls();
}

function onVideoPause(): void {
  videoBuffering.value = false;
  isPlaying.value = false;
  showControls.value = true;
}

function onVideoWaiting(): void {
  videoBuffering.value = Boolean(videoEl.value && !videoEl.value.paused);
}

function onVideoPlaying(): void {
  if (!videoReady.value) onVideoLoadedData();
  videoBuffering.value = false;
}

function onWindowResize(): void {
  if (videoEl.value) videoRenderedWidth.value = videoEl.value.clientWidth;
  onFullscreenChange();
}

function resetView(): void {
  zoom.value = 1;
  translateX.value = 0;
  translateY.value = 0;
  swipeOffsetX.value = 0;
}

function releaseMediaUrl(): void {
  if (mediaUrl.value && mediaUrl.value.startsWith('blob:')) {
    URL.revokeObjectURL(mediaUrl.value);
  }
  mediaUrl.value = '';
  documentBlob.value = null;
}

function setCachedImage(fileId: number, entry: CachedImage): void {
  const previous = imageCache.get(fileId);
  if (previous && previous !== entry) {
    if (previous.url && previous.url !== entry.url) URL.revokeObjectURL(previous.url);
    if (previous.preview && previous.preview !== entry.preview) previous.preview.close();
  }
  imageCache.set(fileId, entry);
  imageCacheVersion.value += 1;
}

function releaseImageCache(): void {
  foregroundController?.abort();
  foregroundController = null;
  abortPrefetchSession();
  for (const cached of imageCache.values()) {
    if (cached.url) URL.revokeObjectURL(cached.url);
    cached.preview?.close();
  }
  imageCache.clear();
  imageCacheVersion.value += 1;
  previewImage.value = null;
  previewEntryId.value = null;
}

function decodedBitmapBytes(bitmap: ImageBitmap | undefined): number {
  if (!bitmap) return 0;
  const width = Number(bitmap.width) || 0;
  const height = Number(bitmap.height) || 0;
  return width > 0 && height > 0 ? width * height * 4 : 0;
}

function cachedEntryMemoryBytes(cached: CachedImage): number {
  const sourceBytes = Math.max(0, cached.sizeBytes);
  const bitmapBytes = decodedBitmapBytes(cached.preview);
  if ((cached.url || cached.blob) && bitmapBytes > 0) {
    return sourceBytes + bitmapBytes;
  }
  return Math.max(sourceBytes, bitmapBytes);
}

function pruneImageCache(): void {
  const current = props.entry;
  const index = currentIndex.value;
  const cachedCandidates = [...imageCache.entries()]
    .filter(([id]) => id !== current.id)
    .map(([id, cached]) => {
      const candidateIndex = props.playlist.findIndex((entry) => entry.id === id);
      return {
        id,
        cached,
        distance: candidateIndex < 0 ? Number.MAX_SAFE_INTEGER : Math.abs(candidateIndex - index),
      };
    })
    .sort((left, right) => left.distance - right.distance);

  const keep = new Set<number>([current.id]);
  let retained = 0;
  if (index >= 0) {
    for (let offset = 1; offset <= PREFETCH_RADIUS; offset++) {
      for (const candidateIndex of [index + offset, index - offset]) {
        if (candidateIndex < 0 || candidateIndex >= props.playlist.length) continue;
        const entry = props.playlist[candidateIndex];
        if (!entry || previewKind(entry) !== 'image') continue;
        const cached = imageCache.get(entry.id);
        const itemBytes = cached ? cachedEntryMemoryBytes(cached) : Math.max(0, entry.sizeBytes);
        if (offset > MANDATORY_PREFETCH_DISTANCE && itemBytes <= 0) continue;
        if (itemBytes > MAX_PREFETCH_SOURCE_BYTES) continue;
        if (retained + itemBytes > MAX_PREFETCH_SOURCE_BYTES) continue;
        retained += itemBytes;
        if (cached) {
          keep.add(entry.id);
        }
      }
    }
  } else {
    for (const { id, cached, distance } of cachedCandidates) {
      const itemBytes = cachedEntryMemoryBytes(cached);
      if (distance > MANDATORY_PREFETCH_DISTANCE && itemBytes <= 0) continue;
      if (itemBytes > MAX_PREFETCH_SOURCE_BYTES) continue;
      if (retained + itemBytes > MAX_PREFETCH_SOURCE_BYTES) continue;
      keep.add(id);
      retained += itemBytes;
    }
  }
  let mutated = false;
  for (const [id, cached] of imageCache) {
    if (keep.has(id)) continue;
    if (cached.url) URL.revokeObjectURL(cached.url);
    cached.preview?.close();
    imageCache.delete(id);
    mutated = true;
  }
  // Avoid holding both full-resolution blobs and downscaled ImageBitmaps for neighbors,
  // and evict far bitmaps beyond PREVIEW_KEEP_DISTANCE or when decoded bitmap memory exceeds budget.
  let retainedBitmapBytes = 0;
  for (const { id, cached, distance } of cachedCandidates) {
    if (!keep.has(id) || !cached.preview) continue;
    const bmpBytes = decodedBitmapBytes(cached.preview);
    if (
      distance > PREVIEW_KEEP_DISTANCE ||
      retainedBitmapBytes + bmpBytes > MAX_PREFETCH_SOURCE_BYTES
    ) {
      cached.preview.close();
      cached.preview = undefined;
      if (!cached.url) {
        imageCache.delete(id);
      }
      mutated = true;
      continue;
    }
    retainedBitmapBytes += bmpBytes;
    if (cached.blob || cached.url) {
      if (cached.url) {
        URL.revokeObjectURL(cached.url);
        cached.url = '';
      }
      cached.blob = undefined;
      mutated = true;
    }
  }
  if (mutated) imageCacheVersion.value += 1;
}

function speculativeBytes(): number {
  let bytes = 0;
  for (const [id, cached] of imageCache) {
    if (id !== props.entry.id) bytes += cachedEntryMemoryBytes(cached);
  }
  for (const [id, bytesInFlight] of prefetchingBytes) {
    if (id !== props.entry.id) bytes += bytesInFlight;
  }
  return bytes;
}

async function createPreview(
  blob: Blob,
  mimeType: string | null | undefined,
): Promise<ImageBitmap> {
  const type = mimeType || blob.type;
  if (/^image\/(gif|apng|svg\+xml)$/i.test(type)) {
    throw new Error('PREVIEW_UNSUPPORTED');
  }
  return createImageBitmap(blob, {
    resizeWidth: PREVIEW_MAX_WIDTH,
    resizeQuality: 'low',
  });
}

async function decryptOrFetchEntryBlob(
  entry: DriveEntry,
  signal: AbortSignal,
  onProgress?: (progress: { loaded: number; total: number }) => void,
): Promise<Blob> {
  if (props.decryptBlob) {
    return props.decryptBlob(entry, signal, onProgress);
  }
  return decryptEntry(entry, onProgress, { signal });
}

async function fetchImageBlob(
  entry: DriveEntry,
  signal: AbortSignal,
  onProgress?: (progress: { loaded: number; total: number }) => void,
): Promise<Blob> {
  const isImage = previewKind(entry) === 'image';
  if (entry.pubsharePlaintext && entry.pubshareUrl) {
    const response = await fetch(entry.pubshareUrl, {
      credentials: 'include',
      redirect: 'error',
      signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const rawBlob = await response.blob();
    const blob = isImage
      ? sanitizePreviewImageBlob(rawBlob, entry.decryptedName ?? entry.encryptedName)
      : rawBlob;
    onProgress?.({ loaded: blob.size, total: blob.size });
    return blob;
  }
  const decrypted = await decryptOrFetchEntryBlob(entry, signal, onProgress);
  return isImage
    ? sanitizePreviewImageBlob(decrypted, entry.decryptedName ?? entry.encryptedName)
    : decrypted;
}

async function prefetchImage(
  file: DriveEntry,
  generation: number,
  preview: boolean,
  controller: AbortController,
  existing?: CachedImage,
): Promise<void> {
  if (prefetching.has(file.id) || controller.signal.aborted) return;
  if (existing?.preview) return;
  if (!existing && imageCache.has(file.id)) return;
  const promise: Promise<void> = (async () => {
    try {
      if (existing) {
        if (!preview || !existing.blob) return;
        const bitmap = await createPreview(existing.blob, file.mimeType);
        if (
          generation !== prefetchGeneration ||
          controller.signal.aborted ||
          imageCache.get(file.id) !== existing
        ) {
          bitmap.close();
          return;
        }
        if (existing.preview) {
          bitmap.close();
          return;
        }
        existing.preview = bitmap;
        existing.blob = undefined;
        if (file.id !== props.entry.id && existing.url) {
          URL.revokeObjectURL(existing.url);
          existing.url = '';
        }
        imageCacheVersion.value += 1;
        return;
      }
      const blob = await fetchImageBlob(file, controller.signal);
      if (generation !== prefetchGeneration || controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const cachedEntry: CachedImage = {
        url,
        blob,
        sizeBytes: file.sizeBytes,
      };
      setCachedImage(file.id, cachedEntry);
      if (preview) {
        try {
          const bitmap = await createPreview(blob, file.mimeType);
          if (
            generation !== prefetchGeneration ||
            controller.signal.aborted ||
            imageCache.get(file.id) !== cachedEntry
          ) {
            bitmap.close();
            return;
          }
          cachedEntry.preview = bitmap;
          cachedEntry.blob = undefined;
          if (file.id !== props.entry.id && cachedEntry.url) {
            URL.revokeObjectURL(cachedEntry.url);
            cachedEntry.url = '';
          }
          pruneImageCache();
          imageCacheVersion.value += 1;
        } catch {
          predecodeImageUrl(url);
        }
      } else {
        predecodeImageUrl(url);
      }
    } catch {
      // Prefetch failures are silent; the foreground load will surface them.
    }
  })();
  prefetchControllers.set(file.id, controller);
  prefetching.set(file.id, promise);
  prefetchingBytes.set(file.id, existing ? 0 : file.sizeBytes);
  try {
    await promise;
  } finally {
    if (prefetching.get(file.id) === promise) {
      prefetching.delete(file.id);
      prefetchingBytes.delete(file.id);
      prefetchControllers.delete(file.id);
    }
  }
}

function onImageLoad(): void {
  if (kind.value !== 'image') return;
  const wasLoading = imageLoading.value;
  imageLoading.value = false;
  progress.value = 0;
  if (wasLoading) ensurePrefetch();
}

function onImageError(): void {
  if (kind.value !== 'image') return;
  const cached = imageCache.get(props.entry.id);
  if (cached) {
    URL.revokeObjectURL(cached.url);
    cached.preview?.close();
    imageCache.delete(props.entry.id);
  }
  imageLoading.value = false;
  if (!error.value) error.value = 'Falha ao carregar a imagem.';
}

function prefetchAdjacentImages(): void {
  const currentKind = previewKind(props.entry);
  if (currentKind !== 'image' && currentKind !== 'video') return;
  const index = currentIndex.value;
  if (index === -1) return;
  pruneImageCache();
  const windowIds = new Set<number>([props.entry.id]);
  for (let offset = 1; offset <= PREFETCH_RADIUS; offset++) {
    for (const candidateIndex of [index + offset, index - offset]) {
      const candidate = props.playlist[candidateIndex];
      if (candidate) windowIds.add(candidate.id);
    }
  }
  abortPrefetchSession(windowIds);
  const generation = prefetchGeneration;
  const ordered: Array<{ file: DriveEntry; distance: number; cached?: CachedImage }> = [];
  for (let offset = 1; offset <= PREFETCH_RADIUS; offset++) {
    for (const candidateIndex of [index + offset, index - offset]) {
      if (candidateIndex < 0 || candidateIndex >= props.playlist.length) continue;
      const file = props.playlist[candidateIndex];
      if (!file) continue;
      const fileKind = previewKind(file);
      if (offset <= MANDATORY_PREFETCH_DISTANCE && fileKind === 'video') {
        if (!props.readonlyMode) void loadThumbnail(file);
        continue;
      }
      if (fileKind !== 'image') continue;
      const cached = imageCache.get(file.id);
      if (cached?.preview || prefetching.has(file.id)) continue;
      if (cached && offset > MAX_PREFETCH_PREVIEW_DISTANCE) continue;
      ordered.push({ file, distance: offset, cached });
    }
  }
  let reserved = speculativeBytes();
  const selected: Array<{ file: DriveEntry; distance: number; cached?: CachedImage }> = [];
  for (const candidate of ordered) {
    if (candidate.cached) {
      selected.push(candidate);
      continue;
    }
    const sourceBytes = Math.max(0, candidate.file.sizeBytes);
    if (candidate.distance > MANDATORY_PREFETCH_DISTANCE && sourceBytes <= 0) {
      continue;
    }
    if (
      sourceBytes > MAX_PREFETCH_SOURCE_BYTES ||
      reserved + sourceBytes > MAX_PREFETCH_SOURCE_BYTES
    ) {
      if (candidate.distance <= MANDATORY_PREFETCH_DISTANCE) {
        void loadThumbnail(candidate.file);
      }
      continue;
    }
    reserved += sourceBytes;
    selected.push(candidate);
  }
  void (async () => {
    for (let start = 0; start < selected.length; start += MAX_PREFETCH_CONCURRENCY) {
      if (generation !== prefetchGeneration) return;
      const batch = selected.slice(start, start + MAX_PREFETCH_CONCURRENCY);
      await Promise.all(
        batch.map(({ file, distance, cached }) => {
          const itemController = new AbortController();
          return prefetchImage(
            file,
            generation,
            distance <= MAX_PREFETCH_PREVIEW_DISTANCE,
            itemController,
            cached,
          );
        }),
      );
    }
  })();
}

function ensurePrefetch(): void {
  if (prefetchedForId === props.entry.id) return;
  prefetchedForId = props.entry.id;
  prefetchAdjacentImages();
}

function drawBitmapToCanvas(bitmap: ImageBitmap | null, canvas: HTMLCanvasElement | null): void {
  if (!bitmap || !canvas) return;
  if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
  if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
  const context = canvas.getContext('2d');
  if (!context) return;
  try {
    context.drawImage(bitmap, 0, 0);
  } catch {
    // The bitmap can be evicted while an older image is still fading out.
  }
}

function renderPreviewCanvas(): void {
  const bitmap = previewImage.value;
  const canvas = imageCanvas.value;
  if (!bitmap || !canvas) return;
  drawBitmapToCanvas(bitmap, canvas);
  imageLoading.value = false;
}

watch(
  [previewImage, imageCanvas],
  () => {
    renderPreviewCanvas();
  },
  { flush: 'post' },
);

watch(
  [prevNeighborPreview, prevNeighborCanvas],
  ([bitmap, canvas]) => {
    drawBitmapToCanvas(bitmap, canvas);
  },
  { flush: 'post' },
);

watch(
  [nextNeighborPreview, nextNeighborCanvas],
  ([bitmap, canvas]) => {
    drawBitmapToCanvas(bitmap, canvas);
  },
  { flush: 'post' },
);

watch(
  [outgoingSlidePreview, outgoingSlideCanvas],
  ([bitmap, canvas]) => {
    drawBitmapToCanvas(bitmap, canvas);
  },
  { flush: 'post' },
);

watch(zoom, (value) => {
  if (value > 1) return;
  const cached = imageCache.get(props.entry.id);
  if (!cached?.preview) return;
  previewImage.value = cached.preview;
  previewEntryId.value = props.entry.id;
  imageUrl.value = '';
  imageLoading.value = false;
  renderPreviewCanvas();
  void nextTick(renderPreviewCanvas);
});

function showCachedImage(cached: CachedImage): void {
  if (cached.preview) {
    previewImage.value = cached.preview;
    previewEntryId.value = props.entry.id;
    imageUrl.value = '';
    imageLoading.value = false;
    renderPreviewCanvas();
    void nextTick(renderPreviewCanvas);
    return;
  }
  previewImage.value = null;
  previewEntryId.value = null;
  imageUrl.value = cached.url;
  imageLoading.value = false;
}

function upgradePreview(entry: DriveEntry, cached: CachedImage): void {
  if (cached.preview || !cached.blob) return;
  void createPreview(cached.blob, entry.mimeType)
    .then((bitmap) => {
      if (imageCache.get(entry.id) !== cached) {
        bitmap.close();
        return;
      }
      if (cached.preview) {
        bitmap.close();
        return;
      }
      cached.preview = bitmap;
      cached.blob = undefined;
      imageCacheVersion.value += 1;
      if (props.entry.id !== entry.id) return;
      if (zoom.value <= 1) {
        previewImage.value = bitmap;
        previewEntryId.value = entry.id;
        imageUrl.value = '';
        imageLoading.value = false;
        void nextTick(renderPreviewCanvas);
      }
      ensurePrefetch();
    })
    .catch(() => undefined);
}

async function load(entry: DriveEntry): Promise<void> {
  const generation = ++loadGeneration;
  const entryKind = previewKind(entry);
  thumbnailTimingStart =
    entryKind === 'video' ? (props.thumbnailStarted ?? performance.now()) : null;
  playTimingStart = null;
  foregroundController?.abort();
  foregroundController = null;
  videoPlayController?.abort();
  videoPlayController = null;
  prefetchedForId = -1;
  cachedVideoRawBlob = null;
  videoTranscodeTried = false;
  transcodeMessage.value = null;
  videoStream.value?.destroyStream();
  customVideoStreamHandle?.destroy();
  customVideoStreamHandle = null;
  releaseMediaUrl();
  if (entryKind !== 'image') {
    if (entryKind !== 'video') {
      releaseImageCache();
    }
    imageUrl.value = '';
    previewImage.value = null;
    previewEntryId.value = null;
  }
  imageLoading.value = entryKind === 'image';
  error.value = null;
  progress.value = 0;
  resetView();
  resetVideoState();
  videoSpawned.value = false;
  videoReady.value = false;
  videoLoading.value = false;

  if (publicPlaintext.value && entry.pubshareUrl) {
    if (entryKind === 'audio') {
      mediaUrl.value = entry.pubshareUrl;
      return;
    }
    if (entryKind === 'video') {
      ensurePrefetch();
      return;
    }
  }

  if (entryKind === 'image') {
    const cached = imageCache.get(entry.id);
    if (cached) {
      showCachedImage(cached);
      ensurePrefetch();
      if (!cached.preview) upgradePreview(entry, cached);
      return;
    }
    // If the adjacent-image prefetch is already in flight, reuse it instead of
    // starting a second decryption and invalidating the cache.
    const pending = prefetching.get(entry.id);
    if (pending) {
      await pending;
      if (generation !== loadGeneration) return;
      const prefetched = imageCache.get(entry.id);
      if (prefetched) {
        showCachedImage(prefetched);
        ensurePrefetch();
        if (!prefetched.preview) upgradePreview(entry, prefetched);
        return;
      }
    }
    // Give the foreground image priority over the neighbor prefetch queue.
    abortPrefetchSession();
  }

  if (entryKind === 'video') {
    if (!props.sharedMode && !publicPlaintext.value && !props.readonlyMode) {
      void loadThumbnail(entry, true);
    }
    if (
      isMp4VideoEntry(entry) &&
      !props.attachVideoStream &&
      (!props.sharedMode || typeof MediaSource !== 'undefined')
    ) {
      void ensureVideoStream().catch(() => undefined);
    }
    ensurePrefetch();
    return;
  }
  if (!entryKind) return;

  const docLimit = DOCUMENT_MAX_PREVIEW_BYTES[entryKind];
  if (docLimit !== undefined && entry.sizeBytes > docLimit) {
    error.value = `Arquivo excede o limite de visualização (${formatBytes(docLimit)}).`;
    return;
  }

  const controller = new AbortController();
  foregroundController = controller;
  try {
    const blob = await fetchImageBlob(entry, controller.signal, ({ loaded, total }) => {
      progress.value = total > 0 ? Math.round((loaded / total) * 100) : 0;
    });
    if (generation !== loadGeneration) return;
    if (entryKind === 'image') {
      const url = URL.createObjectURL(blob);
      const cached: CachedImage = { url, blob, sizeBytes: entry.sizeBytes };
      setCachedImage(entry.id, cached);
      previewImage.value = null;
      previewEntryId.value = null;
      imageUrl.value = url;
      imageLoading.value = true;
      // Build a downscaled bitmap in the background so returning to this image
      // (or zooming back out) does not need to decode the full-resolution file.
      upgradePreview(entry, cached);
    } else if (docLimit !== undefined) {
      if (blob.size > docLimit) {
        error.value = `Arquivo excede o limite de visualização (${formatBytes(docLimit)}).`;
        return;
      }
      documentBlob.value = blob;
    } else {
      mediaUrl.value = URL.createObjectURL(blob);
    }
  } catch (cause) {
    if (generation !== loadGeneration) return;
    error.value = cause instanceof Error ? cause.message : 'Falha ao abrir o arquivo.';
  } finally {
    if (foregroundController === controller) foregroundController = null;
  }
}

async function spawnVideoFromBlob(
  blob: Blob,
  generation: number,
  signal: AbortSignal,
  resumeTime = 0,
): Promise<void> {
  if (generation !== loadGeneration || signal.aborted) return;
  releaseMediaUrl();
  mediaUrl.value = URL.createObjectURL(blob);
  videoSpawned.value = true;
  videoReady.value = false;
  await nextTick();
  if (generation !== loadGeneration || signal.aborted || !videoEl.value) return;
  if (resumeTime > 0) videoEl.value.currentTime = resumeTime;
  void startVideoPlayback(videoEl.value, signal);
}

async function transcodeAndSpawnVideo(
  sourceBlob: Blob,
  generation: number,
  signal: AbortSignal,
  resumeTime = 0,
): Promise<void> {
  transcodeMessage.value = 'Convertendo vídeo incompatível...';
  progress.value = 0;
  const sourceName = props.entry.decryptedName || props.entry.encryptedName || 'video';
  const sourceFile = new File([sourceBlob], sourceName, {
    type: sourceBlob.type || props.entry.mimeType || 'application/octet-stream',
  });
  const proxy = await videoTranscoder.transcodeToProxy(
    sourceFile,
    'pure',
    (ratio, message) => {
      if (generation !== loadGeneration || signal.aborted) return;
      transcodeMessage.value = message;
      progress.value = Math.round(ratio * 100);
    },
    signal,
  );
  if (generation !== loadGeneration || signal.aborted) return;
  transcodeMessage.value = null;
  progress.value = 0;
  cachedVideoRawBlob = proxy;
  await spawnVideoFromBlob(proxy, generation, signal, resumeTime);
}

const PUBSHARE_RANGE_CHUNK_BYTES = 4 * 1024 * 1024;
const PUBSHARE_FALLBACK_MAX_BYTES = 64 * 1024 * 1024;

async function fetchPublicPlaintextVideoBlob(
  signal: AbortSignal,
  onProgress?: (progress: { loaded: number; total: number }) => void,
): Promise<Blob> {
  if (!props.entry.pubshareUrl) throw new Error('Vídeo indisponível.');
  const url = props.entry.pubshareUrl;
  const totalSize = props.entry.sizeBytes;
  if (
    !Number.isSafeInteger(totalSize) ||
    totalSize <= 0 ||
    totalSize > PUBSHARE_FALLBACK_MAX_BYTES
  ) {
    throw new Error(
      'Este vídeo excede o limite de prévia alternativa. Baixe o arquivo para assistir.',
    );
  }
  const credentials = props.entry.shareUuid ? ('omit' as const) : ('include' as const);
  const chunks: Blob[] = [];
  for (let start = 0; start < totalSize; start += PUBSHARE_RANGE_CHUNK_BYTES) {
    const end = Math.min(start + PUBSHARE_RANGE_CHUNK_BYTES - 1, totalSize - 1);
    const range = totalSize > PUBSHARE_RANGE_CHUNK_BYTES ? { start, end } : undefined;
    const deadline = withDeadlineSignal(signal, 25_000);
    try {
      const response = await fetch(url, {
        ...(range ? { headers: { Range: `bytes=${start}-${end}` } } : {}),
        credentials,
        redirect: 'error',
        signal: deadline.signal,
      });
      chunks.push(await readMediaBlob(response, end - start + 1, range));
    } finally {
      deadline.cleanup();
    }
    onProgress?.({ loaded: end + 1, total: totalSize });
  }
  return new Blob(chunks, { type: props.entry.mimeType || 'application/octet-stream' });
}

async function playBlobOrTranscodedVideo(generation: number, signal: AbortSignal): Promise<void> {
  try {
    let sourceBlob = cachedVideoRawBlob;
    if (!sourceBlob) {
      transcodeMessage.value = 'Descriptografando vídeo...';
      sourceBlob = await decryptOrFetchEntryBlob(props.entry, signal, ({ loaded, total }) => {
        progress.value = total > 0 ? Math.round((loaded / total) * 100) : 0;
      });
      if (generation !== loadGeneration || signal.aborted) return;
      cachedVideoRawBlob = sourceBlob;
    }
    if (needsVideoTranscodeFallback(props.entry)) {
      videoTranscodeTried = true;
      await transcodeAndSpawnVideo(sourceBlob, generation, signal);
      return;
    }
    transcodeMessage.value = null;
    progress.value = 0;
    await spawnVideoFromBlob(sourceBlob, generation, signal);
  } catch (cause) {
    if (generation !== loadGeneration || signal.aborted) return;
    videoSpawned.value = false;
    videoReady.value = false;
    videoLoading.value = false;
    transcodeMessage.value = null;
    error.value = cause instanceof Error ? cause.message : 'Falha ao abrir o vídeo.';
  }
}

async function startVideoPlayback(video: HTMLVideoElement, signal: AbortSignal): Promise<void> {
  try {
    await video.play();
  } catch (err) {
    if (
      !props.retryMutedOnPlaybackBlock ||
      signal.aborted ||
      video.muted ||
      !(err instanceof DOMException) ||
      err.name !== 'NotAllowedError'
    )
      return;

    video.muted = true;
    isMuted.value = true;
    try {
      await video.play();
    } catch {
      if (!signal.aborted) {
        video.muted = false;
        isMuted.value = false;
      }
    }
  }
}

async function playVideo(): Promise<void> {
  if (suppressBackdropClick) {
    suppressBackdropClick = false;
    return;
  }
  if (kind.value !== 'video' || videoLoading.value) return;
  playTimingStart = performance.now();
  const generation = loadGeneration;
  videoPlayController?.abort();
  videoPlayController = new AbortController();
  const signal = videoPlayController.signal;

  videoLoading.value = true;
  videoBuffering.value = false;
  error.value = null;
  progress.value = 0;
  transcodeMessage.value = null;
  videoTranscodeTried = false;
  nativeVideoRetryTried = false;

  if (publicPlaintext.value && props.entry.pubshareUrl) {
    videoSpawned.value = true;
    videoReady.value = false;
    mediaUrl.value = props.entry.pubshareUrl;
    await nextTick();
    if (generation !== loadGeneration || signal.aborted) return;
    if (videoEl.value) void startVideoPlayback(videoEl.value, signal);
    return;
  }

  if (!isMp4VideoEntry(props.entry) || (props.sharedMode && typeof MediaSource === 'undefined')) {
    await playBlobOrTranscodedVideo(generation, signal);
    return;
  }

  if (props.attachVideoStream) {
    videoSpawned.value = true;
    videoReady.value = false;
    await nextTick();
    if (generation !== loadGeneration || signal.aborted) return;
    const element = videoEl.value;
    if (!element) {
      videoSpawned.value = false;
      videoLoading.value = false;
      return;
    }
    const handle = props.attachVideoStream(
      element,
      props.entry,
      (err) => {
        console.warn('[MediaViewer] Custom video stream failed, falling back to blob:', err);
        customVideoStreamHandle?.destroy();
        customVideoStreamHandle = null;
        if (generation !== loadGeneration || signal.aborted) return;
        videoSpawned.value = false;
        videoReady.value = false;
        videoBuffering.value = false;
        void playBlobOrTranscodedVideo(generation, signal);
      },
      () => {
        if (!signal.aborted) void startVideoPlayback(element, signal);
      },
    );
    if (handle) {
      customVideoStreamHandle = handle;
      return;
    }
    videoSpawned.value = false;
    await playBlobOrTranscodedVideo(generation, signal);
    return;
  }

  let stream: VideoStreamService;
  try {
    stream = await ensureVideoStream();
  } catch (cause) {
    if (generation !== loadGeneration || signal.aborted) return;
    videoSpawned.value = false;
    videoLoading.value = false;
    error.value = cause instanceof Error ? cause.message : 'Falha ao abrir o vídeo.';
    return;
  }
  if (generation !== loadGeneration || signal.aborted) return;
  videoSpawned.value = true;
  videoReady.value = false;
  await nextTick();
  if (generation !== loadGeneration || signal.aborted) return;
  const element = videoEl.value;
  if (!element) {
    videoSpawned.value = false;
    videoLoading.value = false;
    return;
  }
  try {
    await stream.initializeStream(element, props.entry);
    if (generation === loadGeneration && !signal.aborted && videoSpawned.value) {
      void startVideoPlayback(element, signal);
    }
  } catch (cause) {
    if (generation !== loadGeneration || signal.aborted) return;
    videoSpawned.value = false;
    videoReady.value = false;
    videoBuffering.value = false;
    if (cause instanceof ReferenceError && /MediaSource/i.test(cause.message)) {
      videoStream.value?.destroyStream();
      await playBlobOrTranscodedVideo(generation, signal);
      return;
    }
    error.value = cause instanceof Error ? cause.message : 'Falha ao abrir o vídeo.';
    videoLoading.value = false;
  }
}

async function onVideoError(): Promise<void> {
  if (kind.value !== 'video' || !videoSpawned.value) return;
  const generation = loadGeneration;
  const failedVideo = videoEl.value;
  const mediaError = failedVideo?.error;
  const resumeTime = failedVideo?.currentTime ?? 0;
  const nativePubshare = publicPlaintext.value && mediaUrl.value === props.entry.pubshareUrl;
  const networkFailure = mediaError?.code === mediaError?.MEDIA_ERR_NETWORK && mediaError != null;
  videoBuffering.value = false;
  if (nativePubshare && networkFailure && !nativeVideoRetryTried && failedVideo) {
    nativeVideoRetryTried = true;
    videoLoading.value = true;
    videoReady.value = false;
    failedVideo.load();
    if (resumeTime > 0) failedVideo.currentTime = resumeTime;
    void failedVideo.play().catch(() => undefined);
    return;
  }
  videoStream.value?.destroyStream();
  customVideoStreamHandle?.destroy();
  customVideoStreamHandle = null;
  videoLoading.value = false;

  const retryAsNativeBlob =
    nativePubshare &&
    isMp4VideoEntry(props.entry) &&
    (mediaError == null || mediaError.code !== mediaError.MEDIA_ERR_DECODE);
  let previewError = 'Não foi possível reproduzir este vídeo no navegador.';
  if (!networkFailure && !videoTranscodeTried && (nativePubshare || cachedVideoRawBlob !== null)) {
    videoTranscodeTried = !retryAsNativeBlob;
    videoPlayController?.abort();
    const controller = new AbortController();
    videoPlayController = controller;
    const signal = controller.signal;

    videoSpawned.value = false;
    videoReady.value = false;
    videoLoading.value = true;
    error.value = null;
    try {
      if (!cachedVideoRawBlob) transcodeMessage.value = 'Recuperando vídeo...';
      const sourceBlob =
        cachedVideoRawBlob ??
        (await fetchPublicPlaintextVideoBlob(signal, ({ loaded, total }) => {
          progress.value = Math.round((loaded / total) * 100);
        }));
      if (generation !== loadGeneration || signal.aborted) return;
      cachedVideoRawBlob = sourceBlob;
      if (retryAsNativeBlob) {
        transcodeMessage.value = null;
        progress.value = 0;
        await spawnVideoFromBlob(sourceBlob, generation, signal, resumeTime);
      } else {
        await transcodeAndSpawnVideo(sourceBlob, generation, signal, resumeTime);
      }
      return;
    } catch (cause) {
      if (generation !== loadGeneration || signal.aborted) return;
      if (cause instanceof Error) previewError = cause.message;
    }
  }

  releaseMediaUrl();
  videoSpawned.value = false;
  videoReady.value = false;
  videoLoading.value = false;
  transcodeMessage.value = null;
  error.value = previewError;
}

watch(error, (message) => {
  if (message && kind.value === 'video') finishPlayTiming('error');
});

function onAudioError(): void {
  if (kind.value !== 'audio') return;
  if (!error.value) {
    error.value = 'Não foi possível reproduzir este áudio no navegador.';
  }
}

watch(
  () => videoStream.value?.error(),
  (message) => {
    if (!message || kind.value !== 'video') return;
    error.value = message;
    videoSpawned.value = false;
    videoReady.value = false;
    videoLoading.value = false;
    videoBuffering.value = false;
  },
);

function isMobileViewer(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(max-width: 768px)').matches
  );
}

let pushedVideoHistory = false;

watch(videoSpawned, (spawned) => {
  if (typeof window === 'undefined' || typeof window.history?.pushState !== 'function') return;
  if (spawned && !pushedVideoHistory) {
    try {
      window.history.pushState(
        { ...(window.history.state ?? {}), nanikaVideoPlaying: true },
        '',
        window.location.href,
      );
      pushedVideoHistory = true;
    } catch {
      // Ignore history errors in restricted environments.
    }
  } else if (!spawned) {
    pushedVideoHistory = false;
  }
});

function onPopState(): void {
  if (videoSpawned.value) {
    pushedVideoHistory = false;
    exitVideo();
    return;
  }
  if (isMobileViewer()) {
    emit('close');
  }
}

function exitVideo(): void {
  playTimingStart = null;
  videoPlayController?.abort();
  videoPlayController = null;
  exitPictureInPictureIfActive();
  videoStream.value?.destroyStream();
  customVideoStreamHandle?.destroy();
  customVideoStreamHandle = null;
  if (videoEl.value) videoEl.value.pause();
  releaseMediaUrl();
  videoSpawned.value = false;
  videoReady.value = false;
  videoLoading.value = false;
  transcodeMessage.value = null;
  error.value = null;
  resetVideoState();
  showControls.value = true;
}

function onDefaultClose(): void {
  if (kind.value === 'video' && videoSpawned.value) {
    exitVideo();
    return;
  }
  if (!props.sharedMode) {
    emit('close');
  }
}

function onVideoThumbnailClick(event: MouseEvent): void {
  if (suppressBackdropClick) {
    suppressBackdropClick = false;
    return;
  }
  const target = event.target as HTMLElement;
  if (target.tagName === 'IMG') {
    const image = target as HTMLImageElement;
    const rect = image.getBoundingClientRect();
    const naturalWidth = image.naturalWidth;
    const naturalHeight = image.naturalHeight;
    if (naturalWidth && naturalHeight) {
      const scale = Math.min(image.clientWidth / naturalWidth, image.clientHeight / naturalHeight);
      const emptyX = (image.clientWidth - naturalWidth * scale) / 2;
      const emptyY = (image.clientHeight - naturalHeight * scale) / 2;
      const clickX = event.clientX - rect.left;
      const clickY = event.clientY - rect.top;
      if (
        clickX < emptyX - 5 ||
        clickX > image.clientWidth - emptyX + 5 ||
        clickY < emptyY - 5 ||
        clickY > image.clientHeight - emptyY + 5
      ) {
        emit('close');
        return;
      }
    }
  }
  void playVideo();
}

watch(
  () => props.entry,
  (entry, oldEntry) => {
    if (oldEntry && entry.id !== oldEntry.id && props.playlist.length > 1) {
      const oldIdx = props.playlist.findIndex((item) => item.id === oldEntry.id);
      const newIdx = props.playlist.findIndex((item) => item.id === entry.id);
      if (oldIdx !== -1 && newIdx !== -1) {
        const oldKind = previewKind(oldEntry);
        const oldPreview =
          (oldKind === 'image' ? imageCache.get(oldEntry.id)?.preview : null) ??
          (previewEntryId.value === oldEntry.id ? previewImage.value : null);
        const oldUrl =
          getEntrySlideDisplayUrl(oldEntry) ||
          (oldKind === 'video' ? props.thumbnailUrl : imageUrl.value) ||
          '';
        outgoingSlidePreview.value = oldPreview;
        outgoingSlideUrl.value = isSafeThumbnailDisplayUrl(oldUrl) ? oldUrl : '';
        outgoingSlideKind.value = oldKind === 'image' || oldKind === 'video' ? oldKind : null;
        slideTransitionDirection.value = newIdx > oldIdx ? 'next' : 'prev';
        slideStartOffsetPx.value = lastReleaseSwipeOffsetX;
        lastReleaseSwipeOffsetX = 0;
        if (slideTransitionTimer) clearTimeout(slideTransitionTimer);
        slideTransitionTimer = setTimeout(() => {
          outgoingSlidePreview.value = null;
          outgoingSlideUrl.value = '';
          outgoingSlideKind.value = null;
          slideTransitionDirection.value = null;
          slideStartOffsetPx.value = 0;
          slideTransitionTimer = null;
        }, 260);
      }
    }
    void load(entry);
  },
);

function onWheel(event: WheelEvent): void {
  if (kind.value !== 'image') return;
  event.preventDefault();
  const next = Math.min(3, Math.max(0.25, zoom.value + (event.deltaY < 0 ? 0.25 : -0.25)));
  zoom.value = next;
  if (next === 1) {
    translateX.value = 0;
    translateY.value = 0;
  }
}

function zoomIn(): void {
  zoom.value = Math.min(3, zoom.value + 0.25);
}

function zoomOut(): void {
  zoom.value = Math.max(0.25, zoom.value - 0.25);
  if (zoom.value === 1) {
    translateX.value = 0;
    translateY.value = 0;
  }
}

function canSwipeGallery(): boolean {
  return (
    (kind.value === 'image' && zoom.value <= 1) ||
    (kind.value === 'video' && !videoSpawned.value && !videoLoading.value)
  );
}

let mouseSwiping = false;

function onMouseDown(event: MouseEvent): void {
  if (kind.value === 'image' && zoom.value > 1) {
    mouseSwiping = false;
    dragging.value = true;
    dragStartX = event.clientX - translateX.value;
    dragStartY = event.clientY - translateY.value;
    return;
  }
  if (!canSwipeGallery()) return;
  if (!isMobileViewer() || event.button !== 0) return;
  dragging.value = false;
  mouseSwiping = true;
  swipeStartX = event.clientX;
  swipeStartY = event.clientY;
  swipeDeltaX = 0;
  swipeDeltaY = 0;
  swipeOffsetX.value = 0;
}

function onMouseMove(event: MouseEvent): void {
  if (dragging.value) {
    translateX.value = event.clientX - dragStartX;
    translateY.value = event.clientY - dragStartY;
    return;
  }
  if (mouseSwiping && canSwipeGallery()) {
    swipeDeltaX = event.clientX - swipeStartX;
    swipeDeltaY = event.clientY - swipeStartY;
    if (Math.abs(swipeDeltaX) > 6 && Math.abs(swipeDeltaX) > Math.abs(swipeDeltaY)) {
      swipeOffsetX.value = swipeDeltaX;
      suppressBackdropClick = true;
    }
  }
}

function onMouseUp(): void {
  if (mouseSwiping && canSwipeGallery()) {
    const dx = swipeDeltaX;
    const dy = swipeDeltaY;
    mouseSwiping = false;
    swipeDeltaX = 0;
    swipeDeltaY = 0;
    swipeOffsetX.value = 0;
    if (Math.abs(dx) >= 35 && Math.abs(dx) > Math.abs(dy)) {
      lastReleaseSwipeOffsetX = dx;
      suppressBackdropClick = true;
      if (dx < 0) goNext();
      else goPrevious();
    }
  }
  mouseSwiping = false;
  dragging.value = false;
}

let pinchActive = false;
let pinchOccurredInGesture = false;
let pinchStartDistance = 0;
let pinchStartZoom = 1;
let swipingImage = false;
let swipeStartX = 0;
let swipeStartY = 0;
let swipeDeltaX = 0;
let swipeDeltaY = 0;

function touchDistance(t0: Touch, t1: Touch): number {
  return Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
}

function onTouchStart(event: TouchEvent): void {
  if (kind.value === 'image' && event.touches.length === 2) {
    const d = touchDistance(event.touches[0]!, event.touches[1]!);
    if (d > 0) {
      pinchActive = true;
      pinchOccurredInGesture = true;
      suppressBackdropClick = true;
      pinchStartDistance = d;
      pinchStartZoom = zoom.value;
      dragging.value = false;
      swipingImage = false;
      swipeOffsetX.value = 0;
    }
    return;
  }
  if (event.touches.length !== 1) {
    dragging.value = false;
    swipingImage = false;
    swipeOffsetX.value = 0;
    return;
  }
  pinchOccurredInGesture = false;
  const touch = event.touches[0]!;
  if (kind.value === 'image' && zoom.value > 1) {
    swipingImage = false;
    swipeOffsetX.value = 0;
    dragging.value = true;
    dragStartX = touch.clientX - translateX.value;
    dragStartY = touch.clientY - translateY.value;
    return;
  }
  if (!canSwipeGallery()) {
    dragging.value = false;
    pinchActive = false;
    swipingImage = false;
    swipeOffsetX.value = 0;
    return;
  }
  dragging.value = false;
  swipingImage = true;
  swipeStartX = touch.clientX;
  swipeStartY = touch.clientY;
  swipeDeltaX = 0;
  swipeDeltaY = 0;
  swipeOffsetX.value = 0;
}

function onTouchMove(event: TouchEvent): void {
  if (kind.value === 'image' && event.touches.length === 2) {
    if (!pinchActive) {
      const d = touchDistance(event.touches[0]!, event.touches[1]!);
      if (d <= 0) return;
      pinchActive = true;
      pinchOccurredInGesture = true;
      pinchStartDistance = d;
      pinchStartZoom = zoom.value;
      dragging.value = false;
      swipingImage = false;
      swipeOffsetX.value = 0;
    }
    suppressBackdropClick = true;
    if (event.cancelable) event.preventDefault();
    const currentDist = touchDistance(event.touches[0]!, event.touches[1]!);
    const ratio = currentDist / pinchStartDistance;
    const nextZoom = Math.min(3, Math.max(0.25, Math.round(pinchStartZoom * ratio * 100) / 100));
    zoom.value = nextZoom;
    if (nextZoom <= 1) {
      translateX.value = 0;
      translateY.value = 0;
    }
    return;
  }
  if (dragging.value && kind.value === 'image' && zoom.value > 1 && event.touches.length === 1) {
    suppressBackdropClick = true;
    if (event.cancelable) event.preventDefault();
    const touch = event.touches[0]!;
    translateX.value = touch.clientX - dragStartX;
    translateY.value = touch.clientY - dragStartY;
    return;
  }
  if (swipingImage && !pinchOccurredInGesture && canSwipeGallery() && event.touches.length === 1) {
    const touch = event.touches[0]!;
    swipeDeltaX = touch.clientX - swipeStartX;
    swipeDeltaY = touch.clientY - swipeStartY;
    if (Math.abs(swipeDeltaX) > 6 && Math.abs(swipeDeltaX) > Math.abs(swipeDeltaY)) {
      suppressBackdropClick = true;
      swipeOffsetX.value = swipeDeltaX;
      if (event.cancelable) event.preventDefault();
    }
  }
}

function onTouchEnd(event: TouchEvent): void {
  if (event.touches.length < 2) {
    pinchActive = false;
  }
  if (event.touches.length === 1 && kind.value === 'image' && zoom.value > 1) {
    const touch = event.touches[0]!;
    dragging.value = true;
    dragStartX = touch.clientX - translateX.value;
    dragStartY = touch.clientY - translateY.value;
    return;
  }
  if (event.touches.length === 0 && swipingImage && !pinchOccurredInGesture && canSwipeGallery()) {
    const endTouch = event.changedTouches?.[0];
    if (endTouch) {
      swipeDeltaX = endTouch.clientX - swipeStartX;
      swipeDeltaY = endTouch.clientY - swipeStartY;
    }
    const dx = swipeDeltaX;
    const dy = swipeDeltaY;
    swipeOffsetX.value = 0;
    if (Math.abs(dx) >= 35 && Math.abs(dx) > Math.abs(dy)) {
      lastReleaseSwipeOffsetX = dx;
      suppressBackdropClick = true;
      if (dx < 0) goNext();
      else goPrevious();
    }
  }
  if (event.touches.length === 0) {
    dragging.value = false;
    swipingImage = false;
    pinchOccurredInGesture = false;
    swipeDeltaX = 0;
    swipeDeltaY = 0;
    swipeOffsetX.value = 0;
  }
}

function goPrevious(): void {
  if (videoSpawned.value) return;
  const previous = props.playlist[currentIndex.value - 1];
  if (previous) emit('change', previous);
}

function goNext(): void {
  if (videoSpawned.value) return;
  const next = props.playlist[currentIndex.value + 1];
  if (next) emit('change', next);
}

function skip(seconds: number): void {
  const video = videoEl.value;
  if (!video) return;
  const end = Number.isFinite(video.duration) ? video.duration : video.currentTime;
  video.currentTime = Math.max(0, Math.min(end, video.currentTime + seconds));
}

function changeVolume(delta: number): void {
  const video = videoEl.value;
  if (!video) return;
  volume.value = Math.max(0, Math.min(1, video.volume + delta));
  video.volume = volume.value;
  video.muted = volume.value === 0;
  isMuted.value = video.muted;
}

function onKeydown(event: KeyboardEvent): void {
  if (shareOpen.value || event.defaultPrevented) return;
  if (event.key === 'Escape') {
    if (document.fullscreenElement === playerRoot.value && isFullscreen.value) {
      event.preventDefault();
      toggleFullscreen();
      return;
    }
    if (performance.now() - lastFullscreenExit < 200) return;
    if (!videoSpawned.value && props.sharedMode) return;
    event.preventDefault();
    if (videoSpawned.value) exitVideo();
    else emit('close');
    return;
  }
  const target = event.target as HTMLElement | null;
  const targetTag = target?.tagName?.toLowerCase();
  if (
    (event.key === ' ' || event.key === 'Enter') &&
    target instanceof Element &&
    target.closest('button, a[href], select, [role="button"]')
  )
    return;
  if (targetTag === 'input' || targetTag === 'textarea' || targetTag === 'video') {
    if (
      event.key === ' ' &&
      videoSpawned.value &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      (target === videoEl.value || target?.classList.contains('progress-slider'))
    ) {
      event.preventDefault();
      togglePlay();
    }
    return;
  }

  if (event.ctrlKey || event.metaKey || event.altKey) return;

  if (kind.value === 'audio' && mediaUrl.value && !error.value) {
    if (['ArrowLeft', 'ArrowRight', ' ', 'm', 'M'].includes(event.key)) {
      return;
    }
  }
  if (kind.value && DOCUMENT_MAX_PREVIEW_BYTES[kind.value] !== undefined) {
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', ' '].includes(event.key)) {
      return;
    }
  }

  switch (event.key) {
    case 'ArrowLeft':
      event.preventDefault();
      if (videoSpawned.value) skip(-5);
      else goPrevious();
      break;
    case 'ArrowRight':
      event.preventDefault();
      if (videoSpawned.value) skip(5);
      else goNext();
      break;
    case 'ArrowUp':
      event.preventDefault();
      if (videoSpawned.value) changeVolume(0.1);
      break;
    case 'ArrowDown':
      event.preventDefault();
      if (videoSpawned.value) changeVolume(-0.1);
      break;
    case ' ':
    case 'k':
    case 'K':
      if (videoSpawned.value) {
        event.preventDefault();
        togglePlay();
      }
      break;
    case 'f':
    case 'F':
      if (videoSpawned.value) {
        event.preventDefault();
        toggleFullscreen();
      }
      break;
    case 'm':
    case 'M':
      if (videoSpawned.value) {
        event.preventDefault();
        toggleMute();
      }
      break;
    case 'j':
    case 'J':
      if (videoSpawned.value) {
        event.preventDefault();
        skip(-5);
      }
      break;
    case 'l':
    case 'L':
      if (videoSpawned.value) {
        event.preventDefault();
        skip(5);
      }
      break;
  }
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown);
  document.addEventListener('fullscreenchange', onFullscreenChange);
  window.addEventListener('resize', onWindowResize);
  window.addEventListener('popstate', onPopState);
  void load(props.entry);
});

onBeforeUnmount(() => {
  thumbnailTimingStart = null;
  playTimingStart = null;
  foregroundController?.abort();
  foregroundController = null;
  videoPlayController?.abort();
  videoPlayController = null;
  document.removeEventListener('keydown', onKeydown);
  document.removeEventListener('fullscreenchange', onFullscreenChange);
  window.removeEventListener('resize', onWindowResize);
  window.removeEventListener('popstate', onPopState);
  if (controlsTimer) clearTimeout(controlsTimer);
  if (flashTimer) clearTimeout(flashTimer);
  if (slideTransitionTimer) clearTimeout(slideTransitionTimer);
  exitPictureInPictureIfActive();
  videoStream.value?.destroyStream();
  customVideoStreamHandle?.destroy();
  customVideoStreamHandle = null;
  releaseMediaUrl();
  releaseImageCache();
});
</script>

<template>
  <div
    ref="playerRoot"
    :role="sharedMode ? undefined : 'dialog'"
    :aria-modal="sharedMode ? undefined : true"
    :aria-label="sharedMode ? undefined : 'Visualizador de arquivos'"
    :tabindex="sharedMode ? undefined : -1"
    class="player-backdrop default-player"
    :class="{
      'is-image': kind === 'image',
      'is-fullscreen': isFullscreen,
      'hide-cursor': !showControls && isPlaying,
    }"
    @click="onBackdropClick"
    @mousemove="onPlayerMouseMove"
  >
    <div class="player-header-bar" @click.stop>
      <div class="header-left">
        <FileTypeIcon
          class="header-icon"
          :class="headerIconClass"
          :file-type="fileType(entry)"
          :file-name="entry.decryptedName || ''"
          :fallback-material-icon="icon"
          size="md"
        />
        <component
          :is="sharedMode ? 'h1' : 'span'"
          class="file-title"
          :title="entry.decryptedName || entry.encryptedName"
          >{{ entry.decryptedName || entry.encryptedName }}</component
        >
      </div>

      <div class="header-right">
        <span v-if="sharedMode" class="shared-size-badge">{{ formatBytes(entry.sizeBytes) }}</span>
        <button v-if="canShare" class="share-btn" type="button" @click.stop="shareOpen = true">
          <span class="material-symbols-outlined" aria-hidden="true">group</span>
          Compartilhar
        </button>
        <button
          v-else-if="!entry.pubsharePlaintext && !sharedMode && !readonlyMode"
          class="share-btn"
          type="button"
          disabled
          aria-disabled="true"
          title="Compartilhamento público indisponível para Google Drive"
        >
          <span class="material-symbols-outlined" aria-hidden="true">group_off</span>
          Compartilhamento indisponível
        </button>
        <div v-if="playlist.length > 1" class="nav-controls">
          <button
            class="icon-btn"
            type="button"
            :disabled="videoSpawned || currentIndex <= 0"
            aria-label="Arquivo anterior"
            @click="goPrevious"
          >
            <span class="material-symbols-outlined" aria-hidden="true">arrow_back</span>
          </button>
          <button
            class="icon-btn"
            type="button"
            :disabled="videoSpawned || currentIndex < 0 || currentIndex >= playlist.length - 1"
            aria-label="Próximo arquivo"
            @click="goNext"
          >
            <span class="material-symbols-outlined" aria-hidden="true">arrow_forward</span>
          </button>
        </div>
        <button
          v-if="!sharedMode || videoSpawned"
          class="icon-btn default-close-btn"
          type="button"
          :aria-label="kind === 'image' ? 'Fechar visualizador' : 'Fechar player'"
          :title="kind === 'image' ? 'Fechar visualizador' : 'Fechar player'"
          @click="onDefaultClose"
        >
          <span class="material-symbols-outlined">close</span>
        </button>
      </div>
    </div>

    <div class="toolbar-left" @click.stop>
      <button
        class="icon-btn progress-btn"
        :class="{ 'is-downloading': downloading }"
        type="button"
        :disabled="downloading"
        :aria-label="downloading ? 'Baixando arquivo' : 'Baixar'"
        :title="downloading ? 'Baixando arquivo' : 'Baixar Arquivo'"
        @click="emit('download', entry)"
      >
        <span v-if="downloading" class="download-spinner" aria-hidden="true"></span>
        <span v-else class="material-symbols-outlined">download</span>
        <span v-if="downloading && downloadProgress !== null" class="download-progress-pct">
          {{ downloadProgress }}%
        </span>
      </button>
      <template v-if="kind === 'image'">
        <div class="divider"></div>
        <button
          class="icon-btn"
          type="button"
          title="Diminuir Zoom"
          aria-label="Diminuir zoom"
          :disabled="zoom <= 0.25"
          @click="zoomOut"
        >
          <span class="material-symbols-outlined" aria-hidden="true">remove</span>
        </button>
        <button
          class="icon-btn"
          type="button"
          aria-label="Zoom"
          title="Resetar Zoom"
          :class="{ 'active-zoom': zoom !== 1 }"
          @click="resetView"
        >
          <span class="material-symbols-outlined">search</span>
        </button>
        <button
          class="icon-btn"
          type="button"
          title="Aumentar Zoom"
          aria-label="Aumentar zoom"
          :disabled="zoom >= 3"
          @click="zoomIn"
        >
          <span class="material-symbols-outlined" aria-hidden="true">add</span>
        </button>
      </template>
    </div>

    <div class="media-clip-container">
      <div
        class="image-wrapper"
        :style="
          slideStartOffsetPx !== 0
            ? { '--slide-start-offset': `${slideStartOffsetPx}px` }
            : undefined
        "
        @wheel="onWheel"
        @mousedown="onMouseDown"
        @mousemove="onMouseMove"
        @mouseup="onMouseUp"
        @mouseleave="onMouseUp"
        @touchstart="onTouchStart"
        @touchmove="onTouchMove"
        @touchend="onTouchEnd"
        @touchcancel="onTouchEnd"
      >
        <div
          v-if="prevNeighborPreview || prevNeighborUrl"
          class="carousel-neighbor-slide prev"
          :style="{
            transform: swipeOffsetX > 0 ? `translate3d(${swipeOffsetX}px, 0, 0)` : undefined,
            visibility: swipeOffsetX > 0 ? 'visible' : 'hidden',
          }"
          aria-hidden="true"
        >
          <canvas
            v-if="prevNeighborPreview"
            ref="prevNeighborCanvas"
            class="carousel-neighbor-img"
            :width="prevNeighborPreview.width"
            :height="prevNeighborPreview.height"
          ></canvas>
          <img
            v-else
            class="carousel-neighbor-img"
            :src="prevNeighborUrl"
            alt=""
            decoding="async"
            draggable="false"
          />
          <div v-if="prevNeighborIsVideo" class="play-overlay-btn neighbor-play-indicator">
            <span class="material-symbols-outlined">play_arrow</span>
          </div>
        </div>
        <div
          v-if="nextNeighborPreview || nextNeighborUrl"
          class="carousel-neighbor-slide next"
          :style="{
            transform: swipeOffsetX < 0 ? `translate3d(${swipeOffsetX}px, 0, 0)` : undefined,
            visibility: swipeOffsetX < 0 ? 'visible' : 'hidden',
          }"
          aria-hidden="true"
        >
          <canvas
            v-if="nextNeighborPreview"
            ref="nextNeighborCanvas"
            class="carousel-neighbor-img"
            :width="nextNeighborPreview.width"
            :height="nextNeighborPreview.height"
          ></canvas>
          <img
            v-else
            class="carousel-neighbor-img"
            :src="nextNeighborUrl"
            alt=""
            decoding="async"
            draggable="false"
          />
          <div v-if="nextNeighborIsVideo" class="play-overlay-btn neighbor-play-indicator">
            <span class="material-symbols-outlined">play_arrow</span>
          </div>
        </div>
        <div
          v-if="
            slideTransitionDirection &&
            (outgoingSlidePreview || outgoingSlideUrl) &&
            swipeOffsetX === 0
          "
          class="carousel-outgoing-slide"
          :class="{
            'slide-out-to-left': slideTransitionDirection === 'next',
            'slide-out-to-right': slideTransitionDirection === 'prev',
          }"
          aria-hidden="true"
        >
          <canvas
            v-if="outgoingSlidePreview"
            ref="outgoingSlideCanvas"
            class="carousel-neighbor-img"
            :width="outgoingSlidePreview.width"
            :height="outgoingSlidePreview.height"
          ></canvas>
          <img
            v-else
            class="carousel-neighbor-img"
            :src="outgoingSlideUrl"
            alt=""
            decoding="async"
            draggable="false"
          />
          <div
            v-if="outgoingSlideKind === 'video'"
            class="play-overlay-btn neighbor-play-indicator"
          >
            <span class="material-symbols-outlined">play_arrow</span>
          </div>
        </div>
        <canvas
          v-if="kind === 'image' && previewImage && (zoom <= 1 || !imageDisplayUrl)"
          ref="imageCanvas"
          class="image-node"
          :class="{
            dragging: dragging || swipeOffsetX !== 0,
            'slide-enter-from-right': slideTransitionDirection === 'next' && swipeOffsetX === 0,
            'slide-enter-from-left': slideTransitionDirection === 'prev' && swipeOffsetX === 0,
          }"
          :width="previewImage.width"
          :height="previewImage.height"
          role="img"
          :aria-label="entry.decryptedName ?? 'Imagem'"
          :style="{
            transform: `translate(${translateX + swipeOffsetX}px, ${translateY}px) scale(${zoom})`,
          }"
          @click.stop
        ></canvas>
        <img
          v-else-if="kind === 'image' && imageDisplayUrl"
          class="image-node"
          :class="{
            dragging: dragging || swipeOffsetX !== 0,
            'slide-enter-from-right': slideTransitionDirection === 'next' && swipeOffsetX === 0,
            'slide-enter-from-left': slideTransitionDirection === 'prev' && swipeOffsetX === 0,
          }"
          :src="imageDisplayUrl"
          :alt="entry.decryptedName ?? 'Imagem'"
          :style="{
            transform: `translate(${translateX + swipeOffsetX}px, ${translateY}px) scale(${zoom})`,
          }"
          draggable="false"
          @click.stop
          @load="onImageLoad"
          @error="onImageError"
        />
        <div
          v-else-if="kind === 'video'"
          class="video-preview-container"
          :class="{
            'default-video-controls': videoSpawned && videoReady,
            dragging: !videoSpawned && swipeOffsetX !== 0,
            'slide-enter-from-right':
              !videoSpawned && slideTransitionDirection === 'next' && swipeOffsetX === 0,
            'slide-enter-from-left':
              !videoSpawned && slideTransitionDirection === 'prev' && swipeOffsetX === 0,
          }"
          :style="
            !videoSpawned && swipeOffsetX !== 0
              ? { transform: `translate(${swipeOffsetX}px, 0px)` }
              : undefined
          "
        >
          <template v-if="!videoReady">
            <img
              v-if="videoThumbnail"
              class="video-thumbnail"
              :src="videoThumbnail"
              alt="Video thumbnail"
              draggable="false"
              @load="finishThumbnailTiming('success')"
              @error="finishThumbnailTiming('error')"
              @click.stop="onVideoThumbnailClick"
            />
            <div v-else class="no-thumbnail" @click.stop="playVideo">
              <span class="material-symbols-outlined">movie</span>
            </div>
            <button
              v-if="!videoLoading && !error"
              class="play-overlay-btn"
              type="button"
              aria-label="Reproduzir vídeo"
              @click.stop="playVideo"
            >
              <span class="material-symbols-outlined">play_arrow</span>
            </button>
            <div
              v-if="error && !videoLoading"
              class="video-error-overlay"
              @click.stop
              @mousedown.stop
            >
              <span class="material-symbols-outlined error-icon">error</span>
              <div class="error-text">{{ error }}</div>
              <button class="retry-btn" type="button" @click.stop="playVideo">
                Tentar Novamente
              </button>
            </div>
          </template>

          <video
            v-if="videoSpawned"
            ref="videoEl"
            class="video-node"
            :style="{ visibility: videoReady ? 'visible' : 'hidden' }"
            :src="videoSrc"
            playsinline
            preload="auto"
            @click.stop="onVideoClick"
            @timeupdate="onTimeUpdate"
            @loadedmetadata="onLoadedMetadata"
            @loadeddata="onVideoLoadedData"
            @progress="updateBuffer"
            @play="onVideoPlay"
            @waiting="onVideoWaiting"
            @playing="onVideoPlaying"
            @pause="onVideoPause"
            @ended="isPlaying = false"
            @error="onVideoError"
          ></video>

          <div v-if="videoSpawned && videoReady && centerFlashIcon" class="center-flash-indicator">
            <span class="material-symbols-outlined">{{ centerFlashIcon }}</span>
          </div>

          <div v-if="videoLoading || videoBuffering" class="video-loading-overlay">
            <div class="video-spinner"></div>
            <div class="loading-text">
              {{
                transcodeMessage ||
                (videoReady
                  ? 'Carregando vídeo...'
                  : `Carregando player${progress > 0 ? ` ${progress}%` : '...'}`)
              }}
            </div>
          </div>

          <div
            v-if="videoSpawned && videoReady"
            class="minimal-controls-bar"
            :class="{ visible: showControls || !isPlaying }"
            :style="{ width: videoRenderedWidth ? `${videoRenderedWidth}px` : '100%' }"
            @click.stop
          >
            <div class="progress-container">
              <div class="progress-track-bg">
                <div class="buffer-bar" :style="{ width: `${bufferedAmount}%` }"></div>
                <div class="progress-bar-fill" :style="{ width: `${progressPercent}%` }"></div>
              </div>
              <div class="progress-thumb-dot" :style="{ left: `${progressPercent}%` }"></div>
              <input
                type="range"
                class="progress-slider"
                aria-label="Posição do vídeo"
                :aria-valuetext="formatTime(currentTime)"
                min="0"
                :max="duration || 100"
                step="0.1"
                :value="currentTime"
                @input="onSeek"
              />
            </div>

            <div class="controls-row">
              <div class="controls-group left">
                <button
                  class="control-btn"
                  type="button"
                  :title="isPlaying ? 'Pausar (Espaço)' : 'Reproduzir (Espaço)'"
                  @click="togglePlay"
                >
                  <span class="material-symbols-outlined">{{
                    isPlaying ? 'pause' : 'play_arrow'
                  }}</span>
                </button>

                <div
                  class="volume-group"
                  @mouseenter="isVolumeHovered = true"
                  @mouseleave="isVolumeHovered = false"
                >
                  <button
                    class="control-btn"
                    type="button"
                    :title="isMuted ? 'Ativar Som (M)' : 'Mutar (M)'"
                    @click="toggleMute"
                  >
                    <span class="material-symbols-outlined">{{ getVolumeIcon() }}</span>
                  </button>
                  <div class="volume-slider-wrapper" :class="{ expanded: isVolumeHovered }">
                    <input
                      type="range"
                      class="volume-slider"
                      aria-label="Volume"
                      min="0"
                      max="1"
                      step="0.05"
                      :value="isMuted ? 0 : volume"
                      @input="onVolumeInput"
                    />
                  </div>
                </div>

                <div class="time-display">
                  <span class="current-time">{{ formatTime(currentTime) }}</span>
                  <span class="time-separator">/</span>
                  <span class="total-time">{{ formatDuration(duration) }}</span>
                </div>
              </div>

              <div class="controls-group right">
                <button
                  class="control-btn"
                  type="button"
                  title="Picture-in-Picture"
                  @click="togglePiP"
                >
                  <span class="material-symbols-outlined">picture_in_picture_alt</span>
                </button>

                <div class="speed-menu-container">
                  <div v-if="isSpeedMenuOpen" class="speed-dropdown">
                    <button
                      v-for="speed in [0.5, 0.75, 1, 1.25, 1.5, 2]"
                      :key="speed"
                      class="speed-option"
                      :class="{ active: playbackSpeed === speed }"
                      type="button"
                      @click="setSpeed(speed)"
                    >
                      {{ speed === 1 ? 'Normal' : `${speed}x` }}
                    </button>
                  </div>
                  <button
                    class="control-btn"
                    type="button"
                    title="Configurações / Velocidade"
                    @click="isSpeedMenuOpen = !isSpeedMenuOpen"
                  >
                    <span class="material-symbols-outlined">settings</span>
                  </button>
                </div>

                <button
                  class="control-btn"
                  type="button"
                  title="Tela Cheia (F)"
                  @click="toggleFullscreen"
                >
                  <span class="material-symbols-outlined">{{
                    isFullscreen ? 'fullscreen_exit' : 'fullscreen'
                  }}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
        <AudioViewerPane
          v-else-if="kind === 'audio'"
          :file-name="entry.decryptedName || entry.encryptedName"
          :size-bytes="entry.sizeBytes"
          :media-url="mediaUrl"
          :error="error"
          :shared-mode="sharedMode"
          :downloading="downloading"
          :download-progress="downloadProgress"
          :has-prev="currentIndex > 0"
          :has-next="currentIndex >= 0 && currentIndex < playlist.length - 1"
          @close="emit('close')"
          @download="emit('download', entry)"
          @audio-error="onAudioError"
          @prev="goPrevious"
          @next="goNext"
        />
        <TextViewerPane
          v-else-if="kind === 'text'"
          :file-name="entry.decryptedName || entry.encryptedName"
          :size-bytes="entry.sizeBytes"
          :blob="documentBlob"
          :error="error"
          :downloading="downloading"
          :download-progress="downloadProgress"
          @download="emit('download', entry)"
        />
        <PdfViewerPane
          v-else-if="kind === 'pdf'"
          :file-name="entry.decryptedName || entry.encryptedName"
          :size-bytes="entry.sizeBytes"
          :blob="documentBlob"
          :error="error"
          :downloading="downloading"
          :download-progress="downloadProgress"
          @download="emit('download', entry)"
        />
        <TableViewerPane
          v-else-if="kind === 'table'"
          :file-name="entry.decryptedName || entry.encryptedName"
          :size-bytes="entry.sizeBytes"
          :blob="documentBlob"
          :error="error"
          :downloading="downloading"
          :download-progress="downloadProgress"
          @download="emit('download', entry)"
        />
        <ArchiveViewerPane
          v-else-if="kind === 'archive'"
          :file-name="entry.decryptedName || entry.encryptedName"
          :size-bytes="entry.sizeBytes"
          :blob="documentBlob"
          :error="error"
          :downloading="downloading"
          :download-progress="downloadProgress"
          @download="emit('download', entry)"
        />
        <NoPreviewCard
          v-else-if="!kind"
          :file-name="entry.decryptedName || entry.encryptedName"
          :size-bytes="entry.sizeBytes"
          :icon="icon"
          :external-error="externalError"
          :downloading="downloading"
          :download-progress="downloadProgress"
          @download="emit('download', entry)"
        />
      </div>
    </div>

    <div
      v-if="externalError && kind !== null"
      class="shared-external-error"
      role="alert"
      @click.stop
    >
      <span class="material-symbols-outlined">error</span>
      <span>{{ externalError }}</span>
    </div>

    <div v-if="isForegroundLoading" class="loading-overlay">
      <div class="spinner"></div>
      <div class="loading-text">
        {{ loadingText }}<span v-if="progress > 0"> {{ progress }}%</span>
      </div>
    </div>

    <div v-if="error && kind === 'image'" class="error-overlay" @click.stop @mousedown.stop>
      <span class="material-symbols-outlined error-icon">error</span>
      <div class="error-text">{{ error }}</div>
      <button class="retry-btn" type="button" @click="load(entry)">Tentar Novamente</button>
    </div>

    <div v-if="kind === 'image'" class="image-status-bar" @click.stop>
      <span>{{ formatBytes(entry.sizeBytes) }}</span>
      <span class="status-divider">/</span>
      <span>{{ Math.round(zoom * 100) }}%</span>
    </div>

    <ShareModal
      v-if="shareOpen && canShare"
      :entry="entry"
      @close="shareOpen = false"
      @share-status="(id, active) => emit('share-status', id, active)"
    />
  </div>
</template>

<style scoped>
.player-backdrop {
  position: fixed;
  top: 0;
  left: 0;
  width: 100vw;
  height: 100vh;
  background: rgba(15, 23, 42, 0.95);
  z-index: 3000;
  animation: fadeInBackdrop 200ms ease-out;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  font-family: 'Segoe UI', sans-serif;
}

.player-header-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 24px;
  background: transparent;
  width: 100%;
  box-sizing: border-box;
  z-index: 20;
}

.header-left {
  display: flex;
  align-items: center;
  gap: 12px;
}

.header-icon {
  width: 24px;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #cbd5e1;
}

.header-icon.type-image {
  color: #ea4335;
}

.header-icon.type-audio {
  color: #ff6d00;
}

.header-icon.type-pdf {
  color: #f87171;
}

.header-icon.type-table {
  color: #86efac;
}

.header-icon.type-archive {
  color: #fde68a;
}

.header-icon.type-default {
  color: #5f6368;
}

.header-right {
  display: flex;
  align-items: center;
  gap: 16px;
}

.file-title {
  margin: 0;
  color: #f8fafc;
  font-family: 'Outfit', 'Inter', sans-serif;
  font-size: 16px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 400px;
}

.icon-btn {
  background: transparent;
  border: none;
  color: #cbd5e1;
  cursor: pointer;
  padding: 8px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  transition:
    background 200ms,
    color 200ms;
}

.icon-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.1);
  color: #f8fafc;
}

.icon-btn:disabled {
  opacity: 0.3;
  cursor: not-allowed;
}

.active-zoom {
  color: #0ea5e9;
}

.share-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  background: #0ea5e9;
  color: white;
  border: none;
  padding: 8px 16px;
  border-radius: 0;
  font-weight: 500;
  font-size: 14px;
  font-family: 'Outfit', sans-serif;
  cursor: pointer;
  transition: background 200ms;
}

.share-btn:hover:not(:disabled) {
  background: #0284c7;
}

.share-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.share-btn .material-symbols-outlined {
  font-size: 18px;
}

.nav-controls {
  display: flex;
  align-items: center;
  gap: 4px;
  background: rgba(255, 255, 255, 0.05);
  border-radius: 0;
  padding: 2px 4px;
}

.toolbar-left {
  position: absolute;
  top: 72px;
  left: 24px;
  display: flex;
  align-items: center;
  gap: 4px;
  background: rgba(15, 23, 42, 0.7);
  padding: 4px 8px;
  border-radius: 0;
  z-index: 20;
  backdrop-filter: blur(4px);
  border: 1px solid rgba(255, 255, 255, 0.1);
}

.divider {
  width: 1px;
  height: 20px;
  background: rgba(255, 255, 255, 0.2);
  margin: 0 4px;
}

.media-clip-container {
  position: absolute;
  top: 135px;
  left: 0;
  width: 100%;
  height: calc(100vh - 135px);
  overflow: hidden;
  z-index: 1;
}

.image-wrapper {
  position: relative;
  top: 0;
  left: 0;
  width: 100%;
  height: calc(100% - 20px);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: visible;
  touch-action: none;
}

.image-node {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  display: block;
  transition: transform 150ms ease-out;
  will-change: transform;
  backface-visibility: hidden;
}

.image-node.dragging {
  transition: none;
  cursor: grabbing;
}

.carousel-neighbor-slide,
.carousel-outgoing-slide {
  position: absolute;
  top: 0;
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  z-index: 2;
  will-change: transform;
  backface-visibility: hidden;
}

.carousel-neighbor-slide.prev {
  left: -100%;
}

.carousel-neighbor-slide.next {
  left: 100%;
}

.carousel-outgoing-slide {
  left: 0;
}

.carousel-neighbor-img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  display: block;
  user-select: none;
}

.default-player .carousel-neighbor-img {
  background: #050505;
  box-shadow:
    0 0 0 1px #2f2f2f,
    0 24px 70px rgba(0, 0, 0, 0.65);
}

.neighbor-play-indicator {
  pointer-events: none;
}

.carousel-outgoing-slide.slide-out-to-left {
  animation: carouselSlideOutLeft 250ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
}

.carousel-outgoing-slide.slide-out-to-right {
  animation: carouselSlideOutRight 250ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
}

.image-node.slide-enter-from-right,
.video-preview-container.slide-enter-from-right {
  animation: carouselSlideInRight 250ms cubic-bezier(0.22, 1, 0.36, 1);
}

.image-node.slide-enter-from-left,
.video-preview-container.slide-enter-from-left {
  animation: carouselSlideInLeft 250ms cubic-bezier(0.22, 1, 0.36, 1);
}

@keyframes carouselSlideOutLeft {
  from {
    transform: translate3d(var(--slide-start-offset, 0px), 0, 0);
  }
  to {
    transform: translate3d(-100%, 0, 0);
  }
}

@keyframes carouselSlideOutRight {
  from {
    transform: translate3d(var(--slide-start-offset, 0px), 0, 0);
  }
  to {
    transform: translate3d(100%, 0, 0);
  }
}

@keyframes carouselSlideInRight {
  from {
    transform: translate3d(calc(100% + var(--slide-start-offset, 0px)), 0, 0);
  }
  to {
    transform: translate3d(0, 0, 0);
  }
}

@keyframes carouselSlideInLeft {
  from {
    transform: translate3d(calc(-100% + var(--slide-start-offset, 0px)), 0, 0);
  }
  to {
    transform: translate3d(0, 0, 0);
  }
}

.video-preview-container {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  transition: transform 150ms ease-out;
}

.video-preview-container.dragging {
  transition: none;
}

.video-node {
  position: absolute;
  inset: 0;
  margin: auto;
  height: 100%;
  width: auto;
  max-width: 100%;
  max-height: 100%;
  display: block;
  outline: none;
  transition: opacity 300ms ease;
  cursor: pointer;
  pointer-events: auto;
}

.video-thumbnail {
  height: 100vh;
  width: auto;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  display: block;
  cursor: pointer;
  pointer-events: auto;
}

.no-thumbnail {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  color: #475569;
  cursor: pointer;
  pointer-events: auto;
}

.no-thumbnail .material-symbols-outlined {
  font-size: 80px;
}

.play-overlay-btn {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  background: rgba(15, 23, 42, 0.7);
  border: 2px solid rgba(255, 255, 255, 0.2);
  color: #f8fafc;
  width: 80px;
  height: 80px;
  border-radius: 50%;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition:
    transform 200ms,
    background 200ms;
  z-index: 10;
  pointer-events: auto;
}

.play-overlay-btn .material-symbols-outlined {
  font-size: 48px;
  margin-left: 4px;
}

.play-overlay-btn:hover {
  background: rgba(15, 23, 42, 0.9);
  transform: translate(-50%, -50%) scale(1.1);
}

.video-error-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: #f1f5f9;
  z-index: 12;
  pointer-events: auto;
}

.video-error-overlay .retry-btn {
  background: #3b82f6;
  border-radius: 0;
  padding: 8px 16px;
}

.video-error-overlay .retry-btn:hover {
  background: #2563eb;
}

.video-loading-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: #f1f5f9;
  z-index: 10;
  pointer-events: auto;
}

.video-spinner {
  width: 48px;
  height: 48px;
  border: 4px solid rgba(255, 255, 255, 0.13);
  border-top-color: #3b82f6;
  border-radius: 50%;
  animation: spin 800ms linear infinite;
  margin-bottom: 16px;
}

.minimal-controls-bar {
  position: absolute;
  bottom: 0;
  left: 50%;
  transform: translate(-50%, 4px);
  max-width: 100%;
  padding: 28px 24px 14px;
  z-index: 30;
  opacity: 0;
  background: linear-gradient(
    to top,
    rgba(0, 0, 0, 0.85) 0%,
    rgba(0, 0, 0, 0.4) 60%,
    rgba(0, 0, 0, 0) 100%
  );
  transition:
    opacity 250ms ease,
    transform 250ms ease;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-sizing: border-box;
  pointer-events: auto;
}

.minimal-controls-bar.visible {
  opacity: 1;
  transform: translate(-50%, 0);
}

.progress-container {
  position: relative;
  width: 100%;
  height: 14px;
  display: flex;
  align-items: center;
  cursor: pointer;
}

.progress-track-bg {
  position: absolute;
  left: 0;
  top: 5px;
  width: 100%;
  height: 3px;
  background: rgba(255, 255, 255, 0.25);
  border-radius: 0;
  transition:
    height 150ms ease,
    top 150ms ease;
}

.progress-container:hover .progress-track-bg {
  height: 5px;
  top: 4px;
}

.buffer-bar {
  position: absolute;
  left: 0;
  top: 0;
  height: 100%;
  background: rgba(255, 255, 255, 0.35);
  border-radius: 0;
  transition: width 200ms linear;
}

.progress-bar-fill {
  position: absolute;
  left: 0;
  top: 0;
  height: 100%;
  background: #38bdf8;
  border-radius: 0;
}

.progress-thumb-dot {
  position: absolute;
  top: 50%;
  transform: translate(-50%, -50%) scale(0);
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.6);
  transition: transform 150ms ease;
  z-index: 4;
  pointer-events: none;
}

.progress-container:focus-within .progress-thumb-dot,
.progress-container:hover .progress-thumb-dot,
.progress-container:active .progress-thumb-dot {
  transform: translate(-50%, -50%) scale(1);
}

.progress-slider {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
  opacity: 0;
  cursor: pointer;
  z-index: 5;
  margin: 0;
}

.controls-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
}

.controls-group {
  display: flex;
  align-items: center;
  gap: 6px;
}

.control-btn {
  background: transparent;
  border: none;
  color: #ffffff;
  cursor: pointer;
  width: 34px;
  height: 34px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  transition:
    color 150ms ease,
    opacity 150ms ease;
  opacity: 0.9;
}

.control-btn:hover {
  opacity: 1;
  color: #38bdf8;
}

.control-btn .material-symbols-outlined {
  font-size: 22px;
}

.volume-group {
  display: flex;
  align-items: center;
  position: relative;
}

.volume-slider-wrapper {
  width: 0;
  overflow: hidden;
  transition:
    width 200ms ease,
    opacity 200ms ease;
  opacity: 0;
  display: flex;
  align-items: center;
}

.volume-group:focus-within .volume-slider-wrapper,
.volume-group:hover .volume-slider-wrapper,
.volume-slider-wrapper.expanded {
  width: 65px;
  opacity: 1;
  margin-left: 2px;
}

.volume-slider {
  width: 55px;
  height: 3px;
  accent-color: #38bdf8;
  cursor: pointer;
}

.time-display {
  font-family:
    'Inter',
    system-ui,
    -apple-system,
    sans-serif;
  font-size: 12px;
  font-weight: 500;
  color: #ffffff;
  display: flex;
  align-items: center;
  gap: 4px;
  margin-left: 8px;
  user-select: none;
  letter-spacing: 0.2px;
}

.time-separator {
  opacity: 0.6;
}

.speed-menu-container {
  position: relative;
}

.speed-dropdown {
  position: absolute;
  bottom: 42px;
  right: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px;
  min-width: 100px;
  z-index: 40;
  background: rgba(15, 23, 42, 0.9);
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 0;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
}

.speed-option {
  background: transparent;
  border: none;
  color: #cbd5e1;
  font-family: 'Inter', sans-serif;
  font-size: 12px;
  font-weight: 500;
  padding: 6px 12px;
  border-radius: 0;
  cursor: pointer;
  text-align: left;
  transition:
    background 150ms ease,
    color 150ms ease;
}

.speed-option:hover {
  background: rgba(255, 255, 255, 0.1);
  color: #ffffff;
}

.speed-option.active {
  background: #0ea5e9;
  color: #ffffff;
  font-weight: 600;
}

.center-flash-indicator {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 80px;
  height: 80px;
  border-radius: 50%;
  background: rgba(15, 23, 42, 0.4);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  border: 1px solid rgba(255, 255, 255, 0.15);
  display: flex;
  align-items: center;
  justify-content: center;
  color: #ffffff;
  pointer-events: none;
  z-index: 20;
  animation: flashPop 500ms ease-out forwards;
}

.center-flash-indicator .material-symbols-outlined {
  font-size: 44px;
}

.hide-cursor,
.hide-cursor * {
  cursor: none !important;
}

.audio-player-card {
  width: min(560px, calc(100vw - 32px));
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
  gap: 16px;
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
  padding: 28px 20px;
}

.audio-player-body audio {
  width: 100%;
}

.audio-player-status {
  margin: 0;
  text-align: center;
  color: var(--default-workspace-muted);
}

.audio-player-error {
  color: #b3261e;
}

.audio-player-download {
  display: block;
  margin: 16px auto 0;
  padding: 8px 14px;
  border: 1px solid var(--default-workspace-border);
  border-radius: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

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

.loading-overlay,
.error-overlay {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  background: rgba(15, 23, 42, 0.8);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: #f1f5f9;
  z-index: 10;
}

.spinner {
  width: 48px;
  height: 48px;
  border: 4px solid rgba(255, 255, 255, 0.13);
  border-top-color: #3b82f6;
  border-radius: 50%;
  animation: spin 800ms linear infinite;
  margin-bottom: 16px;
}

.loading-text {
  font-size: 14px;
  font-weight: 400;
  color: #cbd5e1;
}

.error-icon {
  font-size: 48px;
  color: #ef4444;
  margin-bottom: 16px;
}

.error-text {
  font-size: 14px;
  color: #fca5a5;
  margin-bottom: 16px;
  text-align: center;
  padding: 0 32px;
}

.retry-btn {
  background: #ef4444;
  border: none;
  color: #ffffff;
  padding: 10px 20px;
  border-radius: 0;
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
  transition: background 200ms;
}

.retry-btn:hover {
  background: #dc2626;
}

@keyframes spin {
  0% {
    transform: rotate(0deg);
  }
  100% {
    transform: rotate(360deg);
  }
}

@keyframes fadeInBackdrop {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@keyframes flashPop {
  0% {
    opacity: 0;
    transform: translate(-50%, -50%) scale(0.6);
  }
  50% {
    opacity: 1;
    transform: translate(-50%, -50%) scale(1.1);
  }
  100% {
    opacity: 0;
    transform: translate(-50%, -50%) scale(1.3);
  }
}

/* ===== Default theme: PotPlayer-inspired media player ===== */
.default-player {
  background: #0b0b0b;
  font-family: 'Segoe UI', Tahoma, sans-serif;
}

.default-player.is-image {
  background: #000;
}

.default-player .player-header-bar {
  flex: 0 0 44px;
  height: 44px;
  padding: 0 8px;
  background: #1a1a1a;
  border-bottom: 1px solid #2f2f2f;
}

.default-player .header-left {
  gap: 8px;
  min-width: 0;
}

.default-player .header-icon {
  width: 20px;
  height: 20px;
  font-size: 20px;
  color: #bdbdbd;
}

.default-player .file-title {
  max-width: 55vw;
  color: #e6e6e6;
  font-family: 'Segoe UI', Tahoma, sans-serif;
  font-size: 13px;
  font-weight: 400;
}

.default-player .icon-btn {
  width: 30px;
  height: 30px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 0;
  color: #cfcfcf;
}

.default-player .icon-btn:hover:not(:disabled) {
  background: #2a2a2a;
  border-color: #3a3a3a;
  color: #ffffff;
}

.default-player .icon-btn .material-symbols-outlined {
  font-size: 19px;
}

.default-player .default-close-btn:hover {
  background: #c42b1c;
  border-color: #c42b1c;
  color: #ffffff;
}

.default-player .share-btn {
  padding: 6px 12px;
  border: 1px solid #3a3a3a;
  border-radius: 0;
  background: #232323;
  color: #d6d6d6;
  font-family: 'Segoe UI', Tahoma, sans-serif;
  font-size: 12px;
  font-weight: 400;
}

.default-player .share-btn:hover:not(:disabled) {
  background: #2c2c2c;
  border-color: #4a4a4a;
  color: #ffffff;
}

.default-player .share-btn .material-symbols-outlined {
  font-size: 17px;
}

.default-player .nav-controls {
  gap: 2px;
  padding: 0;
  border: 1px solid #333333;
  border-radius: 0;
  background: #1d1d1d;
}

.default-player .nav-controls .icon-btn {
  width: 28px;
  height: 28px;
}

.default-player .toolbar-left {
  top: 52px;
  left: 8px;
  gap: 2px;
  padding: 2px;
  border: 1px solid #2f2f2f;
  border-radius: 0;
  background: #1a1a1a;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
  backdrop-filter: none;
}

.default-player .toolbar-left .icon-btn {
  width: 28px;
  height: 28px;
}

.default-player .divider {
  height: 18px;
  background: #3a3a3a;
}

.default-player .media-clip-container {
  top: 44px;
  height: calc(100vh - 44px);
  background: transparent;
}

.default-player .image-wrapper {
  height: 100%;
}

.default-player .image-node {
  background: #000;
  box-shadow: 0 0 0 1px #2f2f2f;
}

.default-player .image-status-bar {
  position: absolute;
  left: 12px;
  bottom: 12px;
  z-index: 25;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border: 1px solid #2f2f2f;
  background: #1a1a1a;
  color: #bdbdbd;
  font-family: Consolas, 'Cascadia Mono', monospace;
  font-size: 11px;
  user-select: none;
}

.default-player .image-status-bar .status-divider {
  color: #555555;
}

.default-player .video-preview-container,
.default-player .video-node {
  background: #000000;
}

.default-player.is-fullscreen .player-header-bar,
.default-player.is-fullscreen .toolbar-left {
  display: none;
}

.default-player.is-fullscreen .media-clip-container {
  top: 0;
  height: 100vh;
}

.default-player .minimal-controls-bar {
  left: 0;
  bottom: 0;
  width: 100% !important;
  max-width: none;
  height: 66px;
  padding: 6px 10px;
  transform: none;
  background: #1a1a1a;
  border-top: 1px solid #2f2f2f;
  box-shadow: 0 -2px 10px rgba(0, 0, 0, 0.4);
  opacity: 1;
}

.default-player .video-preview-container.default-video-controls .video-node {
  top: 0;
  bottom: auto;
  height: calc(100% - 66px);
  max-height: calc(100% - 66px);
}

.default-player.is-fullscreen .video-preview-container.default-video-controls .video-node {
  height: 100%;
  max-height: 100%;
}

.default-player.is-fullscreen .minimal-controls-bar:not(.visible):not(:focus-within) {
  opacity: 0;
  pointer-events: none;
}

.default-player .progress-container {
  height: 16px;
}

.default-player .progress-track-bg {
  top: 7px;
  height: 2px;
  border-radius: 0;
  background: #444444;
}

.default-player .progress-container:hover .progress-track-bg {
  top: 6px;
  height: 4px;
}

.default-player .buffer-bar {
  border-radius: 0;
  background: #5a5a5a;
}

.default-player .progress-bar-fill {
  border-radius: 0;
  background: #e0e0e0;
}

.default-player .progress-thumb-dot {
  width: 4px;
  height: 14px;
  border-radius: 0;
  background: #e6e6e6;
  box-shadow: 0 0 0 1px #0b0b0b;
}

.default-player .progress-container:hover .progress-thumb-dot,
.default-player .progress-container:active .progress-thumb-dot {
  transform: translate(-50%, -50%) scale(1);
}

.default-player .controls-group {
  gap: 2px;
}

.default-player .control-btn {
  width: 30px;
  height: 28px;
  border: 1px solid transparent;
  border-radius: 0;
  color: #d0d0d0;
  opacity: 1;
}

.default-player .control-btn:hover {
  background: #2a2a2a;
  border-color: #3a3a3a;
  color: #ffffff;
}

.default-player .control-btn .material-symbols-outlined {
  font-size: 19px;
}

.default-player .control-btn:disabled {
  opacity: 0.35;
}

.default-player .time-display {
  gap: 4px;
  margin-left: 6px;
  color: #bdbdbd;
  font-family: Consolas, 'Cascadia Mono', monospace;
  font-size: 11px;
  font-weight: 400;
  letter-spacing: 0;
}

.default-player .time-separator {
  color: #666666;
}

.default-player .volume-slider-wrapper {
  width: 70px;
  margin-left: 4px;
  opacity: 1;
}

.default-player .volume-slider {
  width: 66px;
  height: 2px;
  accent-color: #d9d9d9;
}

.default-player .speed-dropdown {
  bottom: 38px;
  min-width: 110px;
  padding: 2px;
  border: 1px solid #3a3a3a;
  border-radius: 0;
  background: #1b1b1b;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.55);
}

.default-player .speed-option {
  padding: 7px 12px;
  border-radius: 0;
  color: #d0d0d0;
  font-family: 'Segoe UI', Tahoma, sans-serif;
  font-size: 12px;
  font-weight: 400;
}

.default-player .speed-option:hover {
  background: #2a2a2a;
  color: #ffffff;
}

.default-player .speed-option.active {
  background: #2a2a2a;
  color: #ffffff;
  font-weight: 500;
}

.default-player .active-zoom {
  color: #ffffff;
}

.default-player .video-thumbnail {
  height: 100%;
}

.default-player .no-thumbnail {
  background: #0d0d0d;
  color: #4a4a4a;
}

.default-player .play-overlay-btn {
  width: 64px;
  height: 64px;
  border: 1px solid #3a3a3a;
  border-radius: 0;
  background: rgba(18, 18, 18, 0.8);
  color: #e6e6e6;
}

.default-player .play-overlay-btn:hover {
  background: #2a2a2a;
  transform: translate(-50%, -50%) scale(1.04);
}

.default-player .play-overlay-btn .material-symbols-outlined {
  margin-left: 2px;
  font-size: 36px;
}

.default-player .center-flash-indicator {
  width: 64px;
  height: 64px;
  border: 1px solid #333333;
  border-radius: 0;
  background: rgba(0, 0, 0, 0.55);
  backdrop-filter: none;
}

.default-player .center-flash-indicator .material-symbols-outlined {
  font-size: 32px;
}

.default-player .video-loading-overlay {
  background: rgba(10, 10, 10, 0.32);
}

.default-player .video-error-overlay {
  background: #0e0e0e;
}

.default-player .video-spinner,
.default-player .spinner {
  border: 3px solid rgba(255, 255, 255, 0.18);
  border-top-color: #e6e6e6;
  border-radius: 50%;
}

.default-player .retry-btn,
.default-player :deep(.download-btn) {
  border: 1px solid #3a3a3a;
  border-radius: 0;
  background: #232323;
  color: #e6e6e6;
  font-family: 'Segoe UI', Tahoma, sans-serif;
  font-size: 13px;
  font-weight: 400;
}

.default-player .retry-btn:hover,
.default-player :deep(.download-btn:hover) {
  background: #2e2e2e;
  border-color: #4a4a4a;
}

.default-player :deep(.audio-player-card) {
  width: min(540px, calc(100vw - 32px));
  border: 1px solid #2f2f2f;
  border-radius: 0;
  background: #1a1a1a;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.55);
}

.default-player :deep(.audio-player-header) {
  padding: 10px 12px;
  border-bottom: 1px solid #2f2f2f;
  border-radius: 0;
}

.default-player :deep(.audio-player-title) {
  color: #e6e6e6;
  font-size: 13px;
  font-weight: 400;
}

.default-player :deep(.audio-player-close) {
  border-radius: 0;
}

.default-player :deep(.share-card-dark) {
  max-width: 440px;
  padding: 24px;
  border: 1px solid #2f2f2f;
  border-radius: 0;
  background: #1a1a1a;
  box-shadow: none;
}

.default-player :deep(.brand-header) {
  margin-bottom: 18px;
  padding-bottom: 12px;
  border-bottom: 1px solid #2f2f2f;
}

.default-player :deep(.file-icon-wrapper) {
  border-radius: 0;
  background: #242424;
}

.default-player .loading-overlay {
  background: rgba(8, 8, 8, 0.58);
}

.default-player .error-overlay {
  background: rgba(8, 8, 8, 0.94);
}

.default-player .error-text {
  color: #f0b8b8;
}

@media (max-width: 768px) {
  .player-backdrop {
    width: 100%;
    height: 100dvh;
  }

  .media-clip-container {
    top: 64px;
    height: calc(100dvh - 64px);
  }

  .default-player .media-clip-container {
    top: 44px;
    height: calc(100dvh - 44px);
  }

  .default-player.is-fullscreen .media-clip-container {
    top: 0;
    height: 100dvh;
  }

  .player-header-bar,
  .default-player .player-header-bar {
    padding: 8px 10px;
    gap: 8px;
  }

  .header-left,
  .default-player .header-left {
    flex: 1 1 0;
    min-width: 0;
  }

  .file-title,
  .default-player .file-title {
    max-width: 100%;
    font-size: 14px;
  }

  .header-right,
  .default-player .header-right {
    flex-shrink: 0;
    gap: 6px;
  }

  .nav-controls,
  .default-player .nav-controls {
    gap: 2px;
  }

  .toolbar-left,
  .default-player .toolbar-left {
    top: 56px;
    left: 8px;
    padding: 3px 4px;
    gap: 2px;
  }

  .toolbar-left .icon-btn,
  .default-player .toolbar-left .icon-btn {
    width: 34px;
    height: 34px;
    padding: 0;
  }

  .minimal-controls-bar,
  .default-player .minimal-controls-bar {
    width: 100% !important;
    max-width: 100vw;
    height: auto;
    padding: 16px 10px calc(10px + env(safe-area-inset-bottom, 0px));
    box-sizing: border-box;
  }

  .default-player:not(.is-fullscreen) .video-preview-container.default-video-controls .video-node {
    top: 0;
    bottom: 78px;
    margin: auto;
    height: auto;
    width: auto;
    max-width: 100%;
    max-height: calc(100% - 78px - env(safe-area-inset-bottom, 0px));
  }

  .video-node {
    position: absolute;
    inset: 0;
    margin: auto;
    height: auto;
    width: auto;
    max-width: 100%;
    max-height: 100%;
  }

  .no-preview-wrapper {
    padding: 16px;
    box-sizing: border-box;
  }

  .share-card-dark,
  .default-player :deep(.share-card-dark) {
    padding: 20px;
    max-width: 100%;
  }
}

@media (max-width: 480px) {
  .share-btn,
  .default-player .share-btn {
    padding: 6px 10px;
    font-size: 0;
    gap: 0;
  }

  .share-btn .material-symbols-outlined,
  .default-player .share-btn .material-symbols-outlined {
    font-size: 18px;
  }

  .volume-slider-wrapper,
  .default-player .volume-slider-wrapper {
    display: none !important;
  }
}
.shared-size-badge {
  font-size: 12px;
  font-weight: 500;
  color: #9ca3af;
  padding: 4px 10px;
  border-radius: 0;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.08);
  white-space: nowrap;
}

.progress-btn.is-downloading {
  gap: 4px;
  width: auto !important;
  padding: 0 8px !important;
  color: #7ee787;
  opacity: 0.9;
}

.download-progress-pct {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.download-spinner {
  display: inline-block;
  width: 14px;
  height: 14px;
  box-sizing: border-box;
  border: 2px solid rgba(255, 255, 255, 0.28);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
  flex-shrink: 0;
}

.download-spinner.btn-spinner {
  width: 16px;
  height: 16px;
}

.spin {
  animation: spin 0.9s linear infinite;
}

.shared-external-error {
  position: fixed;
  bottom: 24px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 40;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 10px 16px;
  border-radius: 0;
  background: rgba(127, 29, 29, 0.95);
  border: 1px solid rgba(248, 113, 113, 0.45);
  color: #fee2e2;
  font-size: 13px;
  max-width: min(92vw, 480px);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
}

.shared-card-error {
  margin: 0 0 16px;
  color: #fca5a5;
  font-size: 13px;
  line-height: 1.4;
}

.download-btn:disabled {
  opacity: 0.7;
  cursor: wait;
}
</style>
