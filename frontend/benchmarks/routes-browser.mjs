// Run on a public production build. Every request stays inside this harness.
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { gzipSync } from 'node:zlib';
import { chromium } from '@playwright/test';

const dist = process.argv.slice(2).find((arg) => !arg.startsWith('--')) || 'dist';
const actions = process.argv.includes('--actions');
const requireLazy = process.argv.includes('--require-lazy');
const runs = Number(process.env.NANIKA_ROUTE_RUNS ?? '5');
const latency = Number(process.env.NANIKA_ROUTE_LATENCY_MS ?? '0');
const inputDelay = Number(process.env.NANIKA_ROUTE_INPUT_MS ?? '0');
if (!Number.isFinite(inputDelay) || inputDelay < 0) throw new Error('Invalid input delay');
if (!Number.isInteger(runs) || runs < 1 || !Number.isFinite(latency) || latency < 0) {
  throw new Error('Invalid benchmark options');
}

const origin = 'http://127.0.0.1';
const fixture = Buffer.alloc(32, 7).toString('base64url');
const phrase = 'synthetic benchmark phrase';
async function prepareFixtures() {
  const { createServer } = await import('vite');
  const vite = await createServer({ server: { middlewareMode: true }, logLevel: 'error' });
  try {
    const { deriveMasterKeyDirect } = await vite.ssrLoadModule('/src/shared/crypto/master-key.ts');
    const { encryptName, wrapVaultKey } = await vite.ssrLoadModule(
      '/src/shared/crypto/kasumi-crypto.ts',
    );
    const vaultKey = new Uint8Array(32).fill(7);
    const masterKey = await deriveMasterKeyDirect(phrase, 'qa@example.invalid');
    try {
      return {
        verification: await wrapVaultKey(vaultKey, masterKey),
        encrypted_name: await encryptName('exemplo.bin', vaultKey),
      };
    } finally {
      vaultKey.fill(0);
      masterKey.fill(0);
    }
  } finally {
    await vite.close();
  }
}
const sealed = actions ? await prepareFixtures() : null;
const profiles = [
  ['login', '/login', '.auth-title'],
  ['drive', '/drive/home', '.vault-home-page'],
  ['link', '/share/synthetic#' + fixture, '.shared-card input[type=password]'],
];
if (actions)
  profiles.push(['direct', '/share/synthetic#' + fixture, '.player-header-bar .file-title']);
const token = [
  'header',
  Buffer.from(
    JSON.stringify({
      user_id: '42',
      jti: 'synthetic',
      email: 'qa@example.invalid',
      is_vault_initialized: true,
      name: 'QA',
      picture: '',
    }),
  ).toString('base64url'),
  'signature',
].join('.');
function mock(path, profile, previous) {
  switch (path) {
    case '/api/config':
      return [
        200,
        { client_id: null, upload_origin: 'https://upload.invalid', pubshare_enabled: true },
      ];
    case '/api/auth/refresh':
      return profile === 'drive' ? [200, { token }] : [401, {}];
    case '/share/synthetic':
      if ((previous || profile === 'direct') && sealed)
        return [
          200,
          { encrypted_name: sealed.encrypted_name, size_bytes: 2048, storage_provider: 'local' },
        ];
      return [401, { code: 'SHARE_PASSWORD_REQUIRED' }];
    case '/tree':
      return [200, { files: [], folders: [], has_more: false }];
    case '/api/vault/verification':
      return [200, { vault_verification: sealed?.verification ?? 'synthetic' }];
    case '/users/me/trash-retention':
      return [200, { days: 30 }];
    case '/users/me/quota':
      return [200, { used_bytes: 0, max_bytes: 100000, gdrive_used_bytes: 0, gdrive_max_bytes: 0 }];
    case '/api/storage/targets':
      return [200, { targets: [] }];
    case '/api/storage/google/accounts':
      return [200, { accounts: [] }];
    case '/folders/pinned':
      return [200, { folders: [] }];
    case '/storage-moves/active':
      return [200, { moves: [] }];
    default:
      throw new Error('Unexpected fixture endpoint ' + path);
  }
}
const types = {
  js: 'text/javascript',
  css: 'text/css',
  html: 'text/html',
  woff2: 'font/woff2',
  ico: 'image/x-icon',
  png: 'image/png',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  wasm: 'application/wasm',
};
const assets = new Map();
async function asset(path) {
  if (!/^\/[a-zA-Z0-9_./-]+$/.test(path) || path.includes('..'))
    throw new Error('Invalid asset path');
  if (!assets.has(path)) {
    const body = await readFile(join(dist, path));
    assets.set(path, { body, gzip: gzipSync(body).length });
  }
  return assets.get(path);
}
const browser = await chromium.launch();
async function run([profile, url, ready]) {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const requests = [],
    api = {},
    errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', async (route) => {
    try {
      const request = route.request();
      const { origin: host, pathname } = new URL(request.url());
      if (host !== origin) throw new Error('Unexpected external request');
      if (latency) await new Promise((resolve) => setTimeout(resolve, latency));
      if (pathname.startsWith('/backend/')) {
        const path = pathname.slice('/backend'.length);
        const [status, json] = mock(path, profile, api[path]);
        api[path] = 1 + (api[path] || 0);
        return await route.fulfill({ status, json });
      }
      const path = request.isNavigationRequest() ? '/index.html' : pathname;
      const { body, gzip } = await asset(path);
      const type = path.split('.').pop();
      if (!types[type]) throw new Error('Unknown type ' + type);
      requests.push({ asset: path.split('/').pop(), type, bytes: body.length, gzip });
      await route.fulfill({ body, contentType: types[type] });
    } catch (error) {
      errors.push(error.message);
      await route.abort();
    }
  });
  try {
    await page.goto(origin + url);
    const readyMs = await page.evaluate(async (selector) => {
      const start = performance.now();
      while (!document.querySelector(selector)?.getClientRects().length) {
        if (performance.now() - start > 5000) throw new Error('Route timeout');
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      return performance.now();
    }, ready);
    await page.waitForLoadState('networkidle');
    if (errors.length) throw new Error(errors.join(', '));
    const js = requests.filter((r) => r.type === 'js');
    if (requireLazy && profile !== 'direct' && js.some((r) => r.asset.startsWith('vendor-crypto')))
      throw new Error('Crypto fetched before authorization');
    const counts = { ...api };
    const waterfall = await page.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .filter((r) => new URL(r.name).pathname.endsWith('.js'))
        .map((r) => [
          new URL(r.name).pathname.split('/').pop(),
          Math.round(r.startTime),
          Math.round(r.responseEnd),
        ]),
    );
    const initialAssets = requests.length;
    let actionMs, actionGzip;
    if (actions && profile !== 'login' && profile !== 'direct') {
      const drive = profile === 'drive';
      if (drive) await page.locator('[aria-label="Desbloquear"]').click({ timeout: 5000 });
      await page.locator(drive ? '#phrase' : ready).fill(phrase, { timeout: 5000 });
      if (inputDelay) await page.waitForTimeout(inputDelay);
      const target = drive ? '[aria-label="Trancar Drive"]' : '.player-header-bar .file-title';
      actionMs = await page.evaluate(
        async ({ submit, target }) => {
          const start = performance.now();
          document.querySelector(submit).click();
          while (!document.querySelector(target)?.getClientRects().length) {
            if (performance.now() - start > 6000) throw new Error('Could not unlock fixture');
            await new Promise((resolve) => requestAnimationFrame(resolve));
          }
          return performance.now() - start;
        },
        { submit: drive ? '.unlock-btn' : '.shared-card button[type=submit]', target },
      );
      if (!drive && (await page.locator(target).textContent()).trim() !== 'exemplo.bin')
        throw new Error('Failed to open encrypted metadata');
      await page.waitForLoadState('networkidle');
      if (errors.length) throw new Error(errors.join(', '));
      actionGzip = requests
        .filter((r) => r.type === 'js' && !js.includes(r))
        .reduce((n, r) => n + r.gzip, 0);
    }
    const uniqueJS = new Map(requests.filter((r) => r.type === 'js').map((r) => [r.asset, r.gzip]));
    const vendors = [...uniqueJS.keys()].filter((asset) => asset.startsWith('vendor-crypto'));
    if (requireLazy && actions && profile !== 'login' && vendors.length !== 1)
      throw new Error('Expected one shared crypto asset after unlock');
    return {
      profile,
      uniqueJsGzipThroughAction: [...uniqueJS.values()].reduce((sum, bytes) => sum + bytes, 0),
      actionMs,
      actionGzip,
      readyMs,
      api: counts,
      assets: initialAssets,
      scripts: js.length,
      jsBytes: js.reduce((n, r) => n + r.bytes, 0),
      jsGzip: js.reduce((n, r) => n + r.gzip, 0),
      crypto: js.filter((r) => r.asset.startsWith('vendor-crypto')).length,
      waterfall,
    };
  } catch (error) {
    throw new Error(profile + ' ' + [error.message, ...errors].join(', '));
  } finally {
    await page.close();
  }
}
try {
  for (const profile of profiles) {
    await run(profile);
    const rows = [];
    for (let i = 0; i < runs; ++i) rows.push(await run(profile));
    rows.sort((a, b) => a.readyMs - b.readyMs);
    const median = rows[Math.floor(rows.length / 2)];
    for (const row of rows) {
      if (
        row.jsBytes !== median.jsBytes ||
        row.scripts !== median.scripts ||
        JSON.stringify(Object.entries(row.api).sort()) !==
          JSON.stringify(Object.entries(median.api).sort())
      )
        throw new Error('Non-deterministic request counts in ' + profile[0]);
    }
    console.log(
      JSON.stringify({
        ...median,
        actionMs: rows.map((row) => row.actionMs).sort((a, b) => a - b)[
          Math.floor(rows.length / 2)
        ],
        runs,
        latency,
        inputDelay,
        p95Ms: rows[Math.ceil(rows.length * 0.95) - 1].readyMs,
      }),
    );
  }
} finally {
  await browser.close();
}
