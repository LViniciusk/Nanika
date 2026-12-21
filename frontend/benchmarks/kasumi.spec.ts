// @vitest-environment node
import { expect, it } from 'vitest';
import { contentDigest, streamKasumiContent } from '../src/entities/kasumi/model/kasumi-download';

it.each([256, 4096])(
  'folds %i MiB of verified FastCDC data into a synthetic destination',
  async (mib) => {
    // Independent reference digests from python-blake3 on 4 MiB, 256 MiB and 4 GiB of zeros.
    const hashHex = '04e52cd2da6a0e1f338b0078369130d96585c1de65057da5dd1283b12fb853e1';
    const fileHashHex =
      mib === 256
        ? '9216a60cba88b32b18349b83c57c22d2e3b514a9720916952e214e5fc065c538'
        : '7dde7c9fed144013fedbe2b0bbf2d82f004b60b589485851cdec29b27be408d7';
    const hash = Buffer.from(hashHex, 'hex');
    const size = 4 * 1024 ** 2;
    const chunks = Array.from({ length: mib / 4 }, () => ({ hash, hashHex, size }));
    const entry = {
      chunks,
      fileSize: BigInt(size * chunks.length),
      fileHashHex,
      fileHash: Buffer.from(fileHashHex, 'hex'),
    };
    let outstanding = 0,
      maximum = 0,
      written = 0;
    const rss = process.memoryUsage().rss;
    let peak = rss;
    const cpu = process.cpuUsage();
    const start = performance.now();
    await streamKasumiContent(entry, {
      concurrency: 6,
      async read() {
        outstanding += size;
        maximum = Math.max(outstanding, maximum);
        const data = new Uint8Array(size);
        if (!hash.equals(await contentDigest(data))) throw new Error('Incorrect chunk digest');
        return data;
      },
      write(data, offset) {
        if (offset !== written) throw new Error('Discontinuous stream');
        peak = Math.max(peak, process.memoryUsage().rss);
        written += data.length;
        outstanding -= data.length;
      },
    });
    const elapsedMs = performance.now() - start;
    const usage = process.cpuUsage(cpu);
    console.log(
      JSON.stringify({
        written,
        elapsedMs,
        cpuMs: (usage.system + usage.user) / 1000,
        maximum,
        rss,
        peak,
      }),
    );
    expect(written).toBe(mib * 1024 ** 2);
    expect(maximum).toBeLessThanOrEqual(16 * 1024 ** 2);
  },
);
