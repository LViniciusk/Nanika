import { createApp, h } from 'vue';
import MediaViewer from '../src/widgets/media-viewer/ui/MediaViewer.vue';
import { authSession } from '../src/entities/session/api/auth-session';
import { vaultSession } from '../src/entities/vault/model/vault-session';
import { driveFileDigest, wrapDriveFileSecret } from '../src/shared/crypto/drive-file-secret';
import { encryptFileParts } from '../src/shared/crypto/kasumi-crypto';
import { attachKasumiMp4Stream } from '../src/entities/kasumi/model/kasumi-video-stream';
import { decryptKasumiBytes, encryptKasumiBytes } from '../src/entities/kasumi/model/file-crypto';

const setupKey = new Uint8Array(32).fill(41);
const route = '/__video_bench';
const sample = (path, init) => fetch(`${route}/${path}`, init);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

window.prepareVideoBenchmark = async () => {
  const upload = async (path, body) => {
    const response = await sample(`prepare/${path}`, { method: 'PUT', body });
    if (!response.ok) throw new Error(`Fixture upload HTTP ${response.status}`);
  };
  const source = await sample('source');
  if (!source.ok) throw new Error(`Fixture source HTTP ${source.status}`);
  const plain = await source.blob();
  const parts = [];
  for await (const part of encryptFileParts(
    new File([plain], 'bench.mp4'),
    setupKey,
    new Uint8Array(24).fill(53),
    '{"benchmark":true}',
  )) {
    parts.push(part);
  }
  const drive = new Blob(parts);
  await upload('drive', drive);
  const sizes = [];
  for (let start = 0, index = 0; start < plain.size; start += 1024 * 1024, index += 1) {
    const bytes = new Uint8Array(await plain.slice(start, start + 1024 * 1024).arrayBuffer());
    // Reproducible nonce for the synthetic fixture only. Each chunk gets a distinct nonce.
    const baseNonce = new Uint8Array(24).fill(37);
    new DataView(baseNonce.buffer).setUint32(0, index);
    const encrypted = await encryptKasumiBytes(bytes, setupKey, undefined, { baseNonce });
    await upload(`kasumi/${index}`, encrypted);
    sizes.push(bytes.length);
  }
  return {
    driveBytes: drive.size,
    driveDigest: await driveFileDigest(plain),
    kasumiChunkSizes: sizes,
  };
};

window.mountVideoBenchmark = async ({ scenario, sizeBytes, driveDigest, kasumiChunkSizes }) => {
  const entry = {
    id: 991,
    kind: 'file',
    decryptedName: 'bench.mp4',
    mimeType: 'video/mp4',
    sizeBytes,
  };
  const props = { entry, readonlyMode: true };
  if (scenario.startsWith('pubshare')) {
    entry.pubsharePlaintext = true;
    entry.pubshareUrl = '/backend/pubshare/items/991/content';
  } else if (scenario === 'kasumi') {
    const chunkedEntry = { chunks: kasumiChunkSizes.map((size) => ({ size })) };
    props.attachVideoStream = (videoEl, _entry, onError) =>
      attachKasumiMp4Stream({
        videoEl,
        entry: chunkedEntry,
        readChunk: async (_file, index, signal) => {
          const response = await sample(`object/${index}`, { signal });
          if (!response.ok) throw new Error(`Kasumi HTTP ${response.status}`);
          return decryptKasumiBytes(new Uint8Array(await response.arrayBuffer()), setupKey);
        },
        onError,
      });
  } else {
    const login = await authSession.loginWithCredentials('video-bench', 'synthetic-password');
    if (!login.success) throw new Error(`Synthetic login failed: ${login.error}`);
    await vaultSession.initializeVault('synthetic-video-passphrase');
    entry.encryptedFdk = await vaultSession.encryptMetadataName(
      wrapDriveFileSecret(setupKey, driveDigest),
    );
    entry.storageProvider = scenario === 'drive-google' ? 'google_drive' : 'local';
    entry.forceOriginal = true;
  }
  const viewer = createApp({ render: () => h(MediaViewer, props) });
  viewer.mount('#app');
  window.unmountVideoBenchmark = () => viewer.unmount();
};

window.measureVideoBenchmark = async ({
  startupTimeoutMs,
  beforeSeekMs,
  seekTimeoutMs,
  afterSeekMs,
  seekTime,
}) => {
  const button = document.querySelector('button[aria-label="Reproduzir vídeo"]');
  if (!button) throw new Error('Play button missing');
  let video;
  let callbackId;
  let lastFrameAt;
  let firstFrameAt;
  let seekStarted;
  let seekFrameAt;
  let seekWasBuffered;
  let rebufferStarted;
  const interruptions = [];
  const closeInterruption = () => {
    if (rebufferStarted === undefined) return;
    const elapsed = performance.now() - rebufferStarted;
    if (elapsed >= 100) interruptions.push(elapsed);
    rebufferStarted = undefined;
  };
  const observeWaiting = () => {
    const seeking = seekStarted !== undefined && seekFrameAt === undefined;
    if (firstFrameAt !== undefined && !seeking && !video.paused && !video.ended) {
      rebufferStarted ??= performance.now();
    }
  };
  const observeFrame = (_, metadata) => {
    const now = performance.now();
    lastFrameAt = now;
    firstFrameAt ??= now;
    closeInterruption();
    if (
      seekStarted !== undefined &&
      seekFrameAt === undefined &&
      !video.seeking &&
      Math.abs(metadata.mediaTime - seekTime) < 1
    ) {
      seekFrameAt = now;
    }
    callbackId = video.requestVideoFrameCallback(observeFrame);
  };
  const attachVideo = () => {
    const current = document.querySelector('video');
    if (!current || current === video) return;
    video?.cancelVideoFrameCallback(callbackId);
    video?.removeEventListener('waiting', observeWaiting);
    video = current;
    video.addEventListener('waiting', observeWaiting);
    callbackId = video.requestVideoFrameCallback(observeFrame);
  };
  const observer = new MutationObserver(attachVideo);
  observer.observe(document.querySelector('#app'), { childList: true, subtree: true });

  const waitUntil = async (condition, timeoutMs) => {
    const deadline = performance.now() + timeoutMs;
    while (
      !condition() &&
      performance.now() < deadline &&
      !document.querySelector('.video-error-overlay .error-text')
    ) {
      await delay(35);
    }
    return condition();
  };
  const started = performance.now();
  button.click();
  try {
    if (await waitUntil(() => firstFrameAt !== undefined, startupTimeoutMs)) {
      await delay(beforeSeekMs);
      closeInterruption();
      // Use the current buffered TimeRanges to expose when browser read-ahead
      // already reached the requested position.
      seekWasBuffered = Array.from(
        { length: video.buffered.length },
        (_, index) =>
          video.buffered.start(index) <= seekTime && seekTime < video.buffered.end(index),
      ).some(Boolean);
      seekStarted = performance.now();
      video.currentTime = seekTime;
      if (await waitUntil(() => seekFrameAt !== undefined, seekTimeoutMs)) {
        await delay(afterSeekMs);
      }
    }
    closeInterruption();
    const status =
      firstFrameAt === undefined
        ? 'startup-failed'
        : seekFrameAt === undefined
          ? 'seek-failed'
          : 'ok';
    return {
      status,
      firstFrameMs: firstFrameAt === undefined ? null : Math.round(firstFrameAt - started),
      rebufferCount: firstFrameAt === undefined ? null : interruptions.length,
      rebufferMs:
        firstFrameAt === undefined
          ? null
          : Math.round(interruptions.reduce((total, ms) => total + ms, 0)),
      seekToFrameMs: seekFrameAt === undefined ? null : Math.round(seekFrameAt - seekStarted),
      seekWasBuffered: seekWasBuffered ?? null,
      frameAfterSeek: seekFrameAt !== undefined && lastFrameAt - seekFrameAt >= 500,
      droppedFrames: video?.getVideoPlaybackQuality().droppedVideoFrames ?? null,
      error:
        document.querySelector('.video-error-overlay .error-text')?.textContent?.trim() ?? null,
    };
  } finally {
    observer.disconnect();
    video?.cancelVideoFrameCallback(callbackId);
    video?.removeEventListener('waiting', observeWaiting);
  }
};
