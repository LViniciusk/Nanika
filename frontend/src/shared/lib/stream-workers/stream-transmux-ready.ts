const SAFE_CODEC_RE = /^[A-Za-z0-9._-]+$/;

type ReadyTrackInfo = {
  duration?: number;
  timescale?: number;
  tracks?: unknown[] | Record<string, unknown> | null;
  videoTracks?: Array<{ id: unknown }>;
  audioTracks?: Array<{ id: unknown }>;
};

type ReadyTrackCandidate = {
  id?: unknown;
  codec?: unknown;
  video?: unknown;
  audio?: unknown;
};

type SegmentOptions = {
  nbSamples: 35;
  rapAlignement: true;
};

type ReadyState = {
  videoDuration: number | null;
  initData: Array<{ id: number; codecString: string; buffer: ArrayBuffer }> | null;
  resolveReady: (() => void) | null;
  terminalError?: Error | null;
};

type ReadyMp4File = {
  setSegmentOptions(trackId: unknown, user: null, options: SegmentOptions): void;
  initializeSegmentation(): { buffer?: ArrayBuffer } | null | undefined;
  start(): void;
};

function isRecognizedTrack(info: ReadyTrackInfo, track: ReadyTrackCandidate): boolean {
  const id = String(track.id);

  // Accept any codec the parser exposes. Rejecting unknown codecs up front
  // makes valid files (HEVC, AV1, AC-3, ...) look broken before the browser
  // even gets a chance to negotiate them through MSE.
  return Boolean(
    info.videoTracks?.some((item) => String(item.id) === id) ||
    info.audioTracks?.some((item) => String(item.id) === id) ||
    (typeof track.codec === 'string' && track.codec.length > 0) ||
    track.video ||
    track.audio,
  );
}

export function handleTransmuxReady(
  info: ReadyTrackInfo,
  state: ReadyState,
  mp4file: ReadyMp4File,
  startProcessing = true,
): void {
  if (state.terminalError) return;

  const codecsByTrackId: Record<string, string> = {};
  const videoDuration =
    info.duration && info.timescale ? info.duration / info.timescale : undefined;

  if (videoDuration !== undefined) {
    state.videoDuration = videoDuration;
  }

  if (!info.tracks) {
    console.warn('[TransmuxWorker] onReady step 2: info.tracks is missing!');
  } else {
    const tracksToIterate = Array.isArray(info.tracks) ? info.tracks : Object.values(info.tracks);

    for (const track of tracksToIterate) {
      if (!track || typeof track !== 'object') continue;

      const candidate = track as ReadyTrackCandidate;
      if (!isRecognizedTrack(info, candidate)) {
        console.warn('[TransmuxWorker] onReady step 4: Skipping unknown track type:', candidate.id);
        continue;
      }

      if (candidate.codec !== undefined && candidate.codec !== null && candidate.codec !== '') {
        if (typeof candidate.codec !== 'string' || !SAFE_CODEC_RE.test(candidate.codec)) {
          throw new Error('MP4_INVALID_CODEC');
        }
        codecsByTrackId[String(candidate.id)] = candidate.codec;
      }
      mp4file.setSegmentOptions(candidate.id, null, { nbSamples: 35, rapAlignement: true });
    }
  }

  const initSegs = mp4file.initializeSegmentation();
  state.initData = [];

  if (initSegs && initSegs.buffer) {
    const combinedCodec =
      'video/mp4; codecs="' +
      Object.keys(codecsByTrackId)
        .map((trackId) => codecsByTrackId[trackId])
        .join(', ') +
      '"';

    state.initData.push({
      id: 0,
      codecString: combinedCodec,
      buffer: initSegs.buffer,
    });
  }

  if (startProcessing) mp4file.start();

  if (state.resolveReady) {
    state.resolveReady();
    state.resolveReady = null;
  }
}
