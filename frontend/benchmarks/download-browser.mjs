import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import process from 'node:process';
import { chromium, firefox, webkit } from '@playwright/test';
import { createServer } from 'vite';

const engine = process.argv[2] ?? 'chromium';
const blocks = Number(process.argv[3] ?? 33);
assert.ok(Number.isSafeInteger(blocks) && blocks >= 33 && blocks <= 2560);
const vite = await createServer({
  server: { host: '127.0.0.1', port: 0, open: false },
  logLevel: 'error',
  plugins: [
    {
      name: 'download-page',
      configureServer(server) {
        server.middlewares.use('/download-bench.html', (_req, response) => {
          response.setHeader('Content-Type', 'text/html');
          response.end('<!doctype html><body>Local download test</body>');
        });
      },
    },
  ],
});
let browser;
try {
  await vite.listen();
  browser = await { chromium, firefox, webkit }[engine].launch({
    headless: process.env.HEADED !== '1',
    ...(engine === 'chromium' ? { args: ['--enable-precise-memory-info'] } : {}),
  });
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
  await page.goto(origin + '/download-bench.html');
  const run = async (encrypted) => {
    let workers = 0;
    const created = () => workers++;
    page.on('worker', created);
    const started = performance.now();
    const [download, stats] = await Promise.all([
      page.waitForEvent('download', { timeout: 60000 }),
      page.evaluate(
        async ({ blocks, encrypted }) => {
          Object.defineProperty(window, 'showSaveFilePicker', {
            value: undefined,
            configurable: true,
          });
          const { openDownloadWritable } =
            await import('/src/shared/lib/transfers/download-destination.ts');
          const output = await openDownloadWritable('ação-😀.bin', blocks * 4194304);
          if (!output) throw new Error('No streaming destination');
          const data = new Uint8Array(4194304);
          let peak = 0;
          const write = async (bytes) => {
            await output.write(bytes);
            peak = Math.max(peak, performance.memory?.usedJSHeapSize ?? 0);
          };
          try {
            if (encrypted) {
              const { encryptFileParts } = await import('/src/shared/crypto/kasumi-crypto.ts');
              const { streamDecryptEntryChunks } =
                await import('/src/features/file-transfer/model/file-transfer.ts');
              const key = crypto.getRandomValues(new Uint8Array(32));
              const file = new File(
                Array.from({ length: blocks }, (_, i) => new Blob([data.fill(i % 256)])),
                'sample.bin',
              );
              const parts = [];
              for await (const part of encryptFileParts(
                file,
                key,
                crypto.getRandomValues(new Uint8Array(24)),
                '{}',
              ))
                parts.push(part);
              const source = new Blob(parts);
              const entry = {
                id: 1,
                kind: 'file',
                sizeBytes: source.size,
                storageProvider: 'local',
              };
              await streamDecryptEntryChunks(
                entry,
                key,
                write,
                undefined,
                undefined,
                async (start, end) => source.slice(start, end + 1),
              );
            } else {
              for (let i = 0; i < blocks; i++) await write(data.fill(i % 256));
            }
            await output.close();
            return { peakPageHeap: peak || null };
          } catch (error) {
            await output.abort?.();
            throw error;
          }
        },
        { blocks, encrypted },
      ),
    ]);
    const path = await download.path();
    const ms = Math.round(performance.now() - started);
    page.off('worker', created);
    const size = (await stat(path)).size;
    assert.equal(size, blocks * 4194304);
    assert.equal(download.suggestedFilename(), 'ação-😀.bin');
    const actual = createHash('sha256'),
      expected = createHash('sha256');
    for await (const bytes of createReadStream(path, { highWaterMark: 4194304 }))
      actual.update(bytes);
    const block = Buffer.alloc(4194304);
    for (let i = 0; i < blocks; i++) expected.update(block.fill(i % 256));
    assert.equal(actual.digest('hex'), expected.digest('hex'));
    if (encrypted) assert.ok(workers > 0);
    await download.delete();
    console.log(
      JSON.stringify({ engine, encrypted, size, ms, workers, ...stats, sha256Verified: true }),
    );
  };
  await run(false);
  // Assemble an encrypted fixture only for small test sizes. The stress case
  // deliberately avoids keeping the entire input or output in memory.
  if (blocks === 33) {
    await run(true);
    await page.evaluate(async () => {
      const { cacheIdentity, storeCiphertext } =
        await import('/src/entities/kasumi/model/cipher-cache.ts');
      await storeCiphertext(cacheIdentity(2, 'object'), Uint8Array.of(9, 12, 7));
    });
    await page.reload();
    const cache = await page.evaluate(async () => {
      const { cacheIdentity, readCiphertext, storeCiphertext } =
        await import('/src/entities/kasumi/model/cipher-cache.ts');
      const key = cacheIdentity(2, 'object');
      const saved = await readCiphertext(key);
      const separateVault = await readCiphertext(cacheIdentity(1, 'object'));
      await storeCiphertext(key, null);
      return {
        saved: saved && Array.from(saved),
        separateVault,
        deleted: await readCiphertext(key),
      };
    });
    assert.deepEqual(cache, { saved: [9, 12, 7], separateVault: null, deleted: null });
    const aborted = await page.evaluate(async () => {
      const { openBrowserDownload } = await import('/src/shared/lib/transfers/browser-download.ts');
      const cancel = new AbortController();
      const destination = await openBrowserDownload('aborted.bin', cancel.signal);
      if (!destination) throw new Error('No stream');
      const url = document.querySelector('iframe').src;
      // Cancel while waiting for the download manager to request the next block.
      const writing = destination.write(new Uint8Array(1024));
      cancel.abort();
      const results = await Promise.allSettled([writing, destination.close()]);
      return {
        errors: results.map((result) => (result.status === 'rejected' ? result.reason.name : null)),
        active: Boolean(document.querySelector('iframe')),
        url,
      };
    });
    assert.deepEqual(aborted.errors, ['AbortError', 'AbortError']);
    assert.equal(aborted.active, false);
    const probe = await context.newPage();
    const replay = await probe.goto(aborted.url, { waitUntil: 'commit', timeout: 10000 });
    assert.equal(replay.status(), 410);
    await probe.close();
    console.log(
      JSON.stringify({ engine, cipherCache: true, cancellation: true, replayRejected: true }),
    );
  }
} finally {
  await browser?.close();
  await vite.close();
}
