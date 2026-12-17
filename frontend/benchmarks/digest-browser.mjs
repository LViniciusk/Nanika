import { Buffer } from 'node:buffer';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const dir = await mkdtemp(join(tmpdir(), 'nanika-digest-'));
const vite = await createServer({
  server: { host: '127.0.0.1', port: 0, open: false },
  logLevel: 'error',
});
let browser;
try {
  await vite.listen();
  browser = await chromium.launch();
  const url = 'http://127.0.0.1:' + vite.httpServer.address().port;
  for (const mib of [64, 256]) {
    const path = join(dir, 'benchmark.bin');
    const out = await open(path, 'w');
    const block = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < block.length; i++) block[i] = i % 251;
    try {
      for (let i = 0; i < mib; i++) {
        block[0] = i;
        await out.writeFile(block);
      }
    } finally {
      await out.close();
    }
    let expected;
    for (const mode of ['blake2b', 'blake3', 'parallel']) {
      const page = await browser.newPage();
      let workers = 0;
      page.on('worker', () => workers++);
      await page.route('**/benchmark.html', (r) =>
        r.fulfill({ contentType: 'text/html', body: '<!doctype html><input type=file>' }),
      );
      await page.goto(url + '/benchmark.html');
      await page.setInputFiles('input', path);
      const runs = await page.evaluate(async (mode) => {
        if (mode === 'blake3') Object.defineProperty(window, 'Worker', { value: undefined });
        const { driveFileDigest } =
          mode === 'blake2b'
            ? await import('/benchmarks/blake2b.ts')
            : await import('/src/shared/crypto/drive-file-secret.ts');
        const file = document.querySelector('input').files[0];
        const result = [];
        for (let i = 0; i < 4; i++) {
          const start = performance.now();
          let last = start,
            lag = 0;
          const tick = () => {
            const now = performance.now();
            lag = Math.max(lag, now - last - 5);
            last = now;
          };
          const timer = setInterval(tick, 5);
          const hash = await driveFileDigest(file);
          clearInterval(timer);
          tick();
          result.push({ ms: Math.round(last - start), lag: Math.round(lag), hash });
        }
        return result;
      }, mode);
      if (mode === 'blake3') expected = runs[0].hash;
      for (const run of runs) assert.equal(run.hash, expected ?? runs[0].hash);
      if (mode === 'parallel') assert.ok(workers > 0, 'Parallel digest did not launch any workers');
      const median = (key) =>
        runs
          .slice(1)
          .map((r) => r[key])
          .sort((a, b) => a - b)[1];
      console.log(
        JSON.stringify({
          mode,
          mib,
          workers,
          coldMs: runs[0].ms,
          medianMs: median('ms'),
          medianMaxLagMs: median('lag'),
          samplesMs: runs.slice(1).map((r) => r.ms),
        }),
      );
      await page.close();
    }
  }
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('pageerror', String(e).slice(0, 130)));
  page.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') console.log(msg.text().slice(0, 120));
  });
  await page.route('**/benchmark.html', (r) =>
    r.fulfill({ contentType: 'text/html', body: '<!doctype html><body>test</body>' }),
  );
  await page.goto(url + '/benchmark.html');
  const timings = await page.evaluate(async () => {
    const { vaultSession } = await import('/src/entities/vault/model/vault-session.ts');
    const { authSession } = await import('/src/entities/session/api/auth-session.ts');
    const { appConfig } = await import('/src/shared/config/app-config.ts');
    const { uploadFile } = await import('/src/features/file-transfer/model/file-transfer.ts');
    const { decryptFile, encryptName } = await import('/src/shared/crypto/kasumi-crypto.ts');
    const { decodeDriveFileKey } = await import('/src/shared/crypto/drive-file-secret.ts');
    const data = new File([new Uint8Array(64 * 1024 * 1024)], 'test.bin');
    let fdk, parts, first, start, init;
    vaultSession.isUnlocked = { value: true };
    vaultSession.encryptMetadataName = async (value) => {
      if (/^[^.]+={1}\./.test(value)) fdk = decodeDriveFileKey(value.split('.')[0]);
      return await encryptName(value, new Uint8Array(32));
    };
    appConfig.uploadApiUrl = 'https://uploads.test';
    authSession.getApiClient = () => ({
      post: async (url, body) => {
        if (url === '/files') {
          await new Promise((resolve) => setTimeout(resolve, 100));
          init = performance.now();
          return { file_id: 1 };
        }
        if (!parts.length) first = performance.now();
        parts.push(body);
        return {};
      },
    });
    const results = [];
    for (let i = 0; i < 4; i++) {
      parts = [];
      start = performance.now();
      await uploadFile(data, null);
      const elapsed = performance.now() - start;
      results.push({
        firstBodyMs: Math.round(first - start),
        afterInitMs: Math.round(first - init),
        totalMs: Math.round(elapsed),
        frames: parts.length,
      });
    }
    const container = new Blob(parts);
    const plain = await decryptFile(container, fdk, container.size);
    if (plain.size !== data.size || new Uint8Array(await plain.arrayBuffer()).some((c) => c !== 0))
      throw new Error('invalid decryption');
    return results;
  });
  console.log(JSON.stringify({ uploadMiB: 64, initDelayMs: 100, timings }));
} finally {
  await browser?.close();
  await vite.close();
  await rm(dir, { recursive: true, force: true });
}
