import { discoverMp4Metadata } from './mp4-metadata';
import { generateVideoPrefixThumbnail } from '@/shared/lib/media/thumbnail-generator';
import { buildFastCdcChunkIndex, findChunkForByteOffset } from './kasumi-video-stream';
import { KASUMI_CHUNK_SIZE, type ChunkedFileEntry } from './types';

const MAX_EXTRA_BYTES = 8 * 1024 * 1024;
const MAX_EXTRA_CHUNKS = 3;

type ReadChunk = (
  entry: ChunkedFileEntry,
  index: number,
  signal: AbortSignal,
) => Promise<Uint8Array>;

export async function generateKasumiVideoThumbnail(
  prefix: Uint8Array,
  mimeType: string,
  signal: AbortSignal,
  entry: ChunkedFileEntry | null,
  readChunk: ReadChunk,
): Promise<string | null> {
  if (!prefix.length || signal.aborted) return null;
  let clip: Blob | null = null;
  if (entry && (mimeType === 'video/mp4' || mimeType === 'video/quicktime')) {
    try {
      clip = await buildKasumiMp4ThumbnailClip(prefix, entry, readChunk, signal);
    } catch {
      // The browser may still be able to decode the prefix if MP4Box rejected it.
    }
  }
  signal.throwIfAborted();
  return generateVideoPrefixThumbnail(
    clip ?? new Blob([new Uint8Array(prefix)], { type: mimeType }),
    signal,
  );
}

export async function buildKasumiMp4ThumbnailClip(
  prefix: Uint8Array,
  entry: ChunkedFileEntry,
  readChunk: ReadChunk,
  signal: AbortSignal,
): Promise<Blob | null> {
  const { createFile, DataStream, MP4BoxBuffer } = await import('mp4box');
  signal.throwIfAborted();
  const file = createFile();
  const append = (data: Uint8Array, offset: number) =>
    file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(new Uint8Array(data).buffer, offset));
  const nextOffset = append(prefix, 0);
  if (file.moov || !file.ftyp) return null;

  const index = buildFastCdcChunkIndex(entry);
  const chunks = new Map<number, Uint8Array>();
  let bytesRemaining = MAX_EXTRA_BYTES;

  async function readFromOffset(offset: number): Promise<Uint8Array | null> {
    if (offset < prefix.length) return prefix.subarray(offset);
    if (!Number.isSafeInteger(offset) || offset >= index.totalSize) return null;
    signal.throwIfAborted();
    const span = findChunkForByteOffset(index, offset);
    if (!span) return null;
    let bytes = chunks.get(span.index);
    if (!bytes) {
      if (chunks.size >= MAX_EXTRA_CHUNKS || span.size > bytesRemaining) return null;
      bytes = await readChunk(entry, span.index, signal);
      chunks.set(span.index, bytes);
      signal.throwIfAborted();
      if (bytes.length !== span.size) return null;
      bytesRemaining -= bytes.length;
    }
    return bytes.subarray(offset - span.startOffset);
  }

  try {
    const ready = await discoverMp4Metadata({
      firstEnd: prefix.length,
      totalSize: index.totalSize,
      suggested: nextOffset,
      signal,
      ready: () => Boolean(file.moov),
      maxReads: MAX_EXTRA_CHUNKS,
      append: async (offset) => {
        const bytes = await readFromOffset(offset);
        if (!bytes?.length) return null;
        return { end: offset + bytes.length, suggested: append(bytes, offset) };
      },
    });
    if (!ready) return null;

    const track = file.getInfo().videoTracks[0];
    if (!track) return null;
    const samples = file.getTrackSamplesInfo(track.id);
    const sample = samples?.find(
      (candidate) => candidate.is_sync && candidate.size > 0 && candidate.size <= KASUMI_CHUNK_SIZE,
    );
    if (
      !sample ||
      !Number.isSafeInteger(sample.offset) ||
      sample.offset < 0 ||
      sample.offset + sample.size > index.totalSize
    )
      return null;

    const frame = new Uint8Array(sample.size);
    try {
      for (let cursor = 0; cursor < frame.length;) {
        const bytes = await readFromOffset(sample.offset + cursor);
        if (!bytes?.length) return null;
        const part = bytes.subarray(0, frame.length - cursor);
        frame.set(part, cursor);
        cursor += part.length;
      }

      // Remux just the keyframe on a zero-based timeline, independent of the source's edit list.
      const trak = file.getTrackById(track.id);
      if (trak.boxes) trak.boxes = trak.boxes.filter((box) => box.type !== 'edts');
      sample.cts = sample.dts = trak.first_dts ?? 0;
      sample.data = frame;
      sample.alreadyRead = frame.length;
      file.onSegment = () => {};
      file.setSegmentOptions(track.id, null, { nbSamples: 1 });
      const init = file.initializeSegmentation().buffer;
      const fragment = file.createFragment(
        track.id,
        sample.number,
        sample.number,
        new DataStream(),
      );
      return fragment ? new Blob([init, fragment.buffer], { type: 'video/mp4' }) : null;
    } finally {
      frame.fill(0);
    }
  } finally {
    for (const bytes of chunks.values()) bytes.fill(0);
  }
}
