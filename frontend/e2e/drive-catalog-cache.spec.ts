import { expect, test, type Page } from '@playwright/test';

const modulePath = '/src/entities/drive-entry/model/catalog-sync.ts';
type CatalogModule = typeof import('../src/entities/drive-entry/model/catalog-sync');
type Catalog = import('../src/entities/drive-entry/model/catalog-sync').Catalog;

async function prepare(page: Page) {
  await page.route('**/catalog-lab', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Catalog</title>' }),
  );
  await page.goto('/catalog-lab');
}

test('10,000 folders persist only wire fields, update a single page and recover after corruption', async ({
  page,
}) => {
  await prepare(page);
  const result = await page.evaluate(async (url) => {
    const { readCatalog, saveCatalog, applyDelta } = (await import(url)) as CatalogModule;
    const owner = 'catalog-qa';
    const folders = Array.from({ length: 10000 }, (_, i) => ({
      id: i + 1,
      encrypted_name: 'cipher-' + i,
      parent_id: null,
      decryptedName: 'client-only',
      token: 'private-token',
    }));
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('nanika-drive-catalog', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('accounts');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const records = () =>
      new Promise<unknown[]>((resolve, reject) => {
        const q = db.transaction('accounts').objectStore('accounts').getAll();
        q.onsuccess = () => resolve(q.result);
        q.onerror = () => reject(q.error);
      });
    let written = 0;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (Array.isArray(key) && key[0] === 'pages') written++;
      return put.call(this, value, key);
    };
    const base = { owner, folders, files: [], revision: 'r1' };
    await saveCatalog(base, () => true);
    const initial = written;
    const loaded = (await readCatalog(owner))!;
    const leaked = /client-only|private-token/.test(JSON.stringify(await records()));
    const replacement = { ...folders[0]!, encrypted_name: 'changed' };
    const next = applyDelta(loaded, {
      revision: 'r2',
      files: [],
      folders: [replacement],
      has_more: false,
      delta: { files: [], folders: [1, 2] },
    });
    written = 0;
    await saveCatalog(next, () => true);
    const count = written;
    IDBObjectStore.prototype.put = put;
    const saved = await readCatalog(owner);
    const damage = async (remove: boolean) => {
      const tx = db.transaction('accounts', 'readwrite');
      const q = tx.objectStore('accounts').openCursor(IDBKeyRange.bound(['pages'], ['pages', []]));
      q.onsuccess = () => {
        const cursor = q.result!;
        if (remove) cursor.delete();
        else cursor.update({ ...cursor.value, data: 'broken' });
      };
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      return (await readCatalog(owner)) === null && (await records()).length === 0;
    };
    const missing = await damage(true);
    await saveCatalog({ ...base }, () => true);
    const corrupt = await damage(false);
    await saveCatalog({ ...base, scope: 0 }, () => true);
    const separate =
      (await readCatalog(owner)) === null &&
      (await readCatalog(owner, 0))?.folders.length === 10000 &&
      (await readCatalog('other', 0)) === null;
    db.close();
    return {
      initial,
      loaded: loaded.folders.length,
      count,
      leaked,
      total: saved?.folders.length,
      first: saved?.folders[0]?.encrypted_name,
      missing,
      corrupt,
      separate,
    };
  }, modulePath);
  expect(result).toEqual({
    initial: 20,
    loaded: 10000,
    count: 1,
    leaked: false,
    total: 9999,
    first: 'changed',
    missing: true,
    corrupt: true,
    separate: true,
  });
});

test('a stale tab and a cancelled writer cannot replace the last committed revision', async ({
  page,
  context,
}) => {
  const other = await context.newPage();
  await Promise.all([prepare(page), prepare(other)]);
  await page.evaluate(async (url) => {
    const { saveCatalog } = (await import(url)) as CatalogModule;
    await saveCatalog(
      {
        owner: 'multi',
        revision: 'first',
        files: [],
        folders: [{ id: 1, parent_id: null, encrypted_name: 'first' }],
      },
      () => true,
    );
  }, modulePath);
  for (const tab of [page, other])
    await tab.evaluate(async (url) => {
      const { readCatalog } = (await import(url)) as CatalogModule;
      (window as Window & { testCatalog?: Catalog | null }).testCatalog =
        await readCatalog('multi');
    }, modulePath);
  async function update(tab: Page, name: string, cancel = false) {
    return tab.evaluate(
      async ({ url, name, cancel }) => {
        const { saveCatalog, readCatalog, applyDelta } = (await import(url)) as CatalogModule;
        const base = (window as Window & { testCatalog?: Catalog }).testCatalog!;
        const next = applyDelta(base, {
          revision: name,
          has_more: false,
          files: [],
          folders: [{ ...base.folders[0]!, encrypted_name: name }],
          delta: { files: [], folders: [1] },
        });
        let checks = 0;
        await saveCatalog(next, () => !cancel || ++checks < 3);
        const disk = await readCatalog('multi');
        return [disk?.revision, disk?.folders[0]?.encrypted_name];
      },
      { url: modulePath, name, cancel },
    );
  }
  expect(await update(page, 'cancelled', true)).toEqual(['first', 'first']);
  expect(await update(other, 'new')).toEqual(['new', 'new']);
  expect(await update(page, 'stale')).toEqual(['new', 'new']);
});

test('a quota failure keeps the last good snapshot and leaves the client responsive', async ({
  page: current,
  playwright,
  browserName,
  baseURL,
}) => {
  // CDP is Chromium-only. Use a separate Firefox profile so the quota never
  // affects the other catalog or playback tests.
  const limited =
    browserName === 'firefox'
      ? await playwright.firefox.launch({
          firefoxUserPrefs: { 'dom.quotaManager.temporaryStorage.fixedLimit': 1024 },
        })
      : undefined;
  const page = limited ? await limited.newPage({ baseURL }) : current;
  const cdp = limited ? undefined : await page.context().newCDPSession(page);
  try {
    await prepare(page);
    const origin = new URL(page.url()).origin;
    await cdp?.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1024 * 1024 });
    if (limited)
      expect(await page.evaluate(async () => (await navigator.storage.estimate()).quota)).toBe(
        1024 * 1024,
      );
    await page.evaluate(async (url) => {
      const { saveCatalog } = (await import(url)) as CatalogModule;
      await saveCatalog(
        {
          owner: 'small',
          revision: 'initial',
          files: [],
          folders: [{ id: 1, parent_id: null, encrypted_name: 'original' }],
        },
        () => true,
      );
    }, modulePath);
    const saved = await page.evaluate(async (url) => {
      const { readCatalog, saveCatalog, applyDelta } = (await import(url)) as CatalogModule;
      const previous = (await readCatalog('small'))!;
      const folders = Array.from({ length: 20000 }, (_, i) => ({
        id: i + 1,
        parent_id: null,
        encrypted_name: Array.from({ length: 8 }, () => crypto.randomUUID()).join(''),
      }));
      const next = applyDelta(previous, {
        files: [],
        folders,
        has_more: false,
        revision: 'big',
        delta: { folders: folders.map((f) => f.id), files: [] },
      });
      const put = IDBObjectStore.prototype.put;
      let writes = 0;
      IDBObjectStore.prototype.put = function (value, key) {
        if (Array.isArray(key) && key[0] === 'pages') writes++;
        return put.call(this, value, key);
      };
      const estimate = navigator.storage.estimate;
      try {
        navigator.storage.estimate = async () => ({ quota: 1024 * 1024 });
        await saveCatalog(next, () => true);
        const preflight = writes;
        // Unavailable estimates must still exercise the actual browser limit.
        navigator.storage.estimate = async () => ({});
        await saveCatalog(next, () => true);
        const kept = await readCatalog('small');
        return { preflight, writes, revision: kept?.revision, folders: kept?.folders };
      } finally {
        navigator.storage.estimate = estimate;
        IDBObjectStore.prototype.put = put;
      }
    }, modulePath);
    expect(saved.preflight).toBe(0);
    expect(saved.writes).toBeGreaterThan(0);
    expect(saved.revision).toBe('initial');
    expect(saved.folders).toMatchObject([{ id: 1, encrypted_name: 'original' }]);
  } finally {
    await limited?.close();
    if (cdp) {
      await cdp.send('Storage.overrideQuotaForOrigin', { origin: new URL(page.url()).origin });
      await cdp.detach();
    }
  }
});

test('reopening a snapshot protects it from least-recently-used eviction', async ({ page }) => {
  await prepare(page);
  const result = await page.evaluate(async (url) => {
    const { saveCatalog, readCatalog } = (await import(url)) as CatalogModule;
    const write = (scope: number) =>
      saveCatalog(
        {
          owner: 'evict',
          scope,
          revision: 'r' + scope,
          files: [],
          folders: [{ id: scope, parent_id: null, encrypted_name: 'cipher' + scope }],
        },
        () => true,
      );
    for (let i = 1; i <= 24; i++) await write(i);
    await readCatalog('evict', 1);
    await write(25);
    return Promise.all(
      [1, 2, 3, 25].map(async (i) => (await readCatalog('evict', i))?.revision ?? null),
    );
  }, modulePath);
  expect(result).toEqual(['r1', null, 'r3', 'r25']);
});

test('a failed second delta page never reaches IndexedDB and retry starts from the last good revision', async ({
  page,
}) => {
  await prepare(page);
  const result = await page.evaluate(async (url) => {
    const { readCatalog, saveCatalog } = (await import(url)) as CatalogModule;
    const statePath = '/src/entities/drive-entry/model/drive-state.ts';
    const apiPath = '/src/entities/drive-entry/api/drive-api.ts';
    const { createDriveState } = (await import(
      statePath
    )) as typeof import('../src/entities/drive-entry/model/drive-state');
    const { createDriveApi } = (await import(
      apiPath
    )) as typeof import('../src/entities/drive-entry/api/drive-api');
    const owner = 'catalog-retry';
    const folder = (id: number) => ({ id, parent_id: null, encrypted_name: 'cipher' + id });
    await saveCatalog(
      { owner, folders: [folder(1), folder(600)], files: [], revision: 'start' },
      () => true,
    );
    const requests: string[] = [];
    const reads: string[] = [];
    let fail = true;
    const driveApi = createDriveApi({
      apiClient: {
        async get(path: string) {
          const params = new URL(path, location.origin).searchParams;
          requests.push(
            [params.get('since'), params.get('until'), params.get('after_change')].join('/'),
          );
          const ids = Array.from({ length: 500 }, (_, i) => i + 1);
          if (!params.has('after_change'))
            return {
              delta: true,
              revision: 'head',
              changed_files: [],
              changed_folders: ids,
              folders: ids.slice(1).map(folder),
              files: [],
              has_more: true,
              delta_cursor: '1.500',
            };
          reads.push((await readCatalog(owner))!.revision);
          if (fail) throw Error('connection interrupted');
          return {
            delta: true,
            revision: 'head',
            changed_files: [],
            changed_folders: [501],
            folders: [folder(501)],
            files: [],
            has_more: false,
          };
        },
      } as unknown as import('../src/entities/drive-entry/api/drive-api').DriveApiDependencies['apiClient'],
    });
    const drive = createDriveState({
      driveApi,
      authSession: {
        onSessionInvalidated() {
          return () => undefined;
        },
        getSessionIdentity: () => ({ userId: owner, jti: 'local' }),
      } as unknown as import('../src/entities/drive-entry/model/drive-state').DriveStateDependencies['authSession'],
    });
    await drive.loadTree();
    const error = drive.error.value;
    const afterFailure = (await readCatalog(owner))!.revision;
    fail = false;
    await drive.loadTree();
    let latest = await readCatalog(owner);
    const deadline = performance.now() + 3000;
    while (latest?.revision !== 'head' && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      latest = await readCatalog(owner);
    }
    return {
      requests,
      reads,
      error,
      afterFailure,
      revision: latest?.revision,
      count: latest?.folders.length,
      first: latest?.folders[0]?.id,
      last: latest?.folders.at(-1)?.id,
    };
  }, modulePath);
  expect(result).toEqual({
    requests: ['start//', 'start/head/1.500', 'start//', 'start/head/1.500'],
    reads: ['start', 'start'],
    error: 'connection interrupted',
    afterFailure: 'start',
    revision: 'head',
    count: 501,
    first: 600,
    last: 501,
  });
});
