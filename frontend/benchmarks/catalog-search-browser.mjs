// Measure a worker prototype against the ordered projection in the actual listing.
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
  const page = await browser.newPage();
  await page.route('**/search.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
  );
  await page.goto('http://127.0.0.1:' + vite.httpServer.address().port + '/search.html');
  const result = await page.evaluate(async () => {
    const { createDriveListing } =
      await import('/src/entities/drive-entry/model/catalog-listing.ts');
    const { normalizeSearchText } = await import('/src/shared/utils/search-text.ts');
    // Use the same reactive runtime as the app, regardless of Vite's dependency hash.
    const { ref, shallowRef, computed } = await import('/@id/vue');
    const total = 100000,
      size = 60;
    const entries = shallowRef([]);
    const searchQuery = ref('');
    const listing = createDriveListing({
      entries,
      searchQuery,
      childrenByParentId: computed(() => new Map([[null, entries.value]])),
      currentFolderId: ref(null),
      sortColumn: ref('name'),
      sortDirection: ref('asc'),
      foldersMode: ref('top'),
      viewMode: ref('drive'),
    });
    const start = performance.now();
    const worker = new globalThis.Worker('/benchmarks/catalog-search-index.worker.mjs', {
      type: 'module',
    });
    function send(payload) {
      return new Promise((resolve, reject) => {
        const begin = performance.now();
        const timeout = globalThis.setTimeout(() => reject(new Error('Search timed out')), 10000);
        worker.onerror = (event) => reject(new Error(event.message));
        worker.onmessage = ({ data }) => {
          globalThis.clearTimeout(timeout);
          resolve({ ...data, totalMs: performance.now() - begin, cloneMs });
        };
        worker.postMessage({ size, ...payload });
        const cloneMs = performance.now() - begin;
      });
    }
    const results = [];
    const ready = await send({ query: '', start: 0, reset: true });
    const startupMs = performance.now() - start;
    if (ready.matches) throw new Error('Index not empty');
    try {
      const catalog = new Map();
      for (const n of [total, 1, 501, 10000]) {
        const changed = [];
        const removed = n === total ? [] : [total - n];
        for (const id of removed) catalog.delete(id);
        for (let i = 1; i <= n; i++) {
          const name = (n === total ? 'Ação-' : 'Revisão-' + n + '-') + i + '.mp4';
          const entry = { id: i, kind: 'file', decryptedName: name, parentId: null };
          listing.rememberName(entry, { name, normalized: normalizeSearchText(name) });
          catalog.set(i, entry);
          changed.push({ id: i, name });
        }
        entries.value = [...catalog.values()];
        searchQuery.value = '';
        const main = performance.now();
        const ordered = listing.currentEntries.value;
        const mainSortMs = performance.now() - main;
        const update = await send({ start: 0, changed, removed, query: '' });
        function verify(response, reference, offset) {
          if (
            response.matches !== reference.length ||
            response.ids.length > size ||
            JSON.stringify(response.ids) !==
              JSON.stringify(reference.slice(offset, offset + size).map(({ id }) => id))
          )
            throw new Error('Worker window mismatch');
        }
        verify(update, ordered, 0);
        const samples = [];
        for (let i = 0; i < 24; i++) {
          const query = ['acao', '-10000.', '-', 'revisao'][i % 4];
          const offset = [0, 40000, 99960][i % 3];
          const begin = performance.now();
          searchQuery.value = query;
          const reference = listing.currentEntries.value;
          const mainMs = performance.now() - begin;
          const reply = await send({ query, start: offset });
          verify(reply, reference, offset);
          samples.push({ mainMs, workerMs: reply.totalMs });
        }
        function median(key) {
          return samples.map((row) => row[key]).sort((a, b) => a - b)[samples.length / 2];
        }
        results.push({
          updates: n,
          removed: removed.length,
          mainSortMs,
          workerMergeAndWindowMs: update.totalMs,
          mainCloneMs: update.cloneMs,
          firstMainMs: samples[0].mainMs,
          medianMainMs: median('mainMs'),
          medianWorkerMs: median('workerMs'),
          checks: samples.length + 1,
        });
      }
      const empty = await send({ query: '', start: 0, reset: true });
      if (empty.matches || empty.ids.length) throw new Error('Stale search after reset');
      return { total, size, startupMs, results };
    } finally {
      worker.terminate();
      listing.clearSearch();
    }
  });
  console.log(JSON.stringify(result));
} finally {
  await browser?.close();
  await vite.close();
}
