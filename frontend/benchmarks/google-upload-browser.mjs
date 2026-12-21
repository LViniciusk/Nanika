// Exercise a real file input, uploadFile, the browser's CORS/redirect path and
// a local resumable receiver. No live Google account or Nanika server is used.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { chromium, firefox } from '@playwright/test';
import { createServer } from 'vite';

const engine = process.argv[2] ?? 'firefox';
assert.ok(['firefox', 'chromium'].includes(engine));
const compare = process.argv.includes('--compare');
const directory = await mkdtemp(join(tmpdir(), 'nanika-capture-'));
const filename = process.env.NANIKA_TEST_CAPTURE || join(directory, 'synthetic capture.mp4');
const token = 'synthetic';
let receiver;

function handle(req, res) {
  const run = receiver;
  res.setHeader('Access-Control-Allow-Origin', run.origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET,PUT');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'authorization,content-type,content-range,x-guploader-no-308',
  );
  res.setHeader(
    'Access-Control-Expose-Headers',
    run.mode === 'filtered' ? 'Range' : 'Range,X-HTTP-Status-Code-Override',
  );
  if (req.url === '/unexpected') {
    run.redirects++;
    res.writeHead(403).end();
    return;
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return;
  }
  if (req.method === 'GET' && req.url === '/sealed') {
    res.writeHead(200).end(Buffer.concat(run.data));
    return;
  }
  if (
    req.url !== '/part' ||
    req.method !== 'PUT' ||
    req.headers.authorization !== 'Bearer ' + token ||
    req.headers.cookie
  ) {
    res.writeHead(403).end();
    return;
  }
  const parts = [];
  req.on('data', (part) => parts.push(part));
  req.on('end', () => {
    run.puts++;
    const body = Buffer.concat(parts);
    if (run.mode === 'redirect') {
      res.writeHead(308, { Location: '/unexpected' }).end();
      return;
    }
    const range = req.headers['content-range'];
    if (range === 'bytes */' + run.total && !body.length) {
      run.probes++;
    } else {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
      if (
        !match ||
        +match[1] !== run.bytes ||
        +match[2] !== run.bytes + body.length - 1 ||
        !body.length ||
        +match[2] >= +match[3] ||
        (run.total && run.total !== +match[3])
      ) {
        res.writeHead(400).end();
        return;
      }
      run.total = +match[3];
      const partial = run.mode === 'partial' && !run.bytes;
      const received = partial ? body.subarray(0, 2 ** 20) : body;
      run.bytes += received.length;
      run.data.push(received);
      if (partial) {
        res.writeHead(503).end();
        return;
      }
    }
    if (run.bytes === run.total) {
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ id: 'sealed' }));
      return;
    }
    run.acks++;
    res.setHeader('Range', 'bytes=0-' + (run.bytes - 1));
    if (req.headers['x-guploader-no-308'] === 'yes' && run.mode !== 'legacy') {
      run.overrides++;
      res.setHeader('X-HTTP-Status-Code-Override', '308');
      res.writeHead(200).end();
    } else res.writeHead(308).end();
  });
}

const endpoint = createHttpServer(handle);
const vite = await createServer({
  server: { host: '127.0.0.1', port: 0, open: false },
  logLevel: 'error',
  plugins: [
    {
      name: 'capture-input',
      configureServer(server) {
        server.middlewares.use('/capture.html', (_req, res) => {
          res.setHeader('Content-Type', 'text/html');
          res.end('<!doctype html><input type="file">');
        });
      },
    },
  ],
});
let browser;
try {
  if (!process.env.NANIKA_TEST_CAPTURE)
    await writeFile(filename, Buffer.alloc(34 * 1024 ** 2 + 77, 0x1f));
  const bytes = (await stat(filename)).size;
  assert.ok(
    bytes > 32 * 1024 ** 2 && bytes <= 128 * 1024 ** 2,
    'Use a synthetic capture between 32 and 128 MiB',
  );
  const expected = createHash('sha256')
    .update(await readFile(filename))
    .digest('hex');
  await new Promise((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
  await vite.listen();
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
  const target = 'http://127.0.0.1:' + endpoint.address().port;
  browser = await (engine === 'firefox' ? firefox : chromium).launch();
  for (const mode of [
    ...(compare ? ['legacy'] : []),
    'normal',
    'filtered',
    'partial',
    'redirect',
  ]) {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    receiver = {
      origin,
      mode,
      puts: 0,
      probes: 0,
      acks: 0,
      overrides: 0,
      bytes: 0,
      total: 0,
      data: [],
      redirects: 0,
    };
    await page.goto(origin + '/capture.html');
    await page.locator('input').setInputFiles(filename);
    const result = await page.evaluate(
      async ({ target, token }) => {
        const { vaultSession } = await import('/src/entities/vault/model/vault-session.ts');
        const { authSession } = await import('/src/entities/session/api/auth-session.ts');
        const { uploadFile } = await import('/src/features/file-transfer/model/file-transfer.ts');
        const { encryptName, decryptName, decryptFile } =
          await import('/src/shared/crypto/kasumi-crypto.ts');
        const { decodeDriveFileKey, parseDriveFileSecret } =
          await import('/src/shared/crypto/drive-file-secret.ts');
        const url =
          'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=synthetic';
        const raw = globalThis.fetch;
        globalThis.fetch = (input, init) => {
          if (input === url) return raw(target + '/part', init);
          if (new URL(input, globalThis.location.href).origin !== globalThis.location.origin)
            throw new Error('unexpected request');
          return raw(input, init);
        };
        const input = globalThis.document.querySelector('input');
        const file = input.files[0];
        input.value = '';
        const key = globalThis.crypto.getRandomValues(new Uint8Array(32));
        vaultSession.isUnlocked = { value: true };
        vaultSession.encryptMetadataName = (name) => encryptName(name, key);
        let record = null,
          finalized = 0,
          progress = 0;
        authSession.getApiClient = () => ({
          post: async (path, body) => {
            if (path === '/files') {
              record = body;
              return { file_id: 1 };
            }
            if (path === '/files/1/external-upload-session')
              return { session_uri: url, access_token: token };
            if (path === '/files/1/finalize-external' && body.external_file_id === 'sealed') {
              finalized++;
              return {};
            }
            throw new Error('unexpected API call');
          },
        });
        const start = performance.now();
        let fdk;
        try {
          await uploadFile(
            file,
            null,
            ({ loaded }) => {
              progress = loaded;
            },
            undefined,
            'google_drive',
          );
          const ms = performance.now() - start;
          const { base64Key } = parseDriveFileSecret(await decryptName(record.encrypted_fdk, key));
          fdk = decodeDriveFileKey(base64Key);
          const sealed = await (await raw(target + '/sealed')).blob();
          const plain = await decryptFile(sealed, fdk, record.size_bytes);
          const digest = new Uint8Array(
            await globalThis.crypto.subtle.digest('SHA-256', await plain.arrayBuffer()),
          );
          return {
            finalized,
            progress,
            ms,
            hash: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join(''),
          };
        } catch (error) {
          return {
            finalized,
            progress,
            error: error.name,
            stage: record ? 'transfer' : 'preparation',
          };
        } finally {
          key.fill(0);
          fdk?.fill(0);
        }
      },
      { target, token },
    );
    await page.close();
    const { hash, ...metrics } = result;
    const { puts, probes, acks, overrides, redirects, total } = receiver;
    console.log(
      JSON.stringify({
        engine,
        version: browser.version(),
        mode,
        bytes,
        puts,
        probes,
        acks,
        overrides,
        redirects,
        ...metrics,
        verified: hash === expected,
      }),
    );
    assert.equal(redirects, 0);
    if (mode === 'redirect') {
      assert.equal(metrics.finalized, 0);
      assert.equal(metrics.stage, 'transfer');
    } else if (mode === 'legacy' && metrics.error) {
      assert.equal(metrics.stage, 'transfer');
      assert.ok(acks > 0);
    } else {
      assert.equal(metrics.finalized, 1);
      assert.equal(metrics.progress, total);
      assert.equal(hash, expected);
      assert.ok(acks > 0);
      if (mode !== 'legacy') assert.equal(overrides, acks);
      if (mode === 'partial') assert.equal(probes, 1);
    }
  }
} finally {
  await browser?.close();
  endpoint.close();
  await vite.close();
  await rm(directory, { recursive: true, force: true });
}
