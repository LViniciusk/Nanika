import { rememberVideoRange } from './video-ranges';
import { requests } from '@/shared/lib/transfers/request-scheduler';
import { privateGoogleSource, readPrivateGooglePrefix } from './private-google-media';
import { trackOperation } from '@/shared/lib/observability/browser-telemetry';
/* eslint-disable no-empty */
/**
 * video-stream.service.ts
 *
 * Phases 3 + 4: MSE Orchestrator with Injection Loop, Seeking, GC and Teardown.
 *
 * Architecture
 * ------------
 *
 * Phase 3:
 *   - Bootstraps the MediaSource by fetching the last MP4 chunk first so
 *     mp4box.js can parse the moov atom and return the codec string and the
 *     fMP4 Initialization Segment before playback begins.
 *   - Creates the SourceBuffer and appends the init segment.
 *
 * Phase 4:
 *   1. Injection Loop (demand-driven buffering)
 *      - Instead of a greedy sequential download loop, the service listens
 *        to the 'timeupdate' event of the HTMLVideoElement.
 *      - On every tick it computes how many seconds of video are already
 *        buffered ahead of the playhead (using SourceBuffer.buffered).
 *      - If the look-ahead falls below BUFFER_AHEAD_SECONDS and no chunk is
 *        currently being fetched, it schedules the next chunk.
 *
 *   2. Seeking (jump to arbitrary playhead position)
 *      - A 'seeking' event listener is registered on the video element.
 *      - On seek: MP4Box.seek() owns byte/timeline resync, resumeTime owns the
 *        MSE reconstruction boundary, and chunkIndex comes from exactOffset.
 *
 *   3. Garbage Collection (eviction of stale SourceBuffer ranges)
 *      - Called from the timeupdate handler whenever
 *        videoElement.currentTime > GC_BEHIND_SECONDS.
 *      - Removes TimeRange [0, currentTime - GC_BEHIND_SECONDS] from the
 *        SourceBuffer using sb.remove(start, end).
 *      - Guarded by sb.updating to avoid racing with an active appendBuffer.
 *      - Protects against QuotaExceededError which would freeze the player.
 *
 * Memory Guarantees
 * -----------------
 *   Active RAM from SourceBuffer <= BUFFER_AHEAD_SECONDS * bitrate
 *                                 + GC_BEHIND_SECONDS    * bitrate
 *
 *   CPU pipeline RAM is bounded by active downloads and KASUMI_CHUNK_SIZE.
 *
 * Race Condition Guards
 * ---------------------
 *   - s.activeDownloads   bounds concurrent HTTP+Worker pipelines.
 *   - processLock         serializes appendBuffer processing.
 *   - s.isRemoving        prevents overlapping sb.remove calls.
 *   - s.seekGeneration    is incremented on every seek; stale pipeline
 *                         responses detect a mismatch and self-discard.
 *   - All SourceBuffer mutations wait for 'updateend' before proceeding.
 */

import { ref, type Ref } from 'vue';
import { decodeDriveFileKey, parseDriveFileSecret } from '@/shared/crypto/drive-file-secret';
import {
  KASUMI_CHUNK_SIZE,
  KASUMI_MAC_SIZE as MAC_SIZE,
  KASUMI_MAX_METADATA_SIZE,
  KASUMI_MAX_RECOVERY_SIZE,
  KASUMI_METADATA_PREFIX_SIZE,
} from '@/shared/crypto/kasumi-format';
import {
  extractKasumiMetadata,
  IncompleteKasumiHeaderError,
  type KasumiMetadataResult,
  type KasumiRangeHeader,
} from '@/shared/crypto/kasumi-metadata';
import { authSession } from '@/entities/session/api/auth-session';
import { appConfig } from '@/shared/config/app-config';
import { vaultSession } from '@/entities/vault/model/vault-session';
import { driveState } from '@/entities/drive-entry/model/drive-state';
import { readMediaBlob } from '@/shared/lib/transfers/bounded-media-response';
import { sharePasswordHeaders } from './share';
import { withDeadlineSignal } from '@/shared/lib/transfers/transfer-limits';

type PayloadTransport = 'xhr' | 'fetch';

export interface StreamableDriveFile {
  id: number;
  kind?: 'file' | 'folder';
  encryptedName?: string;
  decryptedName?: string | null;
  parentId?: number | null;
  folderId?: number | null;
  sizeBytes: number;
  mimeType?: string | null;
  storageProvider?: string | null;
  externalStorageId?: number | null;
  encryptedFdk?: string | null;
  isHidden?: boolean;
  shareUuid?: string;
  shareFdk?: Uint8Array;
  loadSharedVideoHeader?: () => Promise<KasumiRangeHeader>;
  sharePassword?: string;
  shareExternalFileId?: string;
  shareGoogleApiKey?: string;
  forceOriginal?: boolean;
}

type DriveFile = StreamableDriveFile;

interface TransmuxSegment {
  id: number;
  buffer: ArrayBuffer;
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (
    typeof err === 'object' &&
    err !== null &&
    'message' in err &&
    typeof (err as { message?: unknown }).message === 'string' &&
    (err as { message: string }).message
  ) {
    return (err as { message: string }).message;
  }
  return fallback;
}

type SignalLike<T> = (() => T) & {
  set(value: T): void;
  update(updater: (value: T) => T): void;
  asReadonly(): () => T;
};

function signal<T>(initial: T): SignalLike<T> {
  const inner = ref(initial) as Ref<T>;
  return Object.assign(() => inner.value, {
    set: (value: T) => {
      inner.value = value;
    },
    update: (updater: (value: T) => T) => {
      inner.value = updater(inner.value);
    },
    asReadonly: () => () => inner.value,
  }) as SignalLike<T>;
}

const environment = { logs: { transmuxer: false, crypto: false } };
const cryptoService = {
  isVaultUnlocked: () => vaultSession.isUnlocked.value,
  decryptName: (value: string) => vaultSession.decryptMetadataName(value),
};
const driveStore = { files: (): DriveFile[] => driveState.entries.value };
const MOOV_FOURCC = 0x6d6f6f76;
const EBML_HEADER = 0x1a45dfa3;
const UNSUPPORTED_STREAMING_FORMAT_MESSAGE =
  'Este vídeo não está em um formato compatível com o streaming do Nanika.';
/** Plaintext capacity per encrypted chunk. */

// ---------------------------------------------------------------------------
// Buffering / GC policy constants.
// ---------------------------------------------------------------------------

/**
 * Minimum seconds of buffered video required ahead of the playhead before
 * the service schedules another chunk download. Low values increase HTTP
 * request frequency; high values increase RAM pressure.
 */
const BUFFER_AHEAD_SECONDS = 20;
const MAX_URGENT_BUFFER_SECONDS = 8;
const PLAYBACK_RANGE_TIMEOUT_MS = 25_000;

/**
 * Seconds of already-played video the service retains in the SourceBuffer
 * for backward seeks without re-downloading. Everything older is evicted.
 */
const GC_BEHIND_SECONDS = 10;

const WORKER_RESPONSE_TIMEOUT_MS = 30_000;
const SOURCE_BUFFER_OPERATION_TIMEOUT_MS = 10_000;
const SOURCE_BUFFER_RECOVERY_BUDGET_MS = 30_000;
const SOURCE_BUFFER_RECOVERY_DELAY_MS = 500;
const MAX_APPEND_RECOVERY_RESTARTS = 1;

/**
 * Maximum number of fMP4 segments allowed in the in-memory append queue.
 * This bounds RAM between the transmux worker output and SourceBuffer input.
 */

// ---------------------------------------------------------------------------
// Internal stream state
// ---------------------------------------------------------------------------

interface StreamState {
  // File metadata
  file: DriveFile;
  fdk: Uint8Array;
  baseNonce: Uint8Array;
  associatedData: Uint8Array<ArrayBuffer>;
  plaintextSize: number;
  totalChunks: number;
  dataOffset: number;
  /** Total video duration in seconds (set after moov parse; 0 until known). */
  videoDuration: number;

  // MSE objects
  mediaSource: MediaSource;
  sourceBuffers: Map<number, SourceBuffer>;
  codecStrings: Map<number, string>;

  // Workers
  cryptoWorker: Worker;
  transmuxWorker: Worker;

  // Pipeline state
  nextChunkIndex: number; // Index of the next chunk to download.
  bootstrapChunks: Map<number, Blob>;
  activeDownloads: number; // Replaces isFetching to allow parallel downloads
  rangeLatencyMs: number | null;
  isRemoving: boolean; // True while SourceBuffer.remove is active.

  /**
   * Incremented on every seek. Any pipeline callback that captures an older
   * generation value discards its result instead of appending it.
   */
  seekGeneration: number;

  /** Set of AbortControllers for all in-flight HTTP Range requests. */
  currentFetches: Set<AbortController>;

  /** Chain of promises to ensure chunks are decrypted and transmuxed strictly in order. */
  processLock: Promise<void>;

  seekDebounceTimeout: ReturnType<typeof setTimeout> | null;
  initialSeekInterval: ReturnType<typeof setInterval> | null;

  /** Whether the stream has been fully destroyed. */
  aborted: boolean;
  lifecycleController: AbortController;
  recoveryContext: PlaybackRecoveryContext;

  // Video element binding references
  videoElement: HTMLVideoElement;
  videoUrl: string;
  gdriveUrl: string | null;
  gdriveToken: string | null;
  shareUuid: string | null;
  sharePassword: string;

  // Event listener cleanup handles
  removeVideoListeners: (() => void) | null;
}

interface InitializationContext {
  generation: number;
  controller: AbortController;
}

interface StreamSource {
  gdriveUrl: string | null;
  gdriveToken: string | null;
}

interface GoogleRangeCredentials {
  gdriveUrl: string | null;
  gdriveToken: string | null;
}

interface PlaybackRecoveryContext {
  appendRestartsRemaining: number;
}

interface StreamMetadata {
  firstChunk?: Blob;
  baseNonce: Uint8Array;
  associatedData: Uint8Array<ArrayBuffer>;
  dataOffset: number;
  plaintextSize: number;
  totalChunks: number;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class VideoStreamService {
  // Public reactive state for component bindings.
  readonly isStreaming = signal(false);
  readonly bufferProgress = signal(0); // 0..100; buffered chunks / total.
  readonly isSeeking = signal(false); // True while seek pipeline runs.
  readonly isBuffering = signal(true); // True when video is stalling for data.
  readonly error = signal<string | null>(null);
  readonly originalBitrateWarning = signal(false);

  private state: StreamState | null = null;
  private initializationGeneration = 0;
  private initializationController: AbortController | null = null;
  private payloadTransport: PayloadTransport =
    (globalThis as Record<string, unknown>).__NANIKA_PAYLOAD_TRANSPORT__ === 'fetch'
      ? 'fetch'
      : 'xhr';

  /** Experimental hook for AP-06 memory investigation; never exposed to user/UI. */
  setExperimentalPayloadTransport(transport: PayloadTransport): void {
    this.payloadTransport = transport;
  }

  getExperimentalPayloadTransport(): PayloadTransport {
    return this.payloadTransport;
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Attaches a secure streaming session to the given HTMLVideoElement.
   * Safe to call multiple times -- destroys any previous session first.
   */
  async initializeStream(
    videoElement: HTMLVideoElement,
    file: DriveFile,
    initialSeekTime?: number,
  ): Promise<void> {
    return this.initializeStreamAttempt(videoElement, file, initialSeekTime, {
      appendRestartsRemaining: MAX_APPEND_RECOVERY_RESTARTS,
    });
  }

  private async initializeStreamAttempt(
    videoElement: HTMLVideoElement,
    file: DriveFile,
    initialSeekTime: number | undefined,
    recoveryContext: PlaybackRecoveryContext,
  ): Promise<void> {
    this.destroyStream();
    const initialization = this.beginInitialization();
    this.error.set(null);
    this.isStreaming.set(true);
    this.bufferProgress.set(0);
    this.isSeeking.set(false);
    this.isBuffering.set(true);
    this.originalBitrateWarning.set(false);

    let fdk: Uint8Array | null = null;
    let baseNonce: Uint8Array | null = null;
    let mediaSource: MediaSource | null = null;
    let videoUrl: string | null = null;
    let cryptoWorker: Worker | null = null;
    let transmuxWorker: Worker | null = null;
    let committedState: StreamState | null = null;
    try {
      if (!file.shareFdk && !cryptoService.isVaultUnlocked()) {
        throw new Error('Drive trancado. Desbloqueie o drive antes de reproduzir.');
      }
      const fileToPlay = await this.selectPlaybackFile(file);
      this.ensureInitializationCurrent(initialization);
      if (!fileToPlay.shareFdk && !fileToPlay.encryptedFdk) {
        throw new Error('FDK ausente nos metadados do arquivo.');
      }

      fdk = await this.resolveOwnedFdk(fileToPlay, initialization);
      this.ensureInitializationCurrent(initialization);
      const source = await this.resolveStreamSource(fileToPlay, initialization);
      this.ensureInitializationCurrent(initialization);
      const metadata = await this.loadStreamMetadata(fileToPlay, fdk, source, initialization);
      baseNonce = metadata.baseNonce;
      this.ensureInitializationCurrent(initialization);
      if (environment.logs.transmuxer)
        console.log(
          '[VideoStream] File size:',
          metadata.plaintextSize,
          'totalChunks:',
          metadata.totalChunks,
          'dataOffset:',
          metadata.dataOffset,
        );

      // --- Step 3: Create MediaSource and bind to the video element. ---------
      mediaSource = new MediaSource();
      videoUrl = URL.createObjectURL(mediaSource);
      videoElement.src = videoUrl;
      if (environment.logs.transmuxer)
        console.log('[VideoStream] Waiting for media source open...');
      await this.waitForSourceOpen(mediaSource, initialization.controller.signal);
      this.ensureInitializationCurrent(initialization);
      if (environment.logs.transmuxer) console.log('[VideoStream] Media source opened.');

      // --- Step 4: Instantiate workers. --------------------------------------
      ({ cryptoWorker, transmuxWorker } = this.createWorkers());
      this.ensureInitializationCurrent(initialization);
      const s = this.createStreamState(
        fileToPlay,
        videoElement,
        videoUrl,
        mediaSource,
        fdk,
        source,
        metadata,
        cryptoWorker,
        transmuxWorker,
        recoveryContext,
      );
      this.state = s;
      committedState = s;
      this.bindWorkerLifecycle(s);
      fdk = null;
      baseNonce = null;
      mediaSource = null;
      videoUrl = null;
      cryptoWorker = null;
      transmuxWorker = null;

      if (environment.logs.transmuxer) console.log('[VideoStream] Starting bootstrapLastChunk...');
      // --- Step 5: Bootstrap (moov atom from last chunk). --------------------
      await this.bootstrapLastChunk(s);
      this.ensureInitializationCurrent(initialization);
      if (environment.logs.transmuxer)
        console.log(
          '[VideoStream] bootstrapLastChunk completed. nextChunkIndex is:',
          s.nextChunkIndex,
        );

      // --- Step 6: Attach event listeners. ----------------------------------
      this.attachVideoListeners(s, videoElement);
      this.startInitialPlayback(s, videoElement, initialSeekTime);
    } catch (err: unknown) {
      if (committedState) {
        this.teardownState(committedState);
      } else {
        this.cleanupInitializationResources(
          videoElement,
          videoUrl,
          mediaSource,
          cryptoWorker,
          transmuxWorker,
          fdk,
          baseNonce,
        );
      }
      if (this.isInitializationCurrent(initialization) && !this.isAbortError(err)) {
        this.error.set(errorMessage(err, 'Erro desconhecido no streaming.'));
        this.isStreaming.set(false);
      }
    } finally {
      this.finishInitialization(initialization);
    }
  }

  private async selectPlaybackFile(file: DriveFile): Promise<DriveFile> {
    if (file.shareFdk || file.forceOriginal) return file;
    const rawName = typeof file.decryptedName === 'string' ? file.decryptedName : '';
    const dotIndex = rawName.lastIndexOf('.');
    const baseName = dotIndex > 0 ? rawName.slice(0, dotIndex) : rawName;
    const dotProxyName = `${rawName}.proxy.mp4`;
    const underscoreProxyName = `${baseName}_proxy.mp4`;
    const targetParent = file.parentId ?? file.folderId ?? null;
    const candidates = driveStore
      .files()
      .filter(
        (candidate) =>
          candidate.kind !== 'folder' &&
          candidate.id !== file.id &&
          (candidate.parentId ?? candidate.folderId ?? null) === targetParent,
      );
    for (const candidate of candidates) {
      if (candidate.isHidden && candidate.decryptedName == null && candidate.encryptedName) {
        try {
          candidate.decryptedName = await cryptoService.decryptName(candidate.encryptedName);
        } catch {
          // Ignore unreadable hidden candidate metadata.
        }
      }
      if (
        candidate.decryptedName === underscoreProxyName ||
        candidate.decryptedName === dotProxyName
      ) {
        if (environment.logs.transmuxer) {
          console.log(
            '[VideoStream] Proxy version found! Using optimized stream instead of original master.',
          );
        }
        return candidate;
      }
    }
    return file;
  }

  private async resolveStreamSource(
    file: DriveFile,
    _context: InitializationContext,
  ): Promise<StreamSource> {
    if (file.shareUuid && file.storageProvider === 'google_drive' && file.shareExternalFileId) {
      const apiKeyParam = file.shareGoogleApiKey
        ? `&key=${encodeURIComponent(file.shareGoogleApiKey)}`
        : '';
      return {
        gdriveUrl: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          file.shareExternalFileId,
        )}?alt=media${apiKeyParam}`,
        gdriveToken: null,
      };
    }
    if (
      file.shareUuid &&
      file.storageProvider === 'google_drive' &&
      appConfig.deploymentMode === 'public'
    ) {
      throw new Error('Arquivo indisponível para leitura direta no Google Drive.');
    }
    if (!file.shareUuid && file.storageProvider === 'google_drive') {
      const source = await privateGoogleSource(file.id);
      return { gdriveUrl: source.url, gdriveToken: source.token };
    }
    return { gdriveUrl: null, gdriveToken: null };
  }

  private async resolveOwnedFdk(
    file: DriveFile,
    context: InitializationContext,
  ): Promise<Uint8Array> {
    if (file.shareFdk) return file.shareFdk.slice();

    const secret = parseDriveFileSecret(await cryptoService.decryptName(file.encryptedFdk!));
    this.ensureInitializationCurrent(context);
    if (!secret) throw new Error('Chave de criptografia do arquivo inválida.');
    return decodeDriveFileKey(secret.base64Key);
  }

  private async loadStreamMetadata(
    file: DriveFile,
    fdk: Uint8Array,
    source: StreamSource,
    context: InitializationContext,
  ): Promise<StreamMetadata> {
    if (file.loadSharedVideoHeader) {
      const header = await file.loadSharedVideoHeader().catch(() => null);
      this.ensureInitializationCurrent(context);
      if (header) {
        const firstChunkEnd =
          header.dataOffset + MAC_SIZE + Math.min(header.expectedSize, KASUMI_CHUNK_SIZE);
        return {
          baseNonce: header.baseNonce.slice(),
          associatedData: header.associatedData,
          firstChunk:
            header.blob.size >= firstChunkEnd
              ? header.blob.slice(header.dataOffset, firstChunkEnd)
              : undefined,
          dataOffset: header.dataOffset,
          plaintextSize: header.expectedSize,
          totalChunks: Math.ceil(header.expectedSize / KASUMI_CHUNK_SIZE),
        };
      }
    }
    try {
      if (environment.logs.transmuxer) console.log('[VideoStream] Fetching header...');
      const maxHeaderSize =
        KASUMI_MAX_METADATA_SIZE + KASUMI_METADATA_PREFIX_SIZE + KASUMI_MAX_RECOVERY_SIZE;
      const maxRequestedSize = Math.min(Math.max(file.sizeBytes, 1), maxHeaderSize);
      let requestedSize = Math.min(128 * 1024, maxRequestedSize);
      let headerBlob: Blob;
      let parsed: KasumiMetadataResult;
      while (true) {
        headerBlob =
          !file.shareUuid && file.storageProvider === 'google_drive'
            ? await readPrivateGooglePrefix(file, requestedSize)
            : await this.fetchRange(
                file.id,
                0,
                requestedSize - 1,
                context.controller,
                source,
                file.shareUuid,
                undefined,
                typeof file.sharePassword === 'string' ? file.sharePassword : '',
              );
        this.ensureInitializationCurrent(context);
        rememberVideoRange(file, 0, headerBlob);
        if (environment.logs.transmuxer)
          console.log('[VideoStream] Header blob fetched size:', headerBlob.size);
        try {
          parsed = await trackOperation(
            'header_decrypt',
            file.shareUuid ? 'shared' : 'private',
            () => extractKasumiMetadata(headerBlob, fdk, file.sizeBytes),
          );
          this.ensureInitializationCurrent(context);
          break;
        } catch (error) {
          const nextSize = this.nextMetadataFetchSize(error, requestedSize, maxRequestedSize);
          if (nextSize === undefined) throw error;
          requestedSize = nextSize;
        }
      }
      const { baseNonce, associatedData, dataOffset, expectedSize } = parsed;
      const firstChunkEnd = dataOffset + MAC_SIZE + Math.min(expectedSize, KASUMI_CHUNK_SIZE);
      return {
        baseNonce,
        associatedData,
        firstChunk:
          headerBlob.size >= firstChunkEnd
            ? headerBlob.slice(dataOffset, firstChunkEnd)
            : undefined,
        dataOffset,
        plaintextSize: expectedSize,
        totalChunks: Math.ceil(expectedSize / KASUMI_CHUNK_SIZE),
      };
    } finally {
    }
  }

  private nextMetadataFetchSize(
    error: unknown,
    requestedSize: number,
    maxRequestedSize: number,
  ): number | undefined {
    if (
      !(error instanceof IncompleteKasumiHeaderError) ||
      error.requiredBytes <= requestedSize ||
      error.requiredBytes > maxRequestedSize
    )
      return;
    return error.requiredBytes;
  }

  private createStreamState(
    file: DriveFile,
    videoElement: HTMLVideoElement,
    videoUrl: string,
    mediaSource: MediaSource,
    fdk: Uint8Array,
    source: StreamSource,
    metadata: StreamMetadata,
    cryptoWorker: Worker,
    transmuxWorker: Worker,
    recoveryContext: PlaybackRecoveryContext,
  ): StreamState {
    return {
      file,
      fdk,
      baseNonce: metadata.baseNonce,
      associatedData: metadata.associatedData,
      plaintextSize: metadata.plaintextSize,
      totalChunks: metadata.totalChunks,
      dataOffset: metadata.dataOffset,
      videoDuration: 0,
      mediaSource,
      sourceBuffers: new Map<number, SourceBuffer>(),
      codecStrings: new Map<number, string>(),
      cryptoWorker,
      transmuxWorker,
      nextChunkIndex: 0,
      bootstrapChunks: new Map(metadata.firstChunk ? [[0, metadata.firstChunk]] : []),
      activeDownloads: 0,
      rangeLatencyMs: null,
      isRemoving: false,
      seekGeneration: 0,
      currentFetches: new Set<AbortController>(),
      processLock: Promise.resolve(),
      seekDebounceTimeout: null,
      initialSeekInterval: null,
      aborted: false,
      lifecycleController: new AbortController(),
      recoveryContext,
      videoElement,
      videoUrl,
      gdriveUrl: source.gdriveUrl,
      gdriveToken: source.gdriveToken,
      shareUuid: file.shareUuid ?? null,
      sharePassword: typeof file.sharePassword === 'string' ? file.sharePassword : '',
      removeVideoListeners: null,
    };
  }

  private startInitialPlayback(
    s: StreamState,
    videoElement: HTMLVideoElement,
    initialSeekTime?: number,
  ): void {
    if (initialSeekTime === undefined || initialSeekTime <= 0) {
      if (environment.logs.transmuxer)
        console.log('[VideoStream] Priming the pump (scheduleNextChunk)...');
      this.scheduleNextChunk(s, videoElement);
      return;
    }
    if (environment.logs.transmuxer)
      console.log('[VideoStream] Silent retry: jumping to initialSeekTime', initialSeekTime);
    videoElement.currentTime = initialSeekTime;
    s.initialSeekInterval = setInterval(() => {
      if (s.aborted) {
        this.clearInitialSeekInterval(s);
      } else if (videoElement.buffered.length > 0) {
        const targetEnd =
          s.videoDuration > 0
            ? Math.min(s.videoDuration, videoElement.currentTime + 1)
            : videoElement.currentTime + 1;
        let hasCoverage = false;
        for (let r = 0; r < videoElement.buffered.length; r += 1) {
          if (
            videoElement.buffered.start(r) <= videoElement.currentTime + 0.5 &&
            videoElement.buffered.end(r) >= targetEnd
          ) {
            hasCoverage = true;
            break;
          }
        }
        if (hasCoverage || videoElement.readyState >= 3) {
          this.clearInitialSeekInterval(s);
          videoElement.play().catch((error) => console.warn('Autoplay prevented on retry', error));
        }
      }
    }, 500);
  }

  /**
   * Terminates the stream session and releases all resources.
   * Must be called from the owning component's ngOnDestroy.
   */
  destroyStream(): void {
    this.invalidateInitialization();
    if (this.state) this.teardownState(this.state);
    this.isStreaming.set(false);
    this.isSeeking.set(false);
    this.originalBitrateWarning.set(false);
  }

  private beginInitialization(): InitializationContext {
    this.initializationController?.abort();
    const context: InitializationContext = {
      generation: ++this.initializationGeneration,
      controller: new AbortController(),
    };
    this.initializationController = context.controller;
    return context;
  }

  private finishInitialization(context: InitializationContext): void {
    if (this.initializationController === context.controller) {
      this.initializationController = null;
    }
  }

  private invalidateInitialization(): void {
    this.initializationGeneration++;
    this.initializationController?.abort();
    this.initializationController = null;
  }

  private isInitializationCurrent(context: InitializationContext): boolean {
    return (
      this.initializationGeneration === context.generation &&
      this.initializationController === context.controller &&
      !context.controller.signal.aborted
    );
  }

  private ensureInitializationCurrent(context: InitializationContext): void {
    if (!this.isInitializationCurrent(context)) throw this.createAbortError();
  }

  private isAbortError(error: unknown): boolean {
    return (
      !!error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError'
    );
  }

  private createAbortError(): Error {
    return Object.assign(new Error('Fetch aborted.'), { name: 'AbortError' });
  }

  private createWorkers(): { cryptoWorker: Worker; transmuxWorker: Worker } {
    let cryptoWorker: Worker | null = null;
    let transmuxWorker: Worker | null = null;
    try {
      cryptoWorker = new Worker(
        new URL('../../../shared/lib/stream-workers/stream-crypto.worker.ts', import.meta.url),
        {
          type: 'module',
        },
      );

      transmuxWorker = new Worker(
        new URL('../../../shared/lib/stream-workers/stream-transmux.worker.ts', import.meta.url),
        {
          type: 'module',
        },
      );
      return { cryptoWorker, transmuxWorker };
    } catch (error) {
      cryptoWorker?.terminate();
      transmuxWorker?.terminate();
      throw error;
    }
  }

  private bindWorkerLifecycle(s: StreamState): void {
    const fail = (message: string, label: string): void => {
      if (environment.logs.transmuxer) console.error(label, message);
      this.failStream(s, message);
    };

    s.cryptoWorker.onerror = () =>
      fail('Falha no processamento criptográfico do vídeo.', '[CryptoWorker Error]');
    s.cryptoWorker.onmessageerror = () =>
      fail('Resposta inválida do worker de descriptografia.', '[CryptoWorker Message Error]');
    s.transmuxWorker.onerror = () =>
      fail('Falha no processamento do vídeo.', '[TransmuxWorker Error]');
    s.transmuxWorker.onmessageerror = () =>
      fail('Resposta inválida do worker de vídeo.', '[TransmuxWorker Message Error]');

    try {
      s.cryptoWorker.postMessage({ type: 'INIT', logsEnabled: environment.logs.crypto });
    } catch (error) {
      fail('Falha ao inicializar o processamento criptográfico do vídeo.', '[CryptoWorker Error]');
      throw error;
    }
  }

  private failStream(s: StreamState, message: string): void {
    if (s.aborted || this.state !== s) return;

    this.invalidateInitialization();
    this.error.set(message);
    this.isStreaming.set(false);
    this.isBuffering.set(false);
    this.isSeeking.set(false);
    this.teardownState(s);
  }

  private clearInitialSeekInterval(s: StreamState): void {
    if (s.initialSeekInterval !== null) {
      clearInterval(s.initialSeekInterval);
      s.initialSeekInterval = null;
    }
  }

  private ownsVideoSource(videoElement: HTMLVideoElement, videoUrl: string): boolean {
    return videoElement.src === videoUrl || videoElement.getAttribute?.('src') === videoUrl;
  }

  private cleanupInitializationResources(
    videoElement: HTMLVideoElement,
    videoUrl: string | null,
    mediaSource: MediaSource | null,
    cryptoWorker: Worker | null,
    transmuxWorker: Worker | null,
    fdk: Uint8Array | null,
    baseNonce: Uint8Array | null,
  ): void {
    cryptoWorker?.terminate();
    transmuxWorker?.terminate();
    fdk?.fill(0);
    baseNonce?.fill(0);

    if (mediaSource?.readyState === 'open') {
      for (const sourceBuffer of Array.from(mediaSource.sourceBuffers)) {
        try {
          mediaSource.removeSourceBuffer(sourceBuffer);
        } catch {
          /* already closed */
        }
      }
    }
    if (videoUrl) {
      if (this.ownsVideoSource(videoElement, videoUrl)) {
        try {
          videoElement.removeAttribute('src');
          videoElement.load();
        } catch {
          /* element may already be detached */
        }
      }
      URL.revokeObjectURL(videoUrl);
    }
  }

  private teardownState(s: StreamState): void {
    if (s.aborted) {
      if (this.state === s) this.state = null;
      return;
    }
    s.aborted = true;
    s.lifecycleController?.abort();
    s.currentFetches.forEach((controller) => controller.abort());
    s.currentFetches.clear();
    s.bootstrapChunks.clear();
    this.clearInitialSeekInterval(s);
    if (s.seekDebounceTimeout !== null) {
      clearTimeout(s.seekDebounceTimeout);
      s.seekDebounceTimeout = null;
    }
    s.removeVideoListeners?.();
    s.removeVideoListeners = null;
    s.cryptoWorker?.terminate();
    s.transmuxWorker?.terminate();

    if (s.mediaSource.readyState === 'open') {
      try {
        for (const sourceBuffer of Array.from(s.mediaSource.sourceBuffers)) {
          s.mediaSource.removeSourceBuffer(sourceBuffer);
        }
      } catch (error) {
        console.warn('[VideoStream] Error removing source buffers during destroy:', error);
      }
    }
    s.sourceBuffers?.clear();
    s.codecStrings?.clear();

    if (this.ownsVideoSource(s.videoElement, s.videoUrl)) {
      try {
        s.videoElement.removeAttribute('src');
        s.videoElement.load();
      } catch {
        /* element may already be detached */
      }
    }
    URL.revokeObjectURL(s.videoUrl);
    s.fdk?.fill(0);
    s.baseNonce?.fill(0);
    s.gdriveToken = null;
    s.shareUuid = null;
    s.sharePassword = '';
    if (this.state === s) this.state = null;
  }

  // ---------------------------------------------------------------------------
  // Phase 4.1 -- Injection Loop (demand-driven buffering)
  // ---------------------------------------------------------------------------

  /**
   * Attaches the 'timeupdate' and 'seeking' event listeners to the video
   * element. The listeners are registered outside Angular's zone to avoid
   * triggering change detection on every video clock tick.
   */
  private attachVideoListeners(s: StreamState, videoElement: HTMLVideoElement): void {
    const onTimeupdate = () => {
      this.onTimeupdateTick(s, videoElement);
    };
    const onSeeking = () => {
      this.isSeeking.set(true);

      if (s.seekDebounceTimeout) {
        clearTimeout(s.seekDebounceTimeout);
      }
      s.seekDebounceTimeout = setTimeout(() => {
        s.seekDebounceTimeout = null;
        this.onSeek(s, videoElement);
      }, 300);
    };

    const onWaiting = () => this.isBuffering.set(true);
    const onPlaying = () => this.isBuffering.set(false);
    const onCanPlay = () => this.isBuffering.set(false);
    const onError = () => {
      if (environment.logs.transmuxer) {
        console.error('[VideoStream] HTMLMediaElement error', {
          code: videoElement.error?.code ?? null,
          message: videoElement.error?.message ?? null,
          readyState: videoElement.readyState,
          networkState: videoElement.networkState,
          seekGeneration: s.seekGeneration,
          isSeeking: this.isSeeking(),
          mediaSourceReadyState: s.mediaSource.readyState,
        });
      }

      if (s.aborted || this.state !== s) return;
      if (this.isSeeking() || s.seekDebounceTimeout !== null) return;
      this.failStream(s, 'Falha ao reproduzir o vídeo.');
    };

    videoElement.addEventListener('timeupdate', onTimeupdate);
    videoElement.addEventListener('seeking', onSeeking);
    videoElement.addEventListener('waiting', onWaiting);
    videoElement.addEventListener('playing', onPlaying);
    videoElement.addEventListener('canplay', onCanPlay);
    videoElement.addEventListener('error', onError);

    s.removeVideoListeners = () => {
      videoElement.removeEventListener('timeupdate', onTimeupdate);
      videoElement.removeEventListener('seeking', onSeeking);
      videoElement.removeEventListener('waiting', onWaiting);
      videoElement.removeEventListener('playing', onPlaying);
      videoElement.removeEventListener('canplay', onCanPlay);
      videoElement.removeEventListener('error', onError);
    };
  }

  /**
   * Called on every 'timeupdate' event (approximately every 250ms).
   *
   * Two jobs:
   *   1. Decide whether to fetch the next chunk (injection loop).
   *   2. Evict stale SourceBuffer ranges (garbage collection).
   */
  private onTimeupdateTick(s: StreamState, videoElement: HTMLVideoElement): void {
    if (
      s.aborted ||
      this.isSeeking() ||
      s.activeDownloads >= 2 ||
      s.nextChunkIndex >= s.totalChunks
    )
      return;

    const currentTime = videoElement.currentTime;
    const bufferedAhead = this.computeBufferedAhead(s, currentTime);
    const urgentBuffer =
      s.rangeLatencyMs === null
        ? MAX_URGENT_BUFFER_SECONDS
        : Math.max(1, Math.min(MAX_URGENT_BUFFER_SECONDS, s.rangeLatencyMs / 500));
    // Prioritize the next playable chunk when starting, seeking, or recovering from a stall.
    const parallelRanges = bufferedAhead < urgentBuffer ? 1 : 2;
    // -- Injection decision -------------------------------------------------
    // While the buffer is starving and we have available network pipeline slots,
    // queue up the next block of chunks immediately.
    while (bufferedAhead < BUFFER_AHEAD_SECONDS && s.activeDownloads < parallelRanges) {
      if (s.nextChunkIndex >= s.totalChunks || s.aborted) break;
      this.scheduleNextChunk(s, videoElement);
    }

    // -- GC decision --------------------------------------------------------
    // Serialize GC removes through the processLock to prevent race conditions
    // where a removeRange fires updateend that triggers a pending appendBuffer.
    if (currentTime > GC_BEHIND_SECONDS) {
      const generation = s.seekGeneration;
      s.processLock = s.processLock.then(() => {
        if (s.aborted || s.seekGeneration !== generation) return;
        return this.evictStaleRanges(s, currentTime, generation).catch(() => {});
      });
    }
  }

  /**
   * Returns how many seconds of video are buffered strictly ahead of the
   * current playhead position.
   */
  private computeBufferedAhead(s: StreamState, currentTime: number): number {
    if (s.sourceBuffers.size === 0) return 0;

    // HTMLMediaElement.buffered reflects the intersection of active MSE tracks.
    const buffered = s.videoElement.buffered;
    let contiguousEnd = currentTime;
    for (let r = 0; r < buffered.length; r++) {
      if (buffered.end(r) <= contiguousEnd) continue;
      if (buffered.start(r) - contiguousEnd > 0.5) break;
      contiguousEnd = buffered.end(r);
    }
    return contiguousEnd - currentTime;
  }

  /**
   * Kicks off the download -> decrypt -> transmux -> append pipeline for the
   * chunk at s.nextChunkIndex. Each HTTP response can be processed immediately in order.
   */
  private scheduleNextChunk(s: StreamState, videoElement: HTMLVideoElement): void {
    if (s.aborted || s.nextChunkIndex >= s.totalChunks) return;

    const chunkIndex = s.nextChunkIndex++;
    const generation = s.seekGeneration;
    s.activeDownloads++;

    const cachedChunk = s.bootstrapChunks.get(chunkIndex);
    s.bootstrapChunks.delete(chunkIndex);
    const rangeStart = s.dataOffset + chunkIndex * (KASUMI_CHUNK_SIZE + MAC_SIZE);
    const chunkBytes = Math.min(
      KASUMI_CHUNK_SIZE,
      s.plaintextSize - chunkIndex * KASUMI_CHUNK_SIZE,
    );
    const rangeEnd = rangeStart + chunkBytes + MAC_SIZE - 1;

    const controller = new AbortController();
    s.currentFetches.add(controller);

    // Fire the network request immediately (runs in parallel with other fetches).
    // The catchall at the end prevents an unhandled rejection if this pipeline is discarded
    // by a seek/retry generation check before runChunkPipeline gets a chance to await it.
    const rangeStarted = performance.now();
    const rawFetch = cachedChunk
      ? Promise.resolve(cachedChunk)
      : this.fetchRange(
          s.file.id,
          rangeStart,
          rangeEnd,
          controller,
          s,
          s.shareUuid,
          undefined,
          s.sharePassword,
        );
    const fetchPromise = rawFetch.then((blob) => {
      if (!cachedChunk && !s.aborted && s.seekGeneration === generation) {
        const elapsed = performance.now() - rangeStarted;
        s.rangeLatencyMs =
          s.rangeLatencyMs === null ? elapsed : s.rangeLatencyMs * 0.7 + elapsed * 0.3;
      }
      return blob.arrayBuffer();
    });
    // Register a no-op rejection handler on BOTH legs of the chain so that if seek aborts the request
    // before the processLock lambda runs, the engine never sees an unhandled Promise rejection.
    rawFetch.catch(() => {});
    fetchPromise.catch(() => {});

    // Chain the processing of this fetch strictly after previous chunks have been processed.
    // The generation check at the start of runChunkPipeline ensures stale pipelines self-discard.
    const capturedGeneration = generation;
    const pipelinePromise = s.processLock.then(() => {
      // If a seek/retry happened while we were waiting in the lock queue, discard silently
      if (s.seekGeneration !== capturedGeneration || s.aborted) return;
      return this.runChunkPipeline(s, capturedGeneration, chunkIndex, fetchPromise, videoElement);
    });

    // Update processLock for the next chunk to chain after this one.
    // Use a catch-suppressed version to prevent rejection from breaking the next pipeline.
    s.processLock = pipelinePromise.then(
      () => {},
      () => {},
    );

    pipelinePromise
      .then(() => {
        // Guard: if a seek happened while we were processing, don't modify the new stream's counters.
        if (s.seekGeneration !== capturedGeneration) return;
        s.activeDownloads--;
        s.currentFetches.delete(controller);
        this.bufferProgress.set(Math.round((s.nextChunkIndex / s.totalChunks) * 100));
        this.signalEndOfStreamIfComplete(s);
        // Immediately check if another chunk is needed.
        this.onTimeupdateTick(s, videoElement);
      })
      .catch((err) => {
        // Guard: if a seek happened, the counter was already reset — don't double-decrement.
        if (s.seekGeneration === capturedGeneration) {
          s.activeDownloads--;
          s.currentFetches.delete(controller);
        }
        if (!s.aborted && err?.name !== 'AbortError' && s.seekGeneration === capturedGeneration) {
          if (
            (err?.name === 'SourceBufferAppendError' || err?.message === 'Erro no appendBuffer.') &&
            (s.recoveryContext?.appendRestartsRemaining ?? 0) > 0
          ) {
            s.recoveryContext!.appendRestartsRemaining--;
            console.warn(
              '[VideoStream] Append error detected! Advancing playhead by 1 second to bypass corrupted chunk.',
              err,
            );
            void this.initializeStreamAttempt(
              videoElement,
              s.file,
              videoElement.currentTime + 1,
              s.recoveryContext,
            );
          } else {
            this.failStream(s, err?.message ?? 'Erro no pipeline de chunk.');
          }
        }
      });
  }

  /**
   * Download, decrypt, transmux, and append a single chunk.
   */
  private async runChunkPipeline(
    s: StreamState,
    generation: number,
    chunkIndex: number,
    fetchPromise: Promise<ArrayBuffer>,
    videoElement: HTMLVideoElement,
  ): Promise<void> {
    if (s.aborted || s.seekGeneration !== generation) return; // Stale before wait

    // Wait for the parallel download to finish
    const chunk = await fetchPromise;

    if (s.aborted || s.seekGeneration !== generation) return; // Stale after wait

    const decrypted = await this.sendToCryptoWorker(s, chunk, chunkIndex);
    if (s.aborted || s.seekGeneration !== generation) return;

    const { segments } = await this.sendToTransmuxWorker(
      s,
      decrypted,
      chunkIndex,
      chunkIndex === s.totalChunks - 1,
    );
    if (s.aborted || s.seekGeneration !== generation) return;

    for (const seg of segments ?? []) {
      const sb = s.sourceBuffers.get(seg.id);
      if (sb) {
        await this.appendToSourceBuffer(s, generation, sb, seg.buffer, videoElement);
        if (s.aborted || s.seekGeneration !== generation) return;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 4.2 -- Seeking (jump to arbitrary playhead position)
  // ---------------------------------------------------------------------------

  /**
   * Called when the user seeks to a new position in the video.
   */
  private onSeek(s: StreamState, videoElement: HTMLVideoElement): void {
    if (s.aborted) return;

    const seekTime = videoElement.currentTime;

    // Check if we are seeking within the already buffered range.
    // If so, we do not need to abort the current pipeline or start a new seek generation.
    // The browser will seamlessly play from the cache and onTimeupdateTick will naturally
    // resume fetching from the exact chunk it left off at.
    // A native decoder error invalidates the buffered fast path even when the
    // MSE ranges still contain the requested time.
    let alreadyBuffered = videoElement.error == null && s.sourceBuffers.size > 0;
    for (const sb of s.sourceBuffers.values()) {
      let covered = false;
      for (let r = 0; r < sb.buffered.length; r++) {
        if (sb.buffered.start(r) <= seekTime + 0.5 && sb.buffered.end(r) > seekTime) {
          covered = true;
          break;
        }
      }
      if (!covered) {
        alreadyBuffered = false;
        break;
      }
    }

    if (alreadyBuffered) {
      this.isSeeking.set(false);
      this.onTimeupdateTick(s, videoElement);
      return;
    }

    // -- Seek target is outside buffer. Abort in-flight HTTP. ----------------
    this.isSeeking.set(true);
    s.currentFetches.forEach((c) => c.abort());
    s.currentFetches.clear();
    s.activeDownloads = 0;
    s.processLock = Promise.resolve();

    // -- Invalidate any in-flight worker callbacks. --------------------------
    s.seekGeneration++;
    const generation = s.seekGeneration;

    const duration = s.videoDuration > 0 ? s.videoDuration : videoElement.duration;
    void this.clearAndResume(s, generation, seekTime, duration, videoElement).catch(
      (err: unknown) => {
        if (s.aborted || s.seekGeneration !== generation) return;
        this.error.set(errorMessage(err, 'Erro desconhecido no streaming.'));
        this.isSeeking.set(false);
      },
    );
  }

  private async clearAndResume(
    s: StreamState,
    generation: number,
    seekTime: number,
    duration: number,
    videoElement: HTMLVideoElement,
  ): Promise<void> {
    if (s.sourceBuffers.size === 0 || (s.mediaSource.readyState as string) === 'closed') {
      if (!s.aborted && s.seekGeneration === generation) {
        this.isSeeking.set(false);
      }
      return;
    }

    // Wait until all ongoing appendBuffer or remove operations complete on all source buffers.
    for (const sb of s.sourceBuffers.values()) {
      await this.waitForSourceBufferIdle(sb, s.lifecycleController?.signal);
    }
    if (s.aborted || s.seekGeneration !== generation) return;

    // Only remove content that is strictly behind the seek window (GC before seekTime).
    // We deliberately PRESERVE everything that is buffered AHEAD of seekTime.
    const keepStart = Math.max(0, seekTime - GC_BEHIND_SECONDS);

    for (const sb of s.sourceBuffers.values()) {
      if (keepStart > 0 && sb.buffered.length > 0 && sb.buffered.start(0) < keepStart) {
        await this.removeRange(s, sb, 0, keepStart);
        if (s.aborted || s.seekGeneration !== generation) return;
      }
    }

    // MP4Box chooses the byte and timeline reconstruction boundary.
    const seekResult = await this.sendSeekToTransmuxWorker(s, seekTime, generation);
    if (s.aborted || s.seekGeneration !== generation) return;

    const clearFrom = Math.max(0, Math.min(seekTime, seekResult.resumeTime));
    const chunkStart = seekResult.chunkIndex * KASUMI_CHUNK_SIZE;
    if (environment.logs.transmuxer) {
      console.log('[VideoStream] Seek resync:', {
        generation,
        requestedTime: seekTime,
        resumeTime: seekResult.resumeTime,
        exactOffset: seekResult.exactOffset,
        chunkIndex: seekResult.chunkIndex,
        chunkStart,
        offsetInsideChunk: seekResult.exactOffset - chunkStart,
      });
    }

    for (const sb of s.sourceBuffers.values()) {
      const mediaSourceEnded = s.mediaSource.readyState === 'ended';
      const hasForwardRange =
        sb.buffered.length > 0 && sb.buffered.end(sb.buffered.length - 1) > clearFrom;
      if (mediaSourceEnded || hasForwardRange) {
        await this.removeRange(
          s,
          sb,
          clearFrom,
          (duration || (s.totalChunks * KASUMI_CHUNK_SIZE) / (1 * 1024 * 1024)) + 1,
        );
        if (s.aborted || s.seekGeneration !== generation) return;
      }
    }

    if (s.mediaSource.readyState !== 'open') {
      throw new Error('MediaSource indisponivel apos a limpeza do seek.');
    }

    // Reset each idle MSE parser before re-entering the RAP-aligned sequence.
    for (const sb of s.sourceBuffers.values()) {
      if (s.aborted || s.seekGeneration !== generation) return;
      if (s.mediaSource.readyState === 'open' && !sb.updating) {
        sb.abort();
      }
    }

    s.nextChunkIndex = Math.min(seekResult.chunkIndex, s.totalChunks - 1);

    this.isSeeking.set(false);

    // Resume buffering from the seek target chunk.
    this.scheduleNextChunk(s, videoElement);
  }

  // ---------------------------------------------------------------------------
  // Phase 4.3 -- Garbage Collection (eviction of stale SourceBuffer ranges)
  // ---------------------------------------------------------------------------

  /**
   * Evicts SourceBuffer content that is older than GC_BEHIND_SECONDS relative
   * to the current playhead. Called from onTimeupdateTick.
   */
  private async evictStaleRanges(
    s: StreamState,
    currentTime: number,
    generation: number = s.seekGeneration,
  ): Promise<void> {
    if (
      s.aborted ||
      s.seekGeneration !== generation ||
      s.isRemoving ||
      s.mediaSource.readyState !== 'open'
    )
      return;

    const evictUpTo = currentTime - GC_BEHIND_SECONDS;
    if (evictUpTo <= 0) return;

    for (const sb of s.sourceBuffers.values()) {
      if (s.aborted || s.seekGeneration !== generation) return;
      if (sb.updating) continue;
      if (sb.buffered.length === 0 || sb.buffered.start(0) >= evictUpTo) continue;

      try {
        await this.removeRange(s, sb, 0, evictUpTo);
        if (s.aborted || s.seekGeneration !== generation) return;
      } catch (err) {
        // ignore GC errors
      }
    }
  }

  private removeRange(s: StreamState, sb: SourceBuffer, start: number, end: number): Promise<void> {
    const mediaSourceEnded = s.mediaSource.readyState === 'ended';
    if (!sb || s.mediaSource.readyState === 'closed' || sb.updating) return Promise.resolve();

    s.isRemoving = true;
    return this.removeRangeRaw(
      sb,
      start,
      end,
      s.lifecycleController?.signal,
      SOURCE_BUFFER_OPERATION_TIMEOUT_MS,
      mediaSourceEnded,
    )
      .catch((error) => {
        if (error?.name === 'SourceBufferRemoveError') {
          throw new Error('SourceBuffer error during remove.');
        }
        throw error;
      })
      .finally(() => {
        s.isRemoving = false;
      });
  }

  // ---------------------------------------------------------------------------
  // Bootstrap (Phase 3)
  // ---------------------------------------------------------------------------

  private readTopLevelBoxHeader(
    buffer: ArrayBuffer,
    offset: number,
  ): { type: number; size: number } | null {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > buffer.byteLength - 8) return null;
    const view = new DataView(buffer);
    const size32 = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    if (size32 === 1) {
      if (offset > buffer.byteLength - 16) return null;
      const high = view.getUint32(offset + 8);
      if (high > 0x1fffff) return null;
      const size = high * 0x1_0000_0000 + view.getUint32(offset + 12);
      return Number.isSafeInteger(size) && size >= 16 ? { type, size } : null;
    }
    return size32 >= 8 ? { type, size: size32 } : null;
  }

  private walkTopLevelBoxes(
    buffer: ArrayBuffer,
    offset = 0,
    fileStart = 0,
    plaintextSize = Number.MAX_SAFE_INTEGER,
  ): { moov: { offset: number; size: number } | null; nextTopLevelOffset: number | null } {
    const absent = { moov: null, nextTopLevelOffset: null };
    if (
      !Number.isSafeInteger(plaintextSize) ||
      !Number.isSafeInteger(fileStart) ||
      fileStart < 0 ||
      buffer.byteLength > plaintextSize - fileStart
    )
      return absent;
    while (offset <= buffer.byteLength - 8) {
      const header = this.readTopLevelBoxHeader(buffer, offset);
      if (!header) return absent;
      if (header.type === MOOV_FOURCC)
        return { moov: { offset, size: header.size }, nextTopLevelOffset: null };
      // Only a complete, bounded header can establish the next global box boundary.
      if (header.size > plaintextSize - fileStart - offset) return absent;
      if (header.size > buffer.byteLength - offset)
        return { moov: null, nextTopLevelOffset: fileStart + offset + header.size };

      offset += header.size;
    }
    return {
      moov: null,
      nextTopLevelOffset: offset === buffer.byteLength ? fileStart + offset : null,
    };
  }

  private hasEbmlHeader(buffer: ArrayBuffer): boolean {
    return buffer.byteLength >= 4 && new DataView(buffer).getUint32(0) === EBML_HEADER;
  }

  private async bootstrapLastChunk(s: StreamState): Promise<void> {
    if (!Number.isSafeInteger(s.plaintextSize) || s.plaintextSize <= 0)
      throw new Error('Metadados MP4 invalidos (tamanho fora dos limites).');
    // 1. We ALWAYS download chunk 0 first since we need the real ftyp box from the beginning of the file.
    const firstEncryptedBytes = MAC_SIZE + Math.min(KASUMI_CHUNK_SIZE, s.plaintextSize);
    const firstRangeStart = s.dataOffset;
    const firstRangeEnd = firstRangeStart + firstEncryptedBytes - 1;
    if (environment.logs.transmuxer) console.log('[VideoStream] Bootstrap: downloading chunk 0...');

    const controller0 = new AbortController();
    s.currentFetches.add(controller0);
    let blob0: Blob;
    try {
      const cachedChunk = s.bootstrapChunks.get(0);
      s.bootstrapChunks.delete(0);
      blob0 =
        cachedChunk ??
        (await this.fetchRange(
          s.file.id,
          firstRangeStart,
          firstRangeEnd,
          controller0,
          s,
          s.shareUuid,
          undefined,
          s.sharePassword,
        ));
    } finally {
      s.currentFetches.delete(controller0);
    }
    if (s.aborted) return;
    const buf0 = await blob0.arrayBuffer();
    if (environment.logs.transmuxer)
      console.log('[VideoStream] Decrypting chunk 0 for bootstrap...');
    const decryptedChunk0 = await this.sendToCryptoWorker(s, buf0, 0);
    if (s.aborted) return;
    if (this.hasEbmlHeader(decryptedChunk0)) {
      throw new Error(UNSUPPORTED_STREAMING_FORMAT_MESSAGE);
    }

    const len0 = decryptedChunk0.byteLength;
    const layout = this.walkTopLevelBoxes(decryptedChunk0, 0, 0, s.plaintextSize);
    const topLevelMoov = layout.moov;
    const moovOffsetInChunk0 = topLevelMoov?.offset ?? -1;
    const moovSizeInChunk0 = topLevelMoov?.size ?? 0;

    if (
      moovOffsetInChunk0 !== -1 &&
      moovSizeInChunk0 > Number.MAX_SAFE_INTEGER - moovOffsetInChunk0
    )
      throw new Error('Metadados MP4 invalidos (tamanho do moov fora dos limites).');
    if (moovOffsetInChunk0 !== -1 && moovSizeInChunk0 > s.plaintextSize - moovOffsetInChunk0)
      throw new Error('Metadados MP4 invalidos (moov fora dos limites do arquivo).');
    const moovEndExclusive = moovOffsetInChunk0 === -1 ? -1 : moovOffsetInChunk0 + moovSizeInChunk0;
    const secondChunkEnd = Math.min(s.plaintextSize, 2 * KASUMI_CHUNK_SIZE);
    const moovCrossesIntoChunk1 =
      moovOffsetInChunk0 !== -1 &&
      Number.isSafeInteger(moovEndExclusive) &&
      moovEndExclusive > len0 &&
      moovEndExclusive <= secondChunkEnd &&
      s.totalChunks >= 2;

    if (moovOffsetInChunk0 !== -1 && moovEndExclusive > secondChunkEnd) {
      throw new Error('Metadados MP4 invalidos (moov exige mais de um chunk de continuacao).');
    }

    let initData: { id: number; codecString: string; buffer: ArrayBuffer }[] | undefined;
    let videoDuration: number | undefined;
    let initialSegments: TransmuxSegment[] | undefined;

    if (moovOffsetInChunk0 !== -1 && moovEndExclusive <= len0) {
      // --- Fast-Start MP4: moov is in chunk 0 ---
      if (environment.logs.transmuxer)
        console.log(
          '[VideoStream] Bootstrap: moov found in chunk 0 (Fast-Start MP4) at offset:',
          moovOffsetInChunk0,
          'size:',
          moovSizeInChunk0,
        );
      const isOnlyChunk = s.totalChunks === 1;
      const res = await this.sendBootstrapToTransmuxWorker(
        s,
        decryptedChunk0,
        null,
        undefined,
        isOnlyChunk,
      );
      initData = res.initData;
      videoDuration = res.videoDuration;
      initialSegments = res.segments;
      // Mark chunk 0 as already processed so scheduleNextChunk starts at chunk 1.
      s.nextChunkIndex = 1;
    } else if (moovCrossesIntoChunk1) {
      // --- Boundary-crossing MP4: feed the complete plaintext chunk 1 incrementally. ---
      const continuationChunkPlaintextBytes = secondChunkEnd - KASUMI_CHUNK_SIZE;
      const continuationChunkEncryptedBytes = MAC_SIZE + continuationChunkPlaintextBytes;
      const continuationRangeStart = s.dataOffset + KASUMI_CHUNK_SIZE + MAC_SIZE;
      const continuationRangeEnd = continuationRangeStart + continuationChunkEncryptedBytes - 1;
      if (environment.logs.transmuxer)
        console.log(
          '[VideoStream] Bootstrap: moov crosses chunk 0 into chunk 1; downloading continuation.',
        );

      const continuationController = new AbortController();
      s.currentFetches.add(continuationController);
      let continuationBlob: Blob;
      try {
        continuationBlob = await this.fetchRange(
          s.file.id,
          continuationRangeStart,
          continuationRangeEnd,
          continuationController,
          s,
          s.shareUuid,
          undefined,
          s.sharePassword,
        );
      } finally {
        s.currentFetches.delete(continuationController);
      }
      if (s.aborted) return;

      const continuationBuffer = await continuationBlob.arrayBuffer();
      const decryptedChunk1 = await this.sendToCryptoWorker(s, continuationBuffer, 1);
      if (s.aborted) return;

      const res = await this.sendBootstrapToTransmuxWorker(
        s,
        decryptedChunk0,
        decryptedChunk1,
        KASUMI_CHUNK_SIZE,
        s.totalChunks === 2,
      );
      initData = res.initData;
      videoDuration = res.videoDuration;
      initialSegments = res.segments;
      // Bootstrap consumed chunks 0 and 1; normal streaming starts at chunk 2.
      s.nextChunkIndex = 2;
    } else {
      // --- Standard MP4: moov is in the last chunk ---
      if (environment.logs.transmuxer)
        console.log('[VideoStream] Bootstrap: moov NOT in chunk 0. Downloading last chunk...');
      const lastChunkIndex = s.totalChunks - 1;
      const lastChunkGlobalStart = lastChunkIndex * KASUMI_CHUNK_SIZE;
      const tailStart = layout.nextTopLevelOffset;
      if (tailStart === null)
        throw new Error('Metadados de video nao encontrados (moov atom ausente).');
      if (
        !Number.isSafeInteger(lastChunkGlobalStart) ||
        tailStart < lastChunkGlobalStart ||
        tailStart >= s.plaintextSize
      )
        throw new Error('Metadados MP4 invalidos (tail estrutural fora do ultimo chunk).');
      const lastPlaintextBytes = s.plaintextSize - lastChunkGlobalStart;
      const lastEncryptedBytes = MAC_SIZE + lastPlaintextBytes;
      const lastRangeStart = s.dataOffset + lastChunkIndex * (KASUMI_CHUNK_SIZE + MAC_SIZE);
      const lastRangeEnd = lastRangeStart + lastEncryptedBytes - 1;
      if (environment.logs.transmuxer)
        console.log(
          '[VideoStream] Bootstrap last chunk idx:',
          lastChunkIndex,
          'rangeStart:',
          lastRangeStart,
          'rangeEnd:',
          lastRangeEnd,
        );

      const controller = new AbortController();
      s.currentFetches.add(controller);
      let encChunkBlob: Blob;
      try {
        encChunkBlob = await this.fetchRange(
          s.file.id,
          lastRangeStart,
          lastRangeEnd,
          controller,
          s,
          s.shareUuid,
          undefined,
          s.sharePassword,
        );
      } finally {
        s.currentFetches.delete(controller);
      }
      if (s.aborted) return;
      if (environment.logs.transmuxer)
        console.log('[VideoStream] Bootstrap last chunk download size:', encChunkBlob.size);
      const encChunkBuffer = await encChunkBlob.arrayBuffer();

      if (environment.logs.transmuxer) console.log('[VideoStream] Decrypting last chunk...');
      const decryptedLast = await this.sendToCryptoWorker(s, encChunkBuffer, lastChunkIndex);
      if (s.aborted) return;

      const tailMoov = this.walkTopLevelBoxes(
        decryptedLast,
        tailStart - lastChunkGlobalStart,
        lastChunkGlobalStart,
        s.plaintextSize,
      ).moov;
      if (
        !tailMoov ||
        tailMoov.size > decryptedLast.byteLength - tailMoov.offset ||
        tailMoov.size > s.plaintextSize - lastChunkGlobalStart - tailMoov.offset
      ) {
        throw new Error('Metadados de video nao encontrados (moov atom ausente).');
      }
      const { offset: moovOffsetInLast, size: moovSizeInLast } = tailMoov;

      if (environment.logs.transmuxer)
        console.log(
          '[VideoStream] Bootstrap: moov found in last chunk at offset:',
          moovOffsetInLast,
          'size:',
          moovSizeInLast,
        );
      const moovBytes = decryptedLast.slice(moovOffsetInLast, moovOffsetInLast + moovSizeInLast);
      const realMoovOffset = lastChunkGlobalStart + moovOffsetInLast;

      const res = await this.sendBootstrapToTransmuxWorker(
        s,
        decryptedChunk0,
        moovBytes,
        realMoovOffset,
      );
      initData = res.initData;
      videoDuration = res.videoDuration;
      initialSegments = res.segments;

      // Replay the first chunk through the normal pipeline and reuse the tail read for moov.
      s.bootstrapChunks.set(0, blob0);
      s.bootstrapChunks.set(lastChunkIndex, encChunkBlob);
      s.nextChunkIndex = 0;
    }

    if (environment.logs.transmuxer)
      console.log(
        '[VideoStream] Transmux result initData tracks:',
        initData?.length,
        'duration:',
        videoDuration,
      );
    if (s.aborted) return;

    if (videoDuration && videoDuration > 0) {
      s.videoDuration = videoDuration;
      try {
        s.mediaSource.duration = videoDuration;
      } catch (e) {
        // ignore
      }

      // Check for originalBitrateWarning: sizeBytes / duration > 5MB/s
      const bitrate = s.file.sizeBytes / videoDuration;
      this.originalBitrateWarning.set(bitrate > 5 * 1024 * 1024);
    }

    if (initData && initData.length > 0) {
      for (const track of initData) {
        if (!s.sourceBuffers.has(track.id)) {
          try {
            if (environment.logs.transmuxer)
              console.log(
                '[VideoStream] Adding SourceBuffer for track:',
                track.id,
                'codec:',
                track.codecString,
              );
            const sb = s.mediaSource.addSourceBuffer(track.codecString);
            s.sourceBuffers.set(track.id, sb);
            s.codecStrings.set(track.id, track.codecString);
          } catch (e) {
            console.error(
              '[VideoStream] Failed to add SourceBuffer for track',
              track.id,
              track.codecString,
              e,
            );
            throw e;
          }
        }
        const sb = s.sourceBuffers.get(track.id);
        if (sb) {
          await this.appendToSourceBufferRaw(sb, track.buffer, s.lifecycleController?.signal);
        }
      }

      if (initialSegments && initialSegments.length > 0) {
        if (environment.logs.transmuxer)
          console.log(
            '[VideoStream] Appending',
            initialSegments.length,
            'segments generated during bootstrap',
          );
        for (const seg of initialSegments) {
          const sb = s.sourceBuffers.get(seg.id);
          if (sb && seg.buffer.byteLength > 0) {
            await this.appendToSourceBufferRaw(sb, seg.buffer, s.lifecycleController?.signal);
          }
        }
      }
    } else {
      throw new Error('Nenhuma faixa de audio ou video encontrada.');
    }

    this.signalEndOfStreamIfComplete(s);
  }

  // ---------------------------------------------------------------------------
  // Worker communication helpers
  // ---------------------------------------------------------------------------

  private waitForWorkerResponse<T>(
    worker: Worker,
    signal: AbortSignal | undefined,
    response: (data: Record<string, unknown>) => { value: T } | { error: Error } | null,
    send: () => void,
    workerError: string,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timeoutId: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        worker.removeEventListener('message', onMessage);
        worker.removeEventListener('error', onError);
        worker.removeEventListener('messageerror', onMessageError);
        signal?.removeEventListener('abort', onAbort);
        if (timeoutId !== null) clearTimeout(timeoutId);
      };
      const finishResolve = (value: T) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const finishReject = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onMessage = (event: MessageEvent) => {
        try {
          if (!event.data || typeof event.data !== 'object') return;
          const result = response(event.data as Record<string, unknown>);
          if (!result) return;
          if ('error' in result) finishReject(result.error);
          else finishResolve(result.value);
        } catch (error) {
          finishReject(error);
        }
      };
      const onError = () => finishReject(new Error(workerError));
      const onMessageError = () => finishReject(new Error(workerError));
      const onAbort = () => finishReject(this.createAbortError());

      if (signal?.aborted) {
        onAbort();
        return;
      }

      worker.addEventListener('message', onMessage);
      worker.addEventListener('error', onError);
      worker.addEventListener('messageerror', onMessageError);
      signal?.addEventListener('abort', onAbort, { once: true });
      timeoutId = setTimeout(() => {
        const error = Object.assign(
          new Error('Tempo limite excedido aguardando resposta do worker.'),
          { name: 'WorkerResponseTimeoutError' },
        );
        finishReject(error);
      }, WORKER_RESPONSE_TIMEOUT_MS);

      try {
        send();
      } catch (error) {
        finishReject(error);
      }
    });
  }

  private sendToCryptoWorker(
    s: StreamState,
    encryptedChunk: ArrayBuffer,
    chunkIndex: number,
  ): Promise<ArrayBuffer> {
    return this.waitForWorkerResponse<ArrayBuffer>(
      s.cryptoWorker,
      s.lifecycleController?.signal,
      (data) => {
        if (data.chunkIndex !== chunkIndex) return null;
        if (data.type === 'CHUNK_DECRYPTED') return { value: data.decryptedChunk as ArrayBuffer };
        return {
          error: new Error(
            typeof data.message === 'string' && data.message
              ? data.message
              : 'Crypto worker error.',
          ),
        };
      },
      () => {
        const fdkCopy = s.fdk.slice();
        const baseNonceCopy = s.baseNonce.slice();
        try {
          s.cryptoWorker.postMessage(
            {
              type: 'DECRYPT_CHUNK',
              encryptedChunk,
              fdk: fdkCopy.buffer,
              baseNonce: baseNonceCopy.buffer,
              associatedData: s.associatedData.buffer,
              chunkIndex,
            },
            [encryptedChunk, fdkCopy.buffer, baseNonceCopy.buffer],
          );
        } catch (error) {
          fdkCopy.fill(0);
          baseNonceCopy.fill(0);
          throw error;
        }
      },
      'Falha no processamento criptográfico do vídeo.',
    );
  }

  private sendBootstrapToTransmuxWorker(
    s: StreamState,
    chunk0: ArrayBuffer,
    moovBytes: ArrayBuffer | null,
    moovOffset?: number,
    isLastChunk: boolean = false,
  ): Promise<{
    initData?: { id: number; codecString: string; buffer: ArrayBuffer }[];
    videoDuration?: number;
    segments?: TransmuxSegment[];
  }> {
    return this.waitForWorkerResponse<{
      initData?: { id: number; codecString: string; buffer: ArrayBuffer }[];
      videoDuration?: number;
      segments?: TransmuxSegment[];
    }>(
      s.transmuxWorker,
      s.lifecycleController?.signal,
      (data) => {
        if (data.type === 'BOOTSTRAP_COMPLETE') {
          return {
            value: {
              initData: data.initData as
                { id: number; codecString: string; buffer: ArrayBuffer }[] | undefined,
              videoDuration: data.videoDuration as number | undefined,
              segments: data.segments as TransmuxSegment[] | undefined,
            },
          };
        }
        if (data.type === 'ERROR') {
          return {
            error: new Error(
              typeof data.message === 'string' && data.message
                ? data.message
                : 'Transmux bootstrap error.',
            ),
          };
        }
        return null;
      },
      () => {
        const transferables: Transferable[] = [chunk0];
        if (moovBytes) transferables.push(moovBytes);
        s.transmuxWorker.postMessage(
          {
            type: 'BOOTSTRAP',
            chunk0,
            moovBytes,
            moovOffset,
            isLastChunk,
          },
          transferables,
        );
      },
      'Falha no processamento do vídeo.',
    );
  }

  private sendSeekToTransmuxWorker(
    s: StreamState,
    seekTime: number,
    generation: number,
  ): Promise<{ chunkIndex: number; resumeTime: number; exactOffset: number }> {
    return this.waitForWorkerResponse<{
      chunkIndex: number;
      resumeTime: number;
      exactOffset: number;
    }>(
      s.transmuxWorker,
      s.lifecycleController?.signal,
      (data) => {
        if (data.generation !== generation) return null;
        if (data.type === 'SEEK_COMPLETE') {
          return {
            value: {
              chunkIndex: data.chunkIndex as number,
              resumeTime: data.resumeTime as number,
              exactOffset: data.exactOffset as number,
            },
          };
        }
        if (data.type === 'ERROR') {
          return {
            error: new Error(
              typeof data.message === 'string' && data.message
                ? data.message
                : 'Transmux worker error.',
            ),
          };
        }
        return null;
      },
      () => s.transmuxWorker.postMessage({ type: 'SEEK', time: seekTime, generation }),
      'Falha no processamento do vídeo.',
    );
  }

  private sendToTransmuxWorker(
    s: StreamState,
    decryptedChunk: ArrayBuffer,
    chunkIndex: number,
    isLastChunk: boolean,
  ): Promise<{ segments: TransmuxSegment[] }> {
    return this.waitForWorkerResponse<{ segments: TransmuxSegment[] }>(
      s.transmuxWorker,
      s.lifecycleController?.signal,
      (data) => {
        if (data.chunkIndex !== chunkIndex) return null;
        if (data.type === 'CHUNK_TRANSMUXED') {
          return {
            value: {
              segments: data.segments as TransmuxSegment[],
            },
          };
        }
        return {
          error: new Error(
            typeof data.message === 'string' && data.message
              ? data.message
              : 'Transmux worker error.',
          ),
        };
      },
      () =>
        s.transmuxWorker.postMessage(
          {
            type: 'TRANSMUX_CHUNK',
            decryptedChunk,
            chunkIndex,
            isLastChunk,
          },
          [decryptedChunk],
        ),
      'Falha no processamento do vídeo.',
    );
  }

  // ---------------------------------------------------------------------------
  // SourceBuffer helpers
  // ---------------------------------------------------------------------------

  /**
   * Appends one ArrayBuffer to the SourceBuffer; awaits 'updateend'.
   * Recovers aggressively from QuotaExceededError by clearing old ranges and retrying.
   */
  private async appendToSourceBuffer(
    s: StreamState,
    generation: number,
    sb: SourceBuffer,
    buffer: ArrayBuffer,
    videoElement: HTMLVideoElement,
  ): Promise<void> {
    if (s.aborted || s.seekGeneration !== generation) return;
    if (!sb || (s.mediaSource.readyState as string) === 'closed') {
      throw new Error('SourceBuffer indisponivel (closed).');
    }

    let recoveryBudgetRemainingMs: number | null = null;
    while (!s.aborted && s.seekGeneration === generation) {
      if ((s.mediaSource.readyState as string) === 'closed') {
        throw new Error('SourceBuffer indisponivel (closed).');
      }
      try {
        const timeout =
          recoveryBudgetRemainingMs === null
            ? SOURCE_BUFFER_OPERATION_TIMEOUT_MS
            : Math.max(0, recoveryBudgetRemainingMs);
        if (timeout <= 0) throw this.createRecoveryTimeoutError();
        await this.waitForSourceBufferIdle(sb, s.lifecycleController?.signal, timeout);
        if (s.aborted || s.seekGeneration !== generation) return;
        await this.appendToSourceBufferRaw(
          sb,
          buffer,
          s.lifecycleController?.signal,
          recoveryBudgetRemainingMs === null
            ? SOURCE_BUFFER_OPERATION_TIMEOUT_MS
            : Math.max(0, recoveryBudgetRemainingMs),
        );
        return; // Success!
      } catch (err: unknown) {
        // QuotaExceededError may be thrown synchronously by appendBuffer() or via the error event.
        // We check both the original error and any wrapped variant.
        const isQuota =
          (err instanceof Error && err.name === 'QuotaExceededError') ||
          (typeof err === 'object' &&
            err !== null &&
            'isQuotaExceeded' in err &&
            (err as { isQuotaExceeded?: unknown }).isQuotaExceeded === true);
        if (isQuota) {
          if (s.aborted || s.seekGeneration !== generation) return;
          recoveryBudgetRemainingMs ??= SOURCE_BUFFER_RECOVERY_BUDGET_MS;
          if (recoveryBudgetRemainingMs <= 0) {
            throw this.createRecoveryTimeoutError();
          }
          // Try to evict old content behind the playhead first.
          const evictUpTo = Math.max(0, videoElement.currentTime - 2);
          if (evictUpTo > 0 && sb.buffered.length > 0 && sb.buffered.start(0) < evictUpTo) {
            const remaining = Math.max(0, recoveryBudgetRemainingMs);
            await this.waitForSourceBufferIdle(
              sb,
              s.lifecycleController?.signal,
              Math.min(SOURCE_BUFFER_OPERATION_TIMEOUT_MS, remaining),
            );
            if (s.aborted || s.seekGeneration !== generation) return;
            await this.removeRangeRaw(
              sb,
              0,
              evictUpTo,
              s.lifecycleController?.signal,
              Math.min(SOURCE_BUFFER_OPERATION_TIMEOUT_MS, Math.max(0, recoveryBudgetRemainingMs)),
            );
            if (s.aborted || s.seekGeneration !== generation) return;
            continue; // Retry append immediately after eviction
          }
          // Nothing to evict yet — the playhead is still at the beginning.
          // Wait for the video to play forward (pausing deadline countdown while paused), then retry.
          console.warn(
            '[VideoStream] SourceBuffer QuotaExceeded. Waiting for playback to free space...',
          );
          while (!s.aborted && s.seekGeneration === generation) {
            if (recoveryBudgetRemainingMs <= 0) throw this.createRecoveryTimeoutError();
            const wasPaused = videoElement.paused;
            const waitStart = Date.now();
            const waitMs = wasPaused
              ? SOURCE_BUFFER_RECOVERY_DELAY_MS
              : Math.min(SOURCE_BUFFER_RECOVERY_DELAY_MS, recoveryBudgetRemainingMs);
            await this.delay(waitMs, s.lifecycleController?.signal);
            if (!wasPaused && !videoElement.paused) {
              recoveryBudgetRemainingMs = Math.max(
                0,
                recoveryBudgetRemainingMs - (Date.now() - waitStart),
              );
            }
            if (recoveryBudgetRemainingMs <= 0) {
              throw this.createRecoveryTimeoutError();
            }
            if (s.aborted || s.seekGeneration !== generation) return;
            if ((s.mediaSource.readyState as string) === 'closed') break;
            const canEvict = videoElement.currentTime - 2;
            if (canEvict > 0 && sb.buffered.length > 0 && sb.buffered.start(0) < canEvict) {
              const waitRemaining = Math.max(0, recoveryBudgetRemainingMs);
              await this.waitForSourceBufferIdle(
                sb,
                s.lifecycleController?.signal,
                Math.min(SOURCE_BUFFER_OPERATION_TIMEOUT_MS, waitRemaining),
              );
              if (s.aborted || s.seekGeneration !== generation) return;
              await this.removeRangeRaw(
                sb,
                0,
                canEvict,
                s.lifecycleController?.signal,
                Math.min(
                  SOURCE_BUFFER_OPERATION_TIMEOUT_MS,
                  Math.max(0, recoveryBudgetRemainingMs),
                ),
              );
              if (s.aborted || s.seekGeneration !== generation) return;
              break; // Retry the outer while loop
            }
          }
        } else {
          throw err;
        }
      }
    }
  }

  private appendToSourceBufferRaw(
    sb: SourceBuffer,
    buffer: ArrayBuffer,
    signal?: AbortSignal,
    timeoutMs = SOURCE_BUFFER_OPERATION_TIMEOUT_MS,
  ): Promise<void> {
    return this.runSourceBufferOperation(
      sb,
      () => sb.appendBuffer(buffer),
      signal,
      timeoutMs,
      'SourceBufferAppendError',
      true,
    );
  }

  private removeRangeRaw(
    sb: SourceBuffer,
    start: number,
    end: number,
    signal?: AbortSignal,
    timeoutMs = SOURCE_BUFFER_OPERATION_TIMEOUT_MS,
    rejectSynchronousError = false,
  ): Promise<void> {
    return this.runSourceBufferOperation(
      sb,
      () => sb.remove(start, end),
      signal,
      timeoutMs,
      'SourceBufferRemoveError',
      rejectSynchronousError,
    );
  }

  /** Waits until SourceBuffer.updating is false or an operation boundary settles. */
  private waitForSourceBufferIdle(
    sb: SourceBuffer,
    signal?: AbortSignal,
    timeoutMs = SOURCE_BUFFER_OPERATION_TIMEOUT_MS,
  ): Promise<void> {
    if (!sb.updating) return Promise.resolve();
    if (timeoutMs <= 0) return Promise.reject(this.createSourceBufferTimeoutError());
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timeoutId: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        sb.removeEventListener('updateend', onUpdateEnd);
        sb.removeEventListener('error', onError);
        sb.removeEventListener('abort', onSourceAbort);
        signal?.removeEventListener('abort', onAbort);
        if (timeoutId !== null) clearTimeout(timeoutId);
      };
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        callback();
      };
      const onUpdateEnd = () => finish(resolve);
      const onError = () => finish(() => reject(new Error('Erro no SourceBuffer.')));
      const onSourceAbort = () => finish(() => reject(this.createSourceBufferAbortError()));
      const onAbort = () => finish(() => reject(this.createAbortError()));
      const onTimeout = () => finish(() => reject(this.createSourceBufferTimeoutError()));

      if (signal?.aborted) {
        onAbort();
        return;
      }
      sb.addEventListener('updateend', onUpdateEnd);
      sb.addEventListener('error', onError);
      sb.addEventListener('abort', onSourceAbort);
      signal?.addEventListener('abort', onAbort, { once: true });
      timeoutId = setTimeout(onTimeout, timeoutMs);
    });
  }

  private runSourceBufferOperation(
    sb: SourceBuffer,
    operation: () => void,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    asyncErrorName: string,
    rejectSynchronousError: boolean,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let errorPending = false;
      let timeoutId: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        sb.removeEventListener('updateend', onUpdateEnd);
        sb.removeEventListener('error', onError);
        sb.removeEventListener('abort', onSourceAbort);
        signal?.removeEventListener('abort', onAbort);
        if (timeoutId !== null) clearTimeout(timeoutId);
      };
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        callback();
      };
      const rejectAsyncError = () =>
        finish(() =>
          reject(
            Object.assign(
              new Error(
                asyncErrorName === 'SourceBufferAppendError'
                  ? 'Erro no appendBuffer.'
                  : 'Erro no remove.',
              ),
              { name: asyncErrorName },
            ),
          ),
        );
      const onUpdateEnd = () => {
        if (errorPending) {
          rejectAsyncError();
          return;
        }
        finish(resolve);
      };
      const onError = () => {
        if (sb.updating) {
          errorPending = true;
          return;
        }
        rejectAsyncError();
      };
      const onSourceAbort = () => finish(() => reject(this.createSourceBufferAbortError()));
      const onAbort = () => finish(() => reject(this.createAbortError()));
      const onTimeout = () => finish(() => reject(this.createSourceBufferTimeoutError()));

      if (signal?.aborted) {
        onAbort();
        return;
      }
      if (timeoutMs <= 0) {
        onTimeout();
        return;
      }
      sb.addEventListener('updateend', onUpdateEnd);
      sb.addEventListener('error', onError);
      sb.addEventListener('abort', onSourceAbort);
      signal?.addEventListener('abort', onAbort, { once: true });
      timeoutId = setTimeout(onTimeout, timeoutMs);
      try {
        operation();
      } catch (error) {
        if (rejectSynchronousError) finish(() => reject(error));
        else finish(() => resolve());
      }
    });
  }

  private delay(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(this.createAbortError());
        return;
      }
      let timeoutId: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timeoutId !== null) clearTimeout(timeoutId);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(this.createAbortError());
      };
      timeoutId = setTimeout(() => {
        cleanup();
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private createRecoveryTimeoutError(): Error {
    return Object.assign(new Error('Não foi possível liberar espaço no buffer de vídeo.'), {
      name: 'SourceBufferRecoveryTimeoutError',
    });
  }

  private createSourceBufferTimeoutError(): Error {
    return Object.assign(new Error('Tempo limite excedido na operação do SourceBuffer.'), {
      name: 'SourceBufferOperationTimeoutError',
    });
  }

  private createSourceBufferAbortError(): Error {
    return Object.assign(new Error('Operação do SourceBuffer abortada.'), {
      name: 'SourceBufferAbortError',
    });
  }

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------

  /**
   * Fetches a byte range from the backend with AbortController support.
   * Retries transient failures once and refreshes rejected private Google credentials once.
   */
  private async fetchRange(
    fileId: number,
    start: number,
    end: number,
    controller: AbortController,
    googleCredentials: GoogleRangeCredentials | null = null,
    shareUuid: string | null = null,
    _explicitIsMetadata?: boolean,
    sharePassword = '',
  ): Promise<Blob> {
    return requests.run(
      'playback',
      async () => {
        let retryAvailable = true;
        let refreshAvailable = true;
        for (;;) {
          controller.signal.throwIfAborted();
          const activeUrl = googleCredentials?.gdriveUrl;
          const activeToken = googleCredentials?.gdriveToken;
          const deadline = withDeadlineSignal(controller.signal, PLAYBACK_RANGE_TIMEOUT_MS);
          try {
            const headers: Record<string, string> = { Range: `bytes=${start}-${end}` };
            let url = `${appConfig.apiUrl}/files/${fileId}/download`;
            if (activeUrl) {
              url = activeUrl;
              if (activeToken) {
                headers.Authorization = `Bearer ${activeToken}`;
              }
            } else if (shareUuid) {
              url = `${appConfig.apiUrl}/share/${encodeURIComponent(shareUuid)}/download`;
              Object.assign(headers, sharePasswordHeaders(sharePassword));
            } else {
              const token = authSession.getToken();
              if (token) headers.Authorization = `Bearer ${token}`;
            }
            const response = await fetch(url, {
              headers,
              credentials: shareUuid || activeUrl ? 'omit' : 'include',
              ...(shareUuid || activeUrl ? { redirect: 'error' as const } : {}),
              signal: deadline.signal,
            });
            if (
              appConfig.deploymentMode === 'self-hosted' &&
              shareUuid &&
              activeUrl &&
              !activeToken &&
              googleCredentials &&
              [401, 403, 404].includes(response.status)
            ) {
              await response.body?.cancel().catch(() => undefined);
              googleCredentials.gdriveUrl = null;
              continue;
            }
            if (refreshAvailable && googleCredentials && activeToken && response.status === 401) {
              refreshAvailable = false;
              await response.body?.cancel().catch(() => undefined);
              const refreshed = await privateGoogleSource(fileId, activeToken);
              controller.signal.throwIfAborted();
              googleCredentials.gdriveUrl = refreshed.url;
              googleCredentials.gdriveToken = refreshed.token;
              continue;
            }
            const blob = await readMediaBlob(response, end - start + 1, { start, end });
            controller.signal.throwIfAborted();
            if (!shareUuid && googleCredentials && 'file' in googleCredentials) {
              rememberVideoRange((googleCredentials as StreamState).file, start, blob);
            }
            return blob;
          } catch (error) {
            const status = (error as { status?: number } | null)?.status;
            const transient =
              error instanceof TypeError ||
              (error as Error | null)?.name === 'TimeoutError' ||
              status === 408 ||
              status === 429 ||
              (status !== undefined && status >= 500 && status <= 599);
            if (controller.signal.aborted || !retryAvailable || !transient) throw error;
            retryAvailable = false;
          } finally {
            deadline.cleanup();
          }
          await this.delay(500, controller.signal);
        }
      },
      controller.signal,
    );
  }

  private waitForSourceOpen(mediaSource: MediaSource, signal?: AbortSignal): Promise<void> {
    if (mediaSource.readyState === 'open') return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        mediaSource.removeEventListener('sourceopen', onOpen);
        signal?.removeEventListener('abort', onAbort);
        callback();
      };
      const onOpen = () => finish(resolve);
      const onAbort = () => finish(() => reject(this.createAbortError()));
      if (signal?.aborted) {
        onAbort();
        return;
      }
      mediaSource.addEventListener('sourceopen', onOpen, { once: true });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private signalEndOfStreamIfComplete(s: StreamState): void {
    if (
      s.aborted ||
      this.state !== s ||
      s.nextChunkIndex < s.totalChunks ||
      s.activeDownloads !== 0
    ) {
      return;
    }
    this.signalEndOfStream(s);
  }

  private signalEndOfStream(s: StreamState): void {
    if (s.mediaSource.readyState === 'open') {
      try {
        s.mediaSource.endOfStream();
      } catch {
        /* already closed */
      }
    }
    this.isStreaming.set(false);
  }
}
