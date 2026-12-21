import { Blob as NativeBlob } from 'node:buffer';
import { expect, it } from 'vitest';
import { createTransferQueue } from '../src/features/file-transfer/model/transfer-queue';
import { driveFileDigest } from '../src/shared/crypto/drive-file-secret';
import { encryptFileParts } from '../src/shared/crypto/kasumi-crypto';

const mib = 1024 * 1024;

function report(label: string, samples: number[]) {
  const median = [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)];
  console.log(JSON.stringify({ label, samplesMs: samples, medianMs: median }));
}

it('measures reactive queue insertion without rendering or disk I/O', () => {
  const timings = new Map([500, 1000, 2000, 5000].map((count) => [count, [] as number[]]));
  for (let i = 0; i < 3; i++) {
    for (const [count, times] of timings) {
      const q = createTransferQueue();
      const group = q.startTransferGroup('test', true);
      const start = performance.now();
      q.batchTransfers(() => {
        for (let j = 0; j < count; j++)
          q.startTransfer('upload', 'file' + j, group, { initialStatus: 'pending' });
      });
      times.push(Math.round(performance.now() - start));
      expect(q.transfers.value).toHaveLength(count);
    }
  }
  for (const [count, times] of timings) report('queue-' + count, times);
});

it('measures full digest and encrypted suffix separately after warm-up', async () => {
  const data = new NativeBlob([new Uint8Array(64 * mib)]) as unknown as File;
  const offset = 60 * mib;
  const hashes: number[] = [];
  const encryption: number[] = [];
  for (let i = 0; i < 4; i++) {
    const start = performance.now();
    const digest = await driveFileDigest(data);
    const split = performance.now();
    const parts: Blob[] = [];
    for await (const part of encryptFileParts(
      data,
      new Uint8Array(32),
      new Uint8Array(24),
      undefined,
      undefined,
      undefined,
      offset,
    ))
      parts.push(part);
    const tail = new Blob(parts);
    const end = performance.now();
    expect(tail.size).toBe(4194620);
    expect(digest).toBe('6nsVb8moEMGBmE+eLaQz/u6yv4j/pNHw3BqSFUtb3Is=');
    if (i > 0) {
      hashes.push(Math.round(split - start));
      encryption.push(Math.round(end - split));
    }
  }
  report('digest-64MiB', hashes);
  report('suffix-from-60MiB', encryption);
  report(
    'digest-plus-suffix',
    hashes.map((v, i) => v + encryption[i]!),
  );
});
