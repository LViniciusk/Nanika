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
        tx.objectStore('accounts').put({ data: 'corrupt', hash: 'bad' }, ['manifest', owner, -1]);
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
  const scoped = await page.evaluate(async () => {
    const { createDriveState } = await import('/src/entities/drive-entry/model/drive-state.ts');
    const { createDriveApi } = await import('/src/entities/drive-entry/api/drive-api.ts');
    const folders = Array.from({ length: 10000 }, (_, i) => ({
      id: i + 1,
      encrypted_name: String(i + 1).padEnd(120, 'a'),
      parent_id: null,
    }));
    const files = Array.from({ length: 100000 }, (_, i) => ({
      id: i + 1,
      folder_id: 1 + Math.floor(i / 10),
      size_bytes: 1000,
      storage_provider: 'local',
      is_hidden: false,
      external_storage_id: null,
      encrypted_name: String(i + 1).padEnd(120, 'x'),
      encrypted_fdk: 'm'.repeat(110),
    }));
    let calls = 0,
      bytes = 0;
    const driveApi = createDriveApi({
      apiClient: {
        get: async (url) => {
          const p = new URL(url, location.origin).searchParams;
          const end = Number(p.get('after_id')) + Number(p.get('file_limit'));
          const wire = p.has('folder_scope')
            ? {
                folder_scope: 10000,
                revision: 'scope',
                files: files.slice(-10),
                folders: folders.slice(-1),
                has_more: false,
              }
            : {
                revision: 'all',
                files: files.slice(+p.get('after_id'), end),
                folders: p.get('include_folders') === 'false' ? [] : folders,
                has_more: end < files.length,
              };
          const data = JSON.stringify(wire);
          calls++;
          bytes += new TextEncoder().encode(data).byteLength;
          return JSON.parse(data);
        },
      },
    });
    const drive = createDriveState({
      driveApi,
      vaultSession: { isUnlocked: { __v_isRef: true, value: false } },
      authSession: {
        onSessionInvalidated() {},
        getSessionIdentity: () => ({ userId: 'scope-bench', jti: 'fixture' }),
      },
    });
    const start = performance.now();
    await drive.loadTree({ folderId: 10000, ready: async () => {} });
    await drive.navigateTo(10000);
    const open = { ms: performance.now() - start, calls, bytes, rows: drive.entries.value.length };
    if (
      drive.error.value ||
      drive.currentEntries.value.filter((e) => e.kind === 'file').length !== 10 ||
      drive.catalogComplete.value
    )
      throw Error('Incorrect scoped projection');
    calls = bytes = 0;
    const complete = performance.now();
    if (!(await drive.ensureFullCatalog()) || drive.error.value)
      throw Error('Could not complete catalog');
    return {
      open,
      full: { ms: performance.now() - complete, calls, bytes, rows: drive.entries.value.length },
    };
  });
  assert.equal(scoped.open.calls, 1);
  assert.equal(scoped.open.rows, 11);
  assert.equal(scoped.full.rows, 110000);
  assert.equal(scoped.full.calls, 200);
  console.log(JSON.stringify(scoped));
} finally {
  await browser?.close();
  await vite.close();
}
