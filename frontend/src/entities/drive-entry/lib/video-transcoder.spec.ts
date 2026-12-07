import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ffmpegMock = vi.hoisted(() => {
  let nextLoad: Promise<unknown> | null = null;
  const instances: FakeFFmpeg[] = [];

  class FakeFFmpeg {
    load = vi.fn(() => nextLoad ?? Promise.resolve());
    writeFile = vi.fn(async (_name: string, _data: Uint8Array) => undefined);
    exec = vi.fn(async (_args: string[]) => 0);
    readFile = vi.fn(async (_name: string) => new Uint8Array([1, 2, 3]));
    deleteFile = vi.fn(async (_name: string) => undefined);
    terminate = vi.fn();
    handlers = new Map<string, (payload: { progress: number; time: number }) => void>();
    on = vi.fn((event: string, handler: (payload: { progress: number; time: number }) => void) => {
      this.handlers.set(event, handler);
    });
    off = vi.fn((event: string) => {
      this.handlers.delete(event);
    });

    constructor() {
      instances.push(this);
    }

    emit(event: string, payload: { progress: number; time: number }): void {
      this.handlers.get(event)?.(payload);
    }
  }

  return {
    instances,
    FakeFFmpeg,
    fetchFile: vi.fn(),
    setNextLoad: (promise: Promise<unknown> | null) => {
      nextLoad = promise;
    },
  };
});

vi.mock('@ffmpeg/ffmpeg', () => ({ FFmpeg: ffmpegMock.FakeFFmpeg }));
vi.mock('@ffmpeg/util', () => ({ fetchFile: ffmpegMock.fetchFile }));

import { VideoTranscoder, videoTranscoder } from './video-transcoder';

if (typeof Blob !== 'undefined' && typeof Blob.prototype.arrayBuffer !== 'function') {
  Blob.prototype.arrayBuffer = function arrayBuffer(this: Blob): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(this);
    });
  };
}

if (typeof File !== 'undefined' && typeof File.prototype.arrayBuffer !== 'function') {
  File.prototype.arrayBuffer = Blob.prototype.arrayBuffer;
}

function file(name: string, type = ''): File {
  return new File([new Uint8Array([1, 2, 3, 4])], name, { type });
}

async function loadedTranscoder(): Promise<{
  transcoder: VideoTranscoder;
  ffmpeg: (typeof ffmpegMock.instances)[number];
}> {
  const transcoder = new VideoTranscoder();
  await transcoder.loadFFmpeg();
  return { transcoder, ffmpeg: ffmpegMock.instances[0]! };
}

describe('video transcoder format detection', () => {
  it('detects incompatible video extensions even without a MIME type', () => {
    for (const name of ['filme.mkv', 'clipe.avi', 'captura.webm', 'video.mov', 'antigo.mpg']) {
      expect(videoTranscoder.isVideo(file(name))).toBe(true);
      expect(videoTranscoder.isStreamingFormatSupported(file(name))).toBe(false);
    }
  });

  it('keeps MP4 as the streaming format', () => {
    expect(videoTranscoder.isVideo(file('video.mp4', 'video/mp4'))).toBe(true);
    expect(videoTranscoder.isStreamingFormatSupported(file('video.mp4', 'video/mp4'))).toBe(true);
    expect(videoTranscoder.isVideo(file('nota.txt', 'text/plain'))).toBe(false);
  });

  it('detects videos by MIME type and matches extensions case-insensitively', () => {
    expect(videoTranscoder.isVideo(file('sem-extensao', 'video/mp4'))).toBe(true);
    expect(videoTranscoder.isStreamingFormatSupported(file('sem-extensao', 'video/mp4'))).toBe(
      false,
    );
    expect(videoTranscoder.isVideo(file('CLIPE.MP4'))).toBe(true);
    expect(videoTranscoder.isStreamingFormatSupported(file('CLIPE.MP4'))).toBe(true);
    expect(videoTranscoder.isVideo(file('audio.mp3', 'audio/mpeg'))).toBe(false);
    expect(videoTranscoder.isStreamingFormatSupported(file('audio.mp3', 'audio/mpeg'))).toBe(false);
  });
});

describe('video transcoder FFmpeg lifecycle', () => {
  beforeEach(() => {
    ffmpegMock.instances.length = 0;
    ffmpegMock.setNextLoad(null);
    ffmpegMock.fetchFile.mockReset();
    ffmpegMock.fetchFile.mockResolvedValue(new Uint8Array([1, 2, 3, 4]));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('loads FFmpeg once and caches the instance', async () => {
    const transcoder = new VideoTranscoder();

    const first = await transcoder.loadFFmpeg();
    const second = await transcoder.loadFFmpeg();

    expect(ffmpegMock.instances).toHaveLength(1);
    expect(first).toBe(second);
    expect(first.load).toHaveBeenCalledOnce();
    expect(first.load).toHaveBeenCalledWith({
      coreURL: '/ffmpeg-core.js',
      wasmURL: '/ffmpeg-core.wasm',
      classWorkerURL: '/ffmpeg/worker.js',
    });
  });

  it('deduplicates concurrent FFmpeg loads', async () => {
    let resolveLoad!: (value: unknown) => void;
    ffmpegMock.setNextLoad(
      new Promise((resolve) => {
        resolveLoad = resolve;
      }),
    );
    const transcoder = new VideoTranscoder();

    const first = transcoder.loadFFmpeg();
    const second = transcoder.loadFFmpeg();

    await vi.waitFor(() => expect(ffmpegMock.instances).toHaveLength(1));
    const ffmpeg = ffmpegMock.instances[0]!;
    expect(ffmpeg.load).toHaveBeenCalledOnce();

    resolveLoad(ffmpeg);
    await expect(first).resolves.toBe(ffmpeg);
    await expect(second).resolves.toBe(ffmpeg);
    await expect(transcoder.loadFFmpeg()).resolves.toBe(ffmpeg);
    expect(ffmpegMock.instances).toHaveLength(1);
  });

  it('terminates a failed FFmpeg load and retries with a new instance', async () => {
    ffmpegMock.setNextLoad(Promise.reject(new Error('wasm unavailable')));
    const transcoder = new VideoTranscoder();

    await expect(transcoder.loadFFmpeg()).rejects.toThrow('wasm unavailable');
    const failed = ffmpegMock.instances[0]!;
    expect(failed.terminate).toHaveBeenCalledOnce();

    ffmpegMock.setNextLoad(null);
    const loaded = await transcoder.loadFFmpeg();

    expect(ffmpegMock.instances).toHaveLength(2);
    expect(loaded).toBe(ffmpegMock.instances[1]);
  });

  it('transcodes in pure mode and cleans up both temporary files', async () => {
    const { transcoder, ffmpeg } = await loadedTranscoder();
    ffmpeg.readFile.mockResolvedValue(new Uint8Array([9, 8, 7]));
    ffmpeg.exec.mockImplementation(async () => {
      ffmpeg.emit('progress', { progress: 0.5, time: 1 });
      return 0;
    });
    const progress = vi.fn();
    const input = new Uint8Array([4, 3, 2, 1]);
    ffmpegMock.fetchFile.mockResolvedValue(input);

    const result = await transcoder.transcodeToProxy(
      file('filme.mov', 'video/quicktime'),
      'pure',
      progress,
    );

    expect(ffmpegMock.fetchFile).toHaveBeenCalledWith(expect.any(File));
    expect(ffmpeg.writeFile).toHaveBeenCalledOnce();
    const [inputName, written] = ffmpeg.writeFile.mock.calls[0]!;
    expect(inputName).toMatch(/^input_.*\.mov$/);
    expect(written).toBe(input);
    expect(ffmpeg.exec).toHaveBeenCalledOnce();
    const args = ffmpeg.exec.mock.calls[0]![0];
    const outputName = args.at(-1)!;
    expect(args).toEqual([
      '-i',
      inputName,
      '-c:v',
      'libx264',
      '-crf',
      '18',
      '-preset',
      'fast',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      outputName,
    ]);
    expect(outputName).toMatch(/^proxy_.*\.mp4$/);
    expect(ffmpeg.readFile).toHaveBeenCalledWith(outputName);
    expect(ffmpeg.deleteFile).toHaveBeenNthCalledWith(1, inputName);
    expect(ffmpeg.deleteFile).toHaveBeenNthCalledWith(2, outputName);
    expect(ffmpeg.off).toHaveBeenCalledWith('progress', expect.any(Function));
    expect(result.name).toBe('filme_proxy.mp4');
    expect(result.type).toBe('video/mp4');
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(new Uint8Array([9, 8, 7]));
    expect(progress.mock.calls).toEqual([
      [0, 'Carregando motor de vídeo...'],
      [0, 'Copiando arquivo para memória (1/3)...'],
      [0, 'Convertendo vídeo (2/3)...'],
      [0.495, 'Comprimindo vídeo (2/3)... 50%'],
      [1, 'Finalizando otimização (3/3)...'],
    ]);
  });

  it('transcodes in compressed mode with scaling and encodes string output', async () => {
    const { transcoder, ffmpeg } = await loadedTranscoder();
    ffmpeg.readFile.mockResolvedValue('text-proxy' as never);

    const result = await transcoder.transcodeToProxy(file('clipe.mkv'), 'compressed');

    const args = ffmpeg.exec.mock.calls[0]![0];
    expect(args).toEqual([
      '-i',
      expect.stringMatching(/^input_.*\.mkv$/),
      '-c:v',
      'libx264',
      '-crf',
      '28',
      '-preset',
      'veryfast',
      '-vf',
      "scale='trunc(oh*a/2)*2':'min(720,ih)'",
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      expect.stringMatching(/^proxy_.*\.mp4$/),
    ]);
    expect(result.name).toBe('clipe_proxy.mp4');
    expect(new TextDecoder().decode(await result.arrayBuffer())).toBe('text-proxy');
  });

  it('derives a proxy name for files without an extension', async () => {
    const { transcoder } = await loadedTranscoder();

    const result = await transcoder.transcodeToProxy(file('semextensao'), 'pure');

    expect(result.name).toBe('semextensao_proxy.mp4');
  });

  it('throws and cleans up when FFmpeg exits with a non-zero code', async () => {
    const { transcoder, ffmpeg } = await loadedTranscoder();
    ffmpeg.exec.mockResolvedValue(1);

    await expect(transcoder.transcodeToProxy(file('corrompido/ruin.mkv'), 'pure')).rejects.toThrow(
      'FFmpeg falhou com código 1',
    );
    expect(ffmpeg.readFile).not.toHaveBeenCalled();
    expect(ffmpeg.deleteFile).toHaveBeenCalledTimes(2);
  });

  it('cleans up and rethrows FFmpeg execution failures', async () => {
    const { transcoder, ffmpeg } = await loadedTranscoder();
    ffmpeg.exec.mockRejectedValue(new Error('ffmpeg exec failed'));

    await expect(transcoder.transcodeToProxy(file('filme.mov'), 'pure')).rejects.toThrow(
      'ffmpeg exec failed',
    );

    expect(ffmpeg.readFile).not.toHaveBeenCalled();
    expect(ffmpeg.deleteFile).toHaveBeenCalledTimes(2);
    expect(ffmpeg.off).toHaveBeenCalledWith('progress', expect.any(Function));
  });

  it('keeps a successful transcode when temporary file deletion fails', async () => {
    const { transcoder, ffmpeg } = await loadedTranscoder();
    ffmpeg.deleteFile.mockRejectedValue(new Error('delete failed'));

    const result = await transcoder.transcodeToProxy(file('filme.mov'), 'pure');

    expect(result.name).toBe('filme_proxy.mp4');
    expect(ffmpeg.deleteFile).toHaveBeenCalledOnce();
    expect(ffmpeg.off).toHaveBeenCalledWith('progress', expect.any(Function));
  });

  it('rejects before loading FFmpeg when the signal is already aborted', async () => {
    const transcoder = new VideoTranscoder();
    const controller = new AbortController();
    controller.abort();

    await expect(
      transcoder.transcodeToProxy(file('filme.mov'), 'pure', undefined, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(ffmpegMock.instances).toHaveLength(0);
    expect(ffmpegMock.fetchFile).not.toHaveBeenCalled();
  });

  it('terminates FFmpeg and skips file deletion when aborted during execution', async () => {
    const { transcoder, ffmpeg } = await loadedTranscoder();
    const controller = new AbortController();
    ffmpeg.exec.mockImplementation(async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });

    await expect(
      transcoder.transcodeToProxy(file('filme.mov'), 'pure', undefined, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(ffmpeg.terminate).toHaveBeenCalledOnce();
    expect(ffmpeg.deleteFile).not.toHaveBeenCalled();
    expect(ffmpeg.off).toHaveBeenCalledWith('progress', expect.any(Function));

    const next = await transcoder.loadFFmpeg();
    expect(ffmpegMock.instances).toHaveLength(2);
    expect(next).toBe(ffmpegMock.instances[1]);
  });

  it('aborts after a pending FFmpeg load resolves without writing files and terminates the engine', async () => {
    let resolveLoad!: (value: unknown) => void;
    ffmpegMock.setNextLoad(
      new Promise((resolve) => {
        resolveLoad = resolve;
      }),
    );
    const transcoder = new VideoTranscoder();
    const controller = new AbortController();
    const pending = transcoder.transcodeToProxy(
      file('filme.mov'),
      'pure',
      undefined,
      controller.signal,
    );
    await vi.waitFor(() => expect(ffmpegMock.instances).toHaveLength(1));
    const ffmpeg = ffmpegMock.instances[0]!;

    controller.abort();
    resolveLoad(ffmpeg);

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(ffmpeg.terminate).toHaveBeenCalledOnce();
    expect(ffmpeg.writeFile).not.toHaveBeenCalled();
    expect(ffmpeg.deleteFile).not.toHaveBeenCalled();

    ffmpegMock.setNextLoad(null);
    const reloaded = await transcoder.loadFFmpeg();
    expect(ffmpegMock.instances).toHaveLength(2);
    expect(reloaded).toBe(ffmpegMock.instances[1]);
  });

  it('uses fast remux (-c:v copy) in pure mode when the input has a compatible 8-bit H.264 CodecPrivate', async () => {
    const { transcoder, ffmpeg } = await loadedTranscoder();
    // Real Matroska CodecID "V_MPEG4/ISO/AVC" + CodecPrivate [0x63, 0xA2] (VINT len 7 = 0x87)
    // containing AVCDecoderConfigurationRecord with profile_idc = 100 (High 8-bit), level 40 (4.0)
    const mkvH264Header = new Uint8Array([
      ...new TextEncoder().encode('\x1a\x45\xdf\xa3matroska\x86\x8fV_MPEG4/ISO/AVC'),
      0x63,
      0xa2,
      0x87,
      0x01,
      100,
      0x00,
      40,
      0xff,
      0xe1,
      0x00,
    ]);
    const h264Mkv = new File([mkvH264Header], 'lain_ep03.mkv', { type: 'video/x-matroska' });

    const result = await transcoder.transcodeToProxy(h264Mkv, 'pure');

    expect(result.name).toBe('lain_ep03_proxy.mp4');
    expect(ffmpeg.exec).toHaveBeenCalledOnce();
    const args = ffmpeg.exec.mock.calls[0]![0];
    expect(args).toEqual([
      '-i',
      expect.stringMatching(/^input_.*\.mkv$/),
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      expect.stringMatching(/^proxy_.*\.mp4$/),
    ]);
  });

  it('falls back to libx264 transcoding when fast remux fails, when MKV is Hi10P without avcC tag, or when profile cannot be proven', async () => {
    const { transcoder, ffmpeg } = await loadedTranscoder();
    ffmpeg.exec.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    const mkv8BitHeader = new Uint8Array([
      ...new TextEncoder().encode('matroska V_MPEG4/ISO/AVC'),
      0x63,
      0xa2,
      0x86,
      0x01,
      77,
      0x40,
      40,
      0xff,
      0xe1,
    ]);
    const brokenRemuxMkv = new File([mkv8BitHeader], 'episodio.mkv', { type: 'video/x-matroska' });

    const result = await transcoder.transcodeToProxy(brokenRemuxMkv, 'pure');

    expect(result.name).toBe('episodio_proxy.mp4');
    expect(ffmpeg.exec).toHaveBeenCalledTimes(2);
    expect(ffmpeg.exec.mock.calls[0]![0]).toContain('copy');
    expect(ffmpeg.exec.mock.calls[1]![0]).toContain('libx264');

    // 1. Real Matroska Hi10P (profile_idc = 110 in EBML CodecPrivate 0x63 0xA2, WITHOUT any 'avcC' ASCII string)
    ffmpeg.exec.mockClear();
    const hi10pMkvBytes = new Uint8Array([
      ...new TextEncoder().encode('\x1a\x45\xdf\xa3matroska\x86\x8fV_MPEG4/ISO/AVC'),
      0x63,
      0xa2,
      0x86,
      0x01,
      110,
      0x00,
      40,
      0xff,
      0xe1,
    ]);
    const hi10pMkv = new File([hi10pMkvBytes], 'anime_10bit.mkv', { type: 'video/x-matroska' });
    await transcoder.transcodeToProxy(hi10pMkv, 'pure');
    expect(ffmpeg.exec).toHaveBeenCalledOnce();
    expect(ffmpeg.exec.mock.calls[0]![0]).toContain('libx264');

    // 2. Conservative fallback when V_MPEG4/ISO/AVC is present without CodecPrivate proof
    ffmpeg.exec.mockClear();
    const unverifiedMkv = new File(
      [new TextEncoder().encode('matroska V_MPEG4/ISO/AVC without CodecPrivate')],
      'unverified.mkv',
      { type: 'video/x-matroska' },
    );
    await transcoder.transcodeToProxy(unverifiedMkv, 'pure');
    expect(ffmpeg.exec).toHaveBeenCalledOnce();
    expect(ffmpeg.exec.mock.calls[0]![0]).toContain('libx264');
  });

  it('serializes concurrent transcode operations', async () => {
    const { transcoder, ffmpeg } = await loadedTranscoder();
    let resolveFirstExec!: () => void;
    ffmpeg.exec
      .mockReturnValueOnce(
        new Promise<number>((resolve) => {
          resolveFirstExec = () => resolve(0);
        }),
      )
      .mockResolvedValueOnce(0);

    const first = transcoder.transcodeToProxy(file('primeiro.mov'), 'pure');
    await vi.waitFor(() => expect(ffmpeg.writeFile).toHaveBeenCalledTimes(1));
    const second = transcoder.transcodeToProxy(file('segundo.mov'), 'pure');
    await Promise.resolve();
    await Promise.resolve();
    expect(ffmpeg.writeFile).toHaveBeenCalledTimes(1);
    expect(ffmpeg.exec).toHaveBeenCalledTimes(1);

    resolveFirstExec();
    await expect(first).resolves.toHaveProperty('name', 'primeiro_proxy.mp4');
    await expect(second).resolves.toHaveProperty('name', 'segundo_proxy.mp4');
    expect(ffmpeg.writeFile).toHaveBeenCalledTimes(2);
    expect(ffmpeg.exec).toHaveBeenCalledTimes(2);
  });

  it('mounts WORKERFS when supported without buffering input via fetchFile and terminates when idle', async () => {
    vi.useFakeTimers();
    const { transcoder, ffmpeg } = await loadedTranscoder();
    const createDir = vi.fn(async () => true);
    const deleteDir = vi.fn(async () => true);
    const mount = vi.fn(async () => true);
    const unmount = vi.fn(async () => true);
    Object.assign(ffmpeg, { createDir, deleteDir, mount, unmount });

    const result = await transcoder.transcodeToProxy(file('zero_copy.mkv'), 'pure');

    expect(result.name).toBe('zero_copy_proxy.mp4');
    expect(ffmpegMock.fetchFile).not.toHaveBeenCalled();
    expect(ffmpeg.writeFile).not.toHaveBeenCalled();
    expect(createDir).toHaveBeenCalledOnce();
    expect(mount).toHaveBeenCalledWith(
      'WORKERFS',
      { files: [expect.any(File)] },
      expect.any(String),
    );
    expect(unmount).toHaveBeenCalledOnce();
    expect(deleteDir).toHaveBeenCalledOnce();
    expect(ffmpeg.terminate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(ffmpeg.terminate).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
});
