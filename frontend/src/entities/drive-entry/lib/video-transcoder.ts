import type { FFmpeg } from '@ffmpeg/ffmpeg';

const IDLE_TERMINATE_MS = 60_000;
const HEADER_PROBE_BYTES = 256 * 1024;
const COMPATIBLE_8BIT_AVC_PROFILES = new Set([66, 77, 88, 100]);

function containsAsciiSignature(bytes: Uint8Array, signature: string): number {
  const sigLen = signature.length;
  if (sigLen === 0 || bytes.length < sigLen) return -1;
  const firstChar = signature.charCodeAt(0);
  const limit = bytes.length - sigLen;
  for (let i = 0; i <= limit; i += 1) {
    if (bytes[i] !== firstChar) continue;
    let match = true;
    for (let j = 1; j < sigLen; j += 1) {
      if (bytes[i + j] !== signature.charCodeAt(j)) {
        match = false;
        break;
      }
    }
    if (match) return i;
  }
  return -1;
}

function isCompatible8BitAvcDecoderConfig(record: Uint8Array): boolean {
  if (record.length < 6) return false;
  // ISO/IEC 14496-15 AVCDecoderConfigurationRecord:
  // [0]: configurationVersion = 1
  // [1]: AVCProfileIndication (profile_idc: 66 Baseline, 77 Main, 88 Extended, 100 High 8-bit)
  // [2]: profile_compatibility
  // [3]: AVCLevelIndication (> 0)
  // [4]: 0xFC | lengthSizeMinusOne
  // [5]: 0xE0 | numOfSequenceParameterSets
  const configVersion = record[0];
  const profileIdc = record[1];
  const levelIdc = record[3];
  if (configVersion !== 1 || !levelIdc) return false;
  if ((record[4]! & 0xfc) !== 0xfc) return false;
  if ((record[5]! & 0xe0) !== 0xe0) return false;
  return COMPATIBLE_8BIT_AVC_PROFILES.has(profileIdc!);
}

function hasCompatibleIsoBmffAvcC(bytes: Uint8Array): boolean {
  const sigLen = 4;
  const limit = bytes.length - (sigLen + 6);
  let foundCompatible = false;
  for (let i = 0; i <= limit; i += 1) {
    if (
      bytes[i] !== 0x61 || // 'a'
      bytes[i + 1] !== 0x76 || // 'v'
      bytes[i + 2] !== 0x63 || // 'c'
      bytes[i + 3] !== 0x43 // 'C'
    ) {
      continue;
    }
    const record = bytes.subarray(i + 4, i + 10);
    if (record[0] === 1 && (record[4]! & 0xfc) === 0xfc && (record[5]! & 0xe0) === 0xe0) {
      if (!isCompatible8BitAvcDecoderConfig(record)) return false;
      foundCompatible = true;
    }
  }
  return foundCompatible;
}

function hasCompatibleMatroskaAvcCodecPrivate(bytes: Uint8Array): boolean {
  // In Matroska (EBML), CodecPrivate has element ID [0x63, 0xA2], followed by an EBML VINT size,
  // followed directly by the AVCDecoderConfigurationRecord (without an 'avcC' 4CC prefix).
  let foundCompatible = false;
  const limit = bytes.length - 9;
  for (let i = 0; i <= limit; i += 1) {
    if (bytes[i] !== 0x63 || bytes[i + 1] !== 0xa2) continue;
    const firstSizeByte = bytes[i + 2]!;
    if (firstSizeByte === 0) continue;
    let vintWidth = 1;
    let mask = 0x80;
    while (vintWidth <= 8 && (firstSizeByte & mask) === 0) {
      vintWidth += 1;
      mask >>= 1;
    }
    if (vintWidth > 4 || i + 2 + vintWidth + 6 > bytes.length) continue;
    let payloadLength = firstSizeByte & (mask - 1);
    for (let b = 1; b < vintWidth; b += 1) {
      payloadLength = (payloadLength << 8) | bytes[i + 2 + b]!;
    }
    const payloadStart = i + 2 + vintWidth;
    if (payloadLength < 6 || payloadStart + 6 > bytes.length) continue;
    const record = bytes.subarray(
      payloadStart,
      Math.min(bytes.length, payloadStart + payloadLength),
    );
    if (record[0] === 1 && (record[4]! & 0xfc) === 0xfc && (record[5]! & 0xe0) === 0xe0) {
      if (!isCompatible8BitAvcDecoderConfig(record)) return false;
      foundCompatible = true;
    }
  }
  return foundCompatible;
}

interface FFmpegMountCapable {
  createDir?: (path: string) => Promise<boolean>;
  deleteDir?: (path: string) => Promise<boolean>;
  mount?: (fsType: string, options: { files: File[] }, mountPoint: string) => Promise<boolean>;
  unmount?: (mountPoint: string) => Promise<boolean>;
}

export class VideoTranscoder {
  private ffmpeg: FFmpeg | null = null;
  private ffmpegLoadPromise: Promise<FFmpeg> | null = null;
  private transcodeTail: Promise<void> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeTranscodes = 0;

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleTerminate(target: FFmpeg): void {
    this.clearIdleTimer();
    const timer = setTimeout(() => {
      this.idleTimer = null;
      if (this.activeTranscodes === 0 && this.ffmpeg === target) {
        this.terminateFFmpeg(target);
      }
    }, IDLE_TERMINATE_MS);
    (timer as { unref?: () => void }).unref?.();
    this.idleTimer = timer;
  }

  async loadFFmpeg(signal?: AbortSignal): Promise<FFmpeg> {
    this.throwIfAborted(signal);
    this.clearIdleTimer();
    if (this.ffmpeg) return this.ffmpeg;
    if (this.ffmpegLoadPromise) {
      const ffmpeg = await this.ffmpegLoadPromise;
      if (signal?.aborted) {
        if (this.activeTranscodes === 0) this.terminateFFmpeg(ffmpeg);
        this.throwIfAborted(signal);
      }
      return ffmpeg;
    }

    const loadPromise = (async () => {
      const { FFmpeg: FFmpegCtor } = await import('@ffmpeg/ffmpeg');
      const ffmpeg = new FFmpegCtor();
      try {
        await ffmpeg.load({
          coreURL: '/ffmpeg-core.js',
          wasmURL: '/ffmpeg-core.wasm',
          classWorkerURL: '/ffmpeg/worker.js',
        });
        this.ffmpeg = ffmpeg;
        return ffmpeg;
      } catch (error) {
        this.terminateFFmpeg(ffmpeg);
        throw error;
      }
    })();

    this.ffmpegLoadPromise = loadPromise;
    try {
      const ffmpeg = await loadPromise;
      if (signal?.aborted) {
        if (this.activeTranscodes === 0) this.terminateFFmpeg(ffmpeg);
        this.throwIfAborted(signal);
      }
      return ffmpeg;
    } finally {
      if (this.ffmpegLoadPromise === loadPromise) this.ffmpegLoadPromise = null;
    }
  }

  async transcodeToProxy(
    inputFile: File,
    mode: 'pure' | 'compressed',
    onProgress?: (ratio: number, statusMessage: string) => void,
    signal?: AbortSignal,
  ): Promise<File> {
    this.throwIfAborted(signal);
    const operation = this.transcodeTail.then(() =>
      this.transcodeToProxyExclusive(inputFile, mode, onProgress, signal),
    );
    this.transcodeTail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private async transcodeToProxyExclusive(
    inputFile: File,
    mode: 'pure' | 'compressed',
    onProgress?: (ratio: number, statusMessage: string) => void,
    signal?: AbortSignal,
  ): Promise<File> {
    this.throwIfAborted(signal);
    this.clearIdleTimer();
    this.activeTranscodes += 1;
    onProgress?.(0, 'Carregando motor de vídeo...');
    let ffmpeg: FFmpeg;
    try {
      ffmpeg = await this.loadFFmpeg(signal);
    } catch (error) {
      this.activeTranscodes = Math.max(0, this.activeTranscodes - 1);
      if (this.activeTranscodes === 0 && this.ffmpeg) {
        this.terminateFFmpeg(this.ffmpeg);
      }
      throw error;
    }
    this.throwIfAborted(signal);

    const token = Math.random().toString(36).slice(2);
    const rawExt = inputFile.name.includes('.') ? (inputFile.name.split('.').pop() ?? '') : '';
    const safeExt =
      rawExt
        .replace(/[^a-zA-Z0-9]/g, '')
        .toLowerCase()
        .slice(0, 8) || 'bin';
    const inputName = `input_${token}.${safeExt}`;
    const outputName = `proxy_${token}.mp4`;
    const mountDir = `/workerfs_${token}`;
    let mountedWorkerFs = false;
    let wroteInputFile = false;
    let terminated = false;
    const onAbort = () => {
      terminated = true;
      this.terminateFFmpeg(ffmpeg);
    };
    const progressHandler = ({ progress }: { progress: number; time: number }) => {
      if (signal?.aborted) return;
      onProgress?.(progress * 0.99, `Comprimindo vídeo (2/3)... ${Math.round(progress * 100)}%`);
    };
    ffmpeg.on('progress', progressHandler);
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      let inputPath = inputName;
      const fsCapable = ffmpeg as unknown as FFmpegMountCapable;
      if (
        typeof fsCapable.createDir === 'function' &&
        typeof fsCapable.mount === 'function' &&
        typeof fsCapable.unmount === 'function' &&
        typeof fsCapable.deleteDir === 'function' &&
        inputFile.size > 0
      ) {
        try {
          await fsCapable.createDir(mountDir);
          const mounted = await fsCapable.mount('WORKERFS', { files: [inputFile] }, mountDir);
          if (mounted !== false) {
            mountedWorkerFs = true;
            inputPath = `${mountDir}/${inputFile.name}`;
          } else {
            await fsCapable.deleteDir(mountDir).catch(() => undefined);
          }
        } catch {
          await fsCapable.unmount(mountDir).catch(() => undefined);
          await fsCapable.deleteDir(mountDir).catch(() => undefined);
          mountedWorkerFs = false;
        }
      }

      let bufferedInput: Uint8Array | undefined;
      if (!mountedWorkerFs) {
        onProgress?.(0, 'Copiando arquivo para memória (1/3)...');
        const { fetchFile } = await import('@ffmpeg/util');
        const inputData = await fetchFile(inputFile);
        this.throwIfAborted(signal);
        bufferedInput = inputData;
        await ffmpeg.writeFile(inputName, inputData);
        wroteInputFile = true;
        this.throwIfAborted(signal);
      }

      let remuxSucceeded = false;
      if (mode === 'pure' && (await this.canRemuxVideoStream(inputFile, signal, bufferedInput))) {
        onProgress?.(0, 'Remuxando vídeo H.264 (2/3)...');
        const remuxArgs = [
          '-i',
          inputPath,
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          outputName,
        ];
        this.throwIfAborted(signal);
        try {
          const remuxExitCode = await ffmpeg.exec(remuxArgs);
          this.throwIfAborted(signal);
          if (remuxExitCode === 0) {
            remuxSucceeded = true;
          } else {
            await ffmpeg.deleteFile(outputName).catch(() => undefined);
          }
        } catch (remuxError) {
          this.throwIfAborted(signal);
          await ffmpeg.deleteFile(outputName).catch(() => undefined);
          void remuxError;
        }
      }

      if (!remuxSucceeded) {
        onProgress?.(0, 'Convertendo vídeo (2/3)...');
        const args = ['-i', inputPath, '-c:v', 'libx264'];
        if (mode === 'compressed') {
          args.push(
            '-crf',
            '28',
            '-preset',
            'veryfast',
            '-vf',
            `scale='trunc(oh*a/2)*2':'min(720,ih)'`,
          );
        } else {
          args.push('-crf', '18', '-preset', 'fast');
        }
        args.push('-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outputName);

        this.throwIfAborted(signal);
        const exitCode = await ffmpeg.exec(args);
        this.throwIfAborted(signal);
        if (typeof exitCode === 'number' && exitCode !== 0) {
          throw new Error(`FFmpeg falhou com código ${exitCode}.`);
        }
      }

      onProgress?.(1, 'Finalizando otimização (3/3)...');
      const proxyData = await ffmpeg.readFile(outputName);
      this.throwIfAborted(signal);
      const bytes = typeof proxyData === 'string' ? new TextEncoder().encode(proxyData) : proxyData;
      const dotIndex = inputFile.name.lastIndexOf('.');
      const baseName = dotIndex > 0 ? inputFile.name.slice(0, dotIndex) : inputFile.name || 'video';
      const newName = `${baseName}_proxy.mp4`;
      return new File([bytes as BlobPart], newName, { type: 'video/mp4' });
    } catch (error) {
      this.throwIfAborted(signal);
      throw error;
    } finally {
      this.activeTranscodes = Math.max(0, this.activeTranscodes - 1);
      ffmpeg.off('progress', progressHandler);
      try {
        const fsCapable = ffmpeg as unknown as FFmpegMountCapable;
        if (!terminated && mountedWorkerFs) {
          await fsCapable.unmount?.(mountDir);
          await fsCapable.deleteDir?.(mountDir);
        }
        if (!terminated && wroteInputFile) await ffmpeg.deleteFile(inputName);
        if (!terminated) await ffmpeg.deleteFile(outputName);
      } catch {
        // Best-effort cleanup.
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
      if (!terminated && this.activeTranscodes === 0 && this.ffmpeg === ffmpeg) {
        this.scheduleIdleTerminate(ffmpeg);
      }
      this.throwIfAborted(signal);
    }
  }

  isVideo(file: File): boolean {
    const name = file.name.toLowerCase();
    return (
      file.type.startsWith('video/') ||
      name.endsWith('.mp4') ||
      name.endsWith('.webm') ||
      name.endsWith('.mov') ||
      name.endsWith('.mkv') ||
      name.endsWith('.avi') ||
      name.endsWith('.mpg')
    );
  }

  isStreamingFormatSupported(file: File): boolean {
    const extension = file.name.toLowerCase().split('.').pop();
    return extension === 'mp4';
  }

  async canRemuxVideoStream(
    file: File,
    signal?: AbortSignal,
    preloadedBytes?: Uint8Array,
  ): Promise<boolean> {
    this.throwIfAborted(signal);
    const mime = (file.type || '').toLowerCase();
    if (/codecs\s*=\s*"?[^";]*\b(hev1|hvc1|vp09|vp9|vp8|av01|theora)\b/i.test(mime)) {
      return false;
    }
    // Only accept MIME alone when it explicitly declares an 8-bit RFC 6381 avc1.PPCCLL profile
    // (0x42 = 66 Baseline, 0x4D = 77 Main, 0x58 = 88 Extended, 0x64 = 100 High 8-bit).
    const mimeHasExplicit8BitAvc = /\bavc1\.(42|4d|58|64)[0-9a-f]{4}\b/i.test(mime);
    if (file.size < 8 && (!preloadedBytes || preloadedBytes.length < 8)) {
      return mimeHasExplicit8BitAvc;
    }
    try {
      let bytes: Uint8Array;
      if (file.size >= 8) {
        const slice = file.slice(0, Math.min(file.size, HEADER_PROBE_BYTES));
        const buffer = await slice.arrayBuffer();
        this.throwIfAborted(signal);
        bytes = new Uint8Array(buffer);
      } else if (preloadedBytes && preloadedBytes.length >= 8) {
        bytes = preloadedBytes.subarray(0, Math.min(preloadedBytes.length, HEADER_PROBE_BYTES));
      } else {
        return mimeHasExplicit8BitAvc;
      }
      if (
        containsAsciiSignature(bytes, 'V_MPEGH/ISO/HEVC') !== -1 ||
        containsAsciiSignature(bytes, 'V_VP9') !== -1 ||
        containsAsciiSignature(bytes, 'V_VP8') !== -1 ||
        containsAsciiSignature(bytes, 'V_AV1') !== -1
      ) {
        return false;
      }
      // Conservative validation: require positive proof of a compatible 8-bit
      // AVCDecoderConfigurationRecord either via Matroska CodecPrivate (0x63 0xA2) or ISO-BMFF avcC.
      if (containsAsciiSignature(bytes, 'V_MPEG4/ISO/AVC') !== -1) {
        return hasCompatibleMatroskaAvcCodecPrivate(bytes);
      }
      if (
        containsAsciiSignature(bytes, 'avcC') !== -1 ||
        containsAsciiSignature(bytes, 'avc1') !== -1
      ) {
        return hasCompatibleIsoBmffAvcC(bytes);
      }
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    return mimeHasExplicit8BitAvc;
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw new DOMException('Transcode cancelled', 'AbortError');
  }

  private terminateFFmpeg(ffmpeg: FFmpeg): void {
    this.clearIdleTimer();
    if (this.ffmpeg === ffmpeg) this.ffmpeg = null;
    try {
      ffmpeg.terminate();
    } catch {
      // Already terminated.
    }
  }
}

export const videoTranscoder = new VideoTranscoder();
