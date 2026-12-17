import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

// Compare the same encrypted catalog with and without worker dispatch.
const vite = await createServer({
  server: { host: '127.0.0.1', port: 0, open: false },
  logLevel: 'error',
});
let browser;
try {
  await vite.listen();
  browser = await chromium.launch();
  const page = await browser.newPage();
  await page.route('**/catalog-smoke.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
  );
  await page.goto('http://127.0.0.1:' + vite.httpServer.address().port + '/catalog-smoke.html');
  const result = await page.evaluate(async () => {
    const { createDriveState } = await import('/src/entities/drive-entry/model/drive-state.ts');
    const { MetadataPool } = await import('/src/shared/crypto/metadata-pool.ts');
    const { encryptName, decryptName } = await import('/src/shared/crypto/kasumi-crypto.ts');
    const key = crypto.getRandomValues(new Uint8Array(32));
    const files = [];
    for (let id = 1; id <= 10000; id++)
      files.push({
        id,
        encrypted_name: await encryptName('Ação-' + id + '.mp4', key),
        folder_id: null,
        size_bytes: 2,
        encrypted_fdk: 'test',
        storage_provider: 'local',
        is_hidden: false,
        external_storage_id: null,
      });
    const pool = new MetadataPool();
    async function run(enabled) {
      let workerNames = 0,
        scalarNames = 0;
      const drive = createDriveState({
        driveApi: {
          fetchTree: async ({ afterId, fileLimit }) => ({
            folders: [],
            files: files.slice(afterId, afterId + fileLimit),
            has_more: afterId + fileLimit < files.length,
          }),
        },
        vaultSession: {
          isUnlocked: { __v_isRef: true, value: true },
          decryptMetadataName: async (ciphertext) => {
            scalarNames++;
            return decryptName(ciphertext, key);
          },
          ...(enabled
            ? {
                decryptMetadataBatch: async (names) => {
                  const result = await pool.process(names, key);
                  if (result) workerNames += result.length;
                  return result;
                },
              }
            : {}),
        },
        authSession: {
          onSessionInvalidated() {},
          getSessionIdentity: () => ({ userId: 'bench', jti: 'test' }),
        },
      });
      let last = performance.now(),
        maxDelay = 0;
      const tick = () => {
        const now = performance.now();
        maxDelay = Math.max(maxDelay, now - last);
        last = now;
      };
      const timer = setInterval(tick, 5);
      const start = performance.now();
      await drive.loadTree();
      tick();
      const loadMs = performance.now() - start;
      clearInterval(timer);
      if (
        drive.error.value ||
        drive.entries.value.some((item) => item.decryptedName !== 'Ação-' + item.id + '.mp4')
      )
        throw Error('incorrect metadata');
      const begin = performance.now();
      drive.setSearchQuery('acao-10000');
      const results = drive.currentEntries.value.length;
      const searchMs = performance.now() - begin;
      const index = performance.now();
      await drive.assertNameAvailable('free', null);
      let conflict = false;
      try {
        await drive.assertNameAvailable('AÇÃO-1.mp4', null);
      } catch {
        conflict = true;
      }
      return {
        loadMs,
        maxTickGapMs: maxDelay,
        searchMs,
        indexMs: performance.now() - index,
        results,
        conflict,
        workerNames,
        scalarNames,
      };
    }
    try {
      const baseline = await run(false);
      const cold = await run(true);
      pool.close();
      pool.warmUp();
      // Simulate 150 ms of overlapping key derivation and verification.
      await new Promise((resolve) => setTimeout(resolve, 150));
      return {
        baseline,
        cold,
        preloaded: await run(true),
        warm: await run(true),
        control: await run(false),
      };
    } finally {
      pool.close();
      key.fill(0);
    }
  });
  console.log(JSON.stringify(result));
  for (const run of Object.values(result)) {
    assert.equal(run.results, 1);
    assert.equal(run.conflict, true);
  }
  assert.equal(result.preloaded.workerNames, 10000);
  assert.equal(result.warm.workerNames, 10000);
} finally {
  await browser?.close();
  await vite.close();
}
