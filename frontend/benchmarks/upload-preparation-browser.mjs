import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const vite = await createServer({
  server: { host: '127.0.0.1', port: 0, open: false },
  logLevel: 'error',
});
let browser;
try {
  await vite.listen();
  browser = await chromium.launch();
  for (const [memory, effectiveType, saveData] of [
    [8, '4g', false],
    [4, '4g', false],
    [8, '3g', false],
    [8, '4g', true],
  ]) {
    const page = await browser.newPage();
    await page.route('**/prep.html', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
    );
    await page.route('https://www.googleapis.com/**', (route) => route.abort());
    await page.goto('http://127.0.0.1:' + vite.httpServer.address().port + '/prep.html');
    const output = await page.evaluate(
      async ({ memory, effectiveType, saveData }) => {
        Object.defineProperty(navigator, 'deviceMemory', { value: memory });
        Object.defineProperty(navigator, 'connection', { value: { effectiveType, saveData } });
        const { uploadGoogleResumable } =
          await import('/src/features/file-transfer/model/google-upload.ts');
        const { scheduleFolderUpload, policy } =
          await import('/src/features/file-transfer/model/transfer-scheduler.ts');
        const { driveFileDigest } = await import('/src/shared/crypto/drive-file-secret.ts');
        const { generateThumbnail } = await import('/src/shared/lib/media/thumbnail-generator.ts');
        const now = () => performance.now(),
          wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const prep = [];
        const mib = 1024 * 1024;
        const block = new Blob([new Uint8Array(mib)]);
        if (memory === 8 && effectiveType === '4g' && !saveData) {
          const canvas = document.createElement('canvas');
          canvas.width = 3840;
          canvas.height = 2160;
          const ctx = canvas.getContext('2d');
          const pixels = ctx.createImageData(canvas.width, canvas.height);
          for (let i = 0; i < pixels.data.length; i += 4) {
            pixels.data[i] = i >> 7;
            pixels.data[i + 1] = i >> 4;
            pixels.data[i + 2] = i >> 18;
            pixels.data[i + 3] = 255;
          }
          ctx.putImageData(pixels, 0, 0);
          const png = await new Promise((r) => canvas.toBlob(r, 'image/png'));
          const samples = [
            new File([png], 'image.png', { type: 'image/png' }),
            new File(Array(64).fill(block), 'sample.bin'),
          ];
          for (const file of samples) {
            for (let i = 0; i < 3; i++) {
              const start = now();
              const [digestMs, thumbMs] = await Promise.all([
                driveFileDigest(file).then(() => now() - start),
                generateThumbnail(file).then((data) => {
                  if (file.type && !data) throw Error('thumbnail');
                  return now() - start;
                }),
              ]);
              prep.push({ type: file.type || 'binary', bytes: file.size, digestMs, thumbMs });
            }
          }
        }
        let active = 0,
          peak = 0;
        const begin = now();
        await Promise.all(
          Array.from({ length: 30 }, () =>
            scheduleFolderUpload(async () => {
              peak = Math.max(peak, ++active);
              await wait(20);
              active--;
            }),
          ),
        );
        const queueMs = now() - begin;
        const total = 64 * mib;
        const sizes = [];
        let offset = 0,
          finalized = 0;
        const url = 'https://www.googleapis.com/upload/drive/simulation';
        globalThis.fetch = async (input, init) => {
          if (input !== url || init.credentials !== 'omit') throw Error('unexpected URL');
          const body = init.body;
          const expected = 'bytes ' + offset + '-' + (offset + body.size - 1) + '/' + total;
          if (init.headers['Content-Range'] !== expected) throw Error('offset');
          sizes.push(body.size / mib);
          await wait(20 + (body.size / mib) * 5);
          offset += body.size;
          return offset === total
            ? Response.json({ id: 'simulation' })
            : new Response(null, { status: 308, headers: { Range: 'bytes=0-' + (offset - 1) } });
        };
        const client = {
          post: async (path) => {
            if (path.endsWith('finalize-external')) {
              finalized++;
              return {};
            }
            return { session_uri: url, access_token: 'simulated' };
          },
        };
        async function* parts() {
          for (let i = 0; i < 64; i++) yield block;
        }
        const start = now();
        await uploadGoogleResumable({
          fileId: 1,
          client,
          encryptedSize: total,
          preparedParts: parts(),
        });
        if (
          finalized !== 1 ||
          offset !== total ||
          peak !== policy.concurrency ||
          sizes.some((v) => v * mib > policy.frameSize)
        )
          throw Error('frame policy');
        return {
          memory,
          effectiveType,
          saveData,
          peak,
          queueMs,
          sizes,
          elapsed: now() - start,
          prep,
        };
      },
      { memory, effectiveType, saveData },
    );
    console.log(JSON.stringify(output));
    await page.close();
  }
} finally {
  await browser?.close();
  await vite.close();
}
