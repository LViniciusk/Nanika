import { describe, expect, it, vi } from 'vitest';
import { buildKasumiMp4ThumbnailClip } from './kasumi-video-thumbnail';
import type { ChunkedFileEntry } from './types';

// FFmpeg generated this 32 by 32 H.264 frame with moov at byte 78 and frame data at byte 48.
const MP4 = Uint8Array.from(
  atob(
    'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAACZtZGF0AAAAGmWIhAS//ujJ/MsteeZ1' +
      'GomWWg+VpxuwcC/hAAADFG1vb3YAAABsbXZoZAAAAAAAAAAAAAAAAAAAA+gAAAPoAAEAAAEAAAAAAAAAAAAAAAAB' +
      'AAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAI/' +
      'dHJhawAAAFx0a2hkAAAAAwAAAAAAAAAAAAAAAQAAAAAAAAPoAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAA' +
      'AAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAgAAAAIAAAAAAAJGVkdHMAAAAcZWxzdAAAAAAAAAABAAAD6AAAAAAAAQAA' +
      'AAABt21kaWEAAAAgbWRoZAAAAAAAAAAAAAAAAAAAQAAAAEAAVcQAAAAAAC1oZGxyAAAAAAAAAAB2aWRlAAAAAAAA' +
      'AAAAAAAAVmlkZW9IYW5kbGVyAAAAAWJtaW5mAAAAFHZtaGQAAAABAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAA' +
      'AAAAAAEAAAAMdXJsIAAAAAEAAAEic3RibAAAAL5zdHNkAAAAAAAAAAEAAACuYXZjMQAAAAAAAAABAAAAAAAAAAAA' +
      'AAAAAAAAAAAgACAASAAAAEgAAAAAAAAAARRMYXZjNjEuMy4xMDAgbGlieDI2NAAAAAAAAAAAAAAAABj//wAAADRh' +
      'dmNDAWQACv/hABdnZAAKrLIS2AiAAAADAIAAAAMBR4kTJAEABmjrw8siwP34+AAAAAAQcGFzcAAAAAEAAAABAAAA' +
      'FGJ0cnQAAAAAAAAA8AAAAPAAAAAYc3R0cwAAAAAAAAABAAAAAQAAQAAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEA' +
      'AAABAAAAFHN0c3oAAAAAAAAAHgAAAAEAAAAUc3RjbwAAAAAAAAABAAAAMAAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAA' +
      'IWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRvbwAAABxkYXRhAAAAAQAAAABMYXZm' +
      'NjEuMS4xMDA=',
  ),
  (byte) => byte.charCodeAt(0),
);

function manifest(sizes: number[]): ChunkedFileEntry {
  const hash = new Uint8Array(32);
  return {
    fileHash: hash,
    fileHashHex: '00'.repeat(32),
    fileSize: BigInt(sizes.reduce((sum, size) => sum + size, 0)),
    chunks: sizes.map((size) => ({ size, hash, hashHex: '00'.repeat(32) })),
  };
}

describe('Kasumi MP4 thumbnails', () => {
  it('jumps to the split tail index and reads only the missing bytes for the keyframe', async () => {
    const entry = manifest([48, 30, 100, MP4.length - 178]);
    const starts = [0, 48, 78, 178, MP4.length];
    const reads: number[] = [];
    const clip = await buildKasumiMp4ThumbnailClip(
      MP4.slice(0, 48),
      entry,
      async (_entry, index) => {
        reads.push(index);
        return MP4.slice(starts[index], starts[index + 1]);
      },
      new AbortController().signal,
    );

    expect(reads).toEqual([2, 3, 1]);
    expect(clip?.type).toBe('video/mp4');
    expect(clip?.size).toBeGreaterThan(30);
  });

  it('leaves metadata beyond the thumbnail byte budget unread', async () => {
    const readChunk = vi.fn();
    const clip = await buildKasumiMp4ThumbnailClip(
      MP4.slice(0, 78),
      manifest([78, 9 * 1024 * 1024]),
      readChunk,
      new AbortController().signal,
    );

    expect(clip).toBeNull();
    expect(readChunk).not.toHaveBeenCalled();
  });
});
