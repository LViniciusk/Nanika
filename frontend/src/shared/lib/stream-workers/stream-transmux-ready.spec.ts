import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleTransmuxReady } from './stream-transmux-ready';

describe('stream-transmux ready handler', () => {
  function state(overrides: Record<string, unknown> = {}): any {
    return {
      videoDuration: null,
      initData: null,
      resolveReady: vi.fn(),
      terminalError: null,
      ...overrides,
    };
  }

  function mp4file(initSegs: unknown = { buffer: new ArrayBuffer(4) }): any {
    return {
      setSegmentOptions: vi.fn(),
      initializeSegmentation: vi.fn().mockReturnValue(initSegs),
      start: vi.fn(),
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does nothing once the parser has entered its terminal state', () => {
    const current = state({ terminalError: new Error('MP4_PARSER_ERROR') });
    const parser = mp4file();

    handleTransmuxReady({ duration: 900, timescale: 30, tracks: [] }, current, parser);

    expect(current.videoDuration).toBeNull();
    expect(current.initData).toBeNull();
    expect(parser.setSegmentOptions).not.toHaveBeenCalled();
    expect(parser.initializeSegmentation).not.toHaveBeenCalled();
    expect(parser.start).not.toHaveBeenCalled();
    expect(current.resolveReady).not.toHaveBeenCalled();
  });

  it('derives the duration from parser timescale units', () => {
    const current = state();
    const parser = mp4file();

    handleTransmuxReady({ duration: 900, timescale: 30, tracks: [] }, current, parser);

    expect(current.videoDuration).toBe(30);
  });

  it('leaves the stored duration alone when duration or timescale is unavailable', () => {
    for (const info of [
      { duration: 900, tracks: [] },
      { timescale: 30, tracks: [] },
      { duration: 900, timescale: 0, tracks: [] },
      { duration: 0, timescale: 30, tracks: [] },
    ]) {
      const current = state({ videoDuration: 5 });
      handleTransmuxReady(info as any, current, mp4file());
      expect(current.videoDuration).toBe(5);
    }
  });

  it('warns and still initializes segmentation when tracks metadata is missing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const current = state();
    const resolveReady = current.resolveReady;
    const parser = mp4file({ buffer: new ArrayBuffer(2) });

    handleTransmuxReady({ duration: 10, timescale: 1 }, current, parser);

    expect(warn).toHaveBeenCalledWith('[TransmuxWorker] onReady step 2: info.tracks is missing!');
    expect(parser.setSegmentOptions).not.toHaveBeenCalled();
    expect(current.initData).toEqual([
      { id: 0, codecString: 'video/mp4; codecs=""', buffer: expect.any(ArrayBuffer) },
    ]);
    expect(parser.start).toHaveBeenCalledTimes(1);
    expect(resolveReady).toHaveBeenCalledTimes(1);
    expect(current.resolveReady).toBeNull();
  });

  it('registers recognized tracks and combines their codecs in track order', () => {
    const current = state();
    const parser = mp4file({ buffer: new ArrayBuffer(8) });
    const video = { id: 1, codec: 'avc1.42E01E' };
    const audio = { id: 2, codec: 'mp4a.40.2' };

    handleTransmuxReady(
      {
        duration: 300,
        timescale: 600,
        videoTracks: [{ id: 1 }],
        audioTracks: [{ id: 2 }],
        tracks: [video, audio],
      },
      current,
      parser,
    );

    expect(parser.setSegmentOptions).toHaveBeenNthCalledWith(1, 1, null, {
      nbSamples: 35,
      rapAlignement: true,
    });
    expect(parser.setSegmentOptions).toHaveBeenNthCalledWith(2, 2, null, {
      nbSamples: 35,
      rapAlignement: true,
    });
    expect(current.initData).toEqual([
      {
        id: 0,
        codecString: 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
        buffer: expect.any(ArrayBuffer),
      },
    ]);
  });

  it('iterates tracks supplied as a record instead of an array', () => {
    const current = state();
    const parser = mp4file();

    handleTransmuxReady(
      {
        tracks: {
          first: { id: 'a', codec: 'avc1.4D401F', video: true },
          second: { id: 'b', codec: 'mp4a.40.2', audio: true },
        },
      },
      current,
      parser,
    );

    expect(parser.setSegmentOptions).toHaveBeenNthCalledWith(1, 'a', null, {
      nbSamples: 35,
      rapAlignement: true,
    });
    expect(parser.setSegmentOptions).toHaveBeenNthCalledWith(2, 'b', null, {
      nbSamples: 35,
      rapAlignement: true,
    });
    expect(current.initData[0].codecString).toBe('video/mp4; codecs="avc1.4D401F, mp4a.40.2"');
  });

  it('recognizes tracks through track lists, codec strings, and media flags', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const current = state();
    const parser = mp4file();
    const tracks = [
      { id: 10, codec: 'from-video-list' },
      { id: 11, codec: 'from-audio-list' },
      { id: 12, codec: 'from-codec-string' },
      { id: 13, video: true },
      { id: 14, audio: true },
    ];

    handleTransmuxReady(
      {
        videoTracks: [{ id: 10 }],
        audioTracks: [{ id: 11 }],
        tracks,
      },
      current,
      parser,
    );

    expect(parser.setSegmentOptions).toHaveBeenCalledTimes(5);
    expect(parser.setSegmentOptions.mock.calls.map(([id]: any[]) => id)).toEqual([
      10, 11, 12, 13, 14,
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('skips malformed and unrecognized tracks while still initializing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const current = state();
    const parser = mp4file({ buffer: new ArrayBuffer(1) });

    handleTransmuxReady(
      {
        tracks: [null, 'not-a-track', 7, { id: 20 }, { id: 21, codec: '' }] as any,
      },
      current,
      parser,
    );

    expect(parser.setSegmentOptions).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenNthCalledWith(
      1,
      '[TransmuxWorker] onReady step 4: Skipping unknown track type:',
      20,
    );
    expect(warn).toHaveBeenNthCalledWith(
      2,
      '[TransmuxWorker] onReady step 4: Skipping unknown track type:',
      21,
    );
    expect(current.initData).toHaveLength(1);
    expect(current.initData[0].codecString).toBe('video/mp4; codecs=""');
  });

  it('does not start the parser when startProcessing is false but still resolves readiness', () => {
    const current = state();
    const resolveReady = current.resolveReady;
    const parser = mp4file();

    handleTransmuxReady({ tracks: [] }, current, parser, false);

    expect(parser.start).not.toHaveBeenCalled();
    expect(resolveReady).toHaveBeenCalledTimes(1);
    expect(current.resolveReady).toBeNull();
  });

  it('publishes no init segment when segmentation returns nothing', () => {
    const parsers = [mp4file(null), mp4file({}), mp4file()];
    parsers[2].initializeSegmentation.mockReturnValue(undefined);
    for (const parser of parsers) {
      const current = state();
      const resolveReady = current.resolveReady;

      handleTransmuxReady({ tracks: [] }, current, parser);

      expect(current.initData).toEqual([]);
      expect(parser.start).toHaveBeenCalledTimes(1);
      expect(resolveReady).toHaveBeenCalledTimes(1);
    }
  });

  it('tolerates a missing ready callback once initialization finishes', () => {
    const current = state({ resolveReady: null });
    const parser = mp4file();

    expect(() => handleTransmuxReady({ tracks: [] }, current, parser)).not.toThrow();
    expect(parser.start).toHaveBeenCalledTimes(1);
  });

  it('rejects recognized tracks with unsafe codec characters', () => {
    const current = state();
    const parser = mp4file();

    expect(() =>
      handleTransmuxReady(
        {
          videoTracks: [{ id: 1 }],
          tracks: [{ id: 1, codec: 'avc1.42E01E"; evil=1' }],
        },
        current,
        parser,
      ),
    ).toThrow('MP4_INVALID_CODEC');
    expect(parser.setSegmentOptions).not.toHaveBeenCalled();
  });
});
