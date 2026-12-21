import { chromium } from '@playwright/test';
import { createServer } from 'vite';
const vite = await createServer({
  server: { host: '127.0.0.1', port: 0, open: false },
  logLevel: 'error',
});
await vite.listen();
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.route('**/cost.html', (r) =>
    r.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
  );
  await page.goto('http://127.0.0.1:' + vite.httpServer.address().port + '/cost.html');
  console.log(
    JSON.stringify(
      await page.evaluate(async () => {
        const { appConfig } = await import('/src/shared/config/app-config.ts');
        const { uploadLocal } = await import('/src/features/file-transfer/model/local-upload.ts');
        const { requests } = await import('/src/shared/lib/transfers/request-scheduler.ts');
        appConfig.uploadApiUrl = 'https://upload.example.invalid/backend';
        const wait = (ms) => new Promise((r) => setTimeout(r, ms)),
          now = () => performance.now();
        const B = 4 * 1024 * 1024,
          total = B * 16,
          blob = new Blob([new Uint8Array(B)]);
        async function* parts() {
          for (let i = 0; i < 16; i++) yield blob;
        }
        async function test(slots) {
          const seen = new Set(),
            start = now();
          Object.defineProperty(navigator, 'connection', {
            configurable: true,
            value: { saveData: slots === 1 },
          });
          let next = start,
            active = 0,
            peak = 0,
            context = false;
          const client = {
            post: async (url, b, { headers }) => {
              const k = Number(headers['X-Chunk-Index']);
              if (seen.has(k) || !Number.isInteger(k) || k < 0 || k >= 16 || b.size !== B)
                throw Error('bad chunk');
              if (k > 0 && !context) throw Error('missing recovery context');
              peak = Math.max(peak, ++active);
              seen.add(k);
              next = Math.max(now(), next) + 80;
              await wait(next - now() + 50);
              if (k === 0) context = true;
              --active;
            },
          };
          await uploadLocal({ client, fileId: 1, encryptedSize: total, preparedParts: parts() });
          if (peak !== slots) throw Error('concurrency mismatch ' + peak);
          if (seen.size !== 16) throw Error('missing frames');
          return { slots, ms: now() - start };
        }
        const results = [];
        for (const s of [1, 2, 2, 1, 1, 2]) results.push(await test(s));
        const { generateBaseNonce, calculateEncryptedSize, decryptFile } =
          await import('/src/shared/crypto/kasumi-crypto.ts');
        const data = Uint8Array.from({ length: B * 4 + 713 }, (_, i) => (i * 131 + 103) % 251);
        const file = new File([data], 'test.bin');
        const fdk = crypto.getRandomValues(new Uint8Array(32));
        const baseNonce = generateBaseNonce(),
          metadata = '{}';
        const encryptedSize = calculateEncryptedSize(file.size, metadata);
        const blocks = [],
          confirmations = [];
        let attempt = 0;
        const client = {
          post: async (_url, blob, { headers }) => {
            const i = Number(headers['X-Chunk-Index']);
            if (i === 1 && attempt++ === 0) {
              blocks[i] = blob;
              throw new TypeError('transient');
            }
            if (blocks[i] && blocks[i] !== blob) throw Error('retried different ciphertext');
            blocks[i] = blob;
            await wait(10);
            confirmations.push(i);
          },
        };
        const ctx = { fileId: 2, client, file, fdk, baseNonce, metadata, encryptedSize };
        await uploadLocal(ctx);
        const recovery = [0, 2, 4];
        const reference = new Uint8Array(await new Blob(blocks).arrayBuffer());
        delete blocks[1];
        delete blocks[3];
        confirmations.length = 0;
        const progress = [];
        const play = requests.run('playback', () => wait(200));
        await uploadLocal(
          { ...ctx, onProgress: ({ loaded }) => progress.push(loaded) },
          new Set(recovery),
        );
        await play;
        const resumed = new Blob(blocks);
        const cipher = new Uint8Array(await resumed.arrayBuffer());
        const decoded = new Uint8Array(
          await (await decryptFile(resumed, fdk, encryptedSize)).arrayBuffer(),
        );
        fdk.fill(0);
        if (
          confirmations.join(',') !== '1,3' ||
          progress.at(-1) !== encryptedSize ||
          reference.length !== cipher.length ||
          !reference.every((b, i) => b === cipher[i]) ||
          data.length !== decoded.length ||
          !data.every((b, i) => b === decoded[i])
        )
          throw Error('integrity');
        return {
          results,
          resumedBytes: cipher.length,
          verifiedPlaintext: decoded.length,
          confirmations,
          progress,
        };
      }),
    ),
  );
} finally {
  await browser.close();
  await vite.close();
}
