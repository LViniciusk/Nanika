import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

// Local synthetic wire transport to isolate parsing, IndexedDB and state publication.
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
    const { createDriveApi } = await import('/src/entities/drive-entry/api/drive-api.ts');
    const { readCatalog, saveCatalog } =
      await import('/src/entities/drive-entry/model/catalog-sync.ts');
    const files = Array.from({ length: 10000 }, (_, id) => ({
      id: id + 1,
      folder_id: null,
      encrypted_name: 'a'.repeat(120),
      encrypted_fdk: 'x'.repeat(110),
      size_bytes: 1000,
      external_storage_id: null,
      is_hidden: false,
      storage_provider: 'local',
    }));
    const owner = 'bench';
    const data = { owner, revision: 'sample', folders: [], files };
    let calls = 0,
      bytes = 0;
    const api = createDriveApi({
      apiClient: {
        get: async (path) => {
          const params = new URL(path, location.origin).searchParams;
          const start = Number(params.get('after_id'));
          const end = start + Number(params.get('file_limit'));
          const serialized = JSON.stringify(
            params.get('since') === data.revision
              ? {
                  revision: data.revision,
                  delta: true,
                  changed_folders: [],
                  changed_files: [],
                  folders: [],
                  files: [],
                  has_more: false,
                }
              : {
                  revision: data.revision,
                  folders: [],
                  files: files.slice(start, end),
                  has_more: end < files.length,
                },
          );
          calls++;
          bytes += serialized.length;
          return JSON.parse(serialized);
        },
      },
    });
    const fresh = () =>
      createDriveState({
        driveApi: api,
        vaultSession: { isUnlocked: { __v_isRef: true, value: false } },
        authSession: {
          onSessionInvalidated() {},
          getSessionIdentity: () => ({ userId: owner, jti: 'test' }),
        },
      });
    async function load(state) {
      calls = bytes = 0;
      const start = performance.now();
      await state.loadTree({ silent: true });
      if (state.error.value || state.entries.value.length !== files.length)
        throw Error('tree load failed');
      return { calls, bytes, ms: performance.now() - start };
    }
    const drive = fresh();
    const cold = await load(drive);
    const focus = await load(drive);
    const start = performance.now();
    await saveCatalog(data, () => true);
    const storeMs = performance.now() - start;
    const reload = await load(fresh());
    if ((await readCatalog('other')) !== null) throw Error('account isolation');
    await new Promise((resolve, reject) => {
      const open = indexedDB.open('nanika-drive-catalog');
      open.onerror = reject;
      open.onsuccess = () => {
        const tx = open.result.transaction('accounts', 'readwrite');
        tx.objectStore('accounts').put({ data: 'corrupt', hash: 'bad' }, owner);
        tx.oncomplete = () => {
          open.result.close();
          resolve();
        };
        tx.onabort = reject;
      };
    });
    const recovery = await load(fresh());
    return { cold, focus, storeMs, reload, recovery };
  });
  console.log(JSON.stringify(result));
  assert.deepEqual(
    [result.cold.calls, result.focus.calls, result.reload.calls, result.recovery.calls],
    [20, 1, 1, 20],
  );
} finally {
  await browser?.close();
  await vite.close();
}
