import assert from 'node:assert/strict';
import process from 'node:process';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const sizes = process.argv.slice(2).map(Number);
const vite = await createServer({
  server: { host: '127.0.0.1', port: 0, open: false },
  logLevel: 'error',
  plugins: [
    {
      name: 'explorer-bench',
      configureServer(server) {
        server.middlewares.use('/explorer.html', (_req, res) => {
          res.setHeader('Content-Type', 'text/html');
          res.end(
            '<!doctype html><style>html,body,#root{height:100%;margin:0}</style><div id="root"></div><script type="module" src="/benchmarks/explorer-fixture.js"></script>',
          );
        });
      },
    },
  ],
});
let browser;
try {
  await vite.listen();
  browser = await chromium.launch({ args: ['--enable-precise-memory-info'] });
  for (const size of sizes.length ? sizes : [1000, 10000, 50000]) {
    assert.ok(Number.isInteger(size) && size >= 200 && size <= 50000);
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    page.on('pageerror', (error) => console.error(error.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error(msg.text().slice(0, 200));
    });
    const cdp = await page.context().newCDPSession(page);
    await page.goto('http://127.0.0.1:' + vite.httpServer.address().port + '/explorer.html');
    await page.waitForFunction(() => window.explorer);
    const results = await page.evaluate(async (size) => {
      const { fill, tick } = window.explorer;
      const start = performance.now();
      fill(size);
      await tick();
      const initialMs = performance.now() - start;
      const grid = document.querySelector('.grid-layout');
      const initialCards = grid.querySelectorAll('.grid-card').length;
      const first = grid.querySelector('.grid-card');
      const dimensions = [
        first.offsetWidth,
        first.offsetHeight,
        grid.clientWidth,
        grid.clientHeight,
      ];
      const last = 'file-' + size;
      const started = performance.now();
      let steps = 0;
      do {
        grid.scrollTop = grid.scrollHeight;
        await tick();
        steps++;
        if (performance.now() - started > 120000) throw new Error('End not reached');
      } while (
        grid.scrollTop + grid.clientHeight + 1 < grid.scrollHeight ||
        !grid.querySelector('[data-item-key="' + last + '"]')
      );
      const jumpMs = performance.now() - started;
      const cards = grid.querySelectorAll('.grid-card').length;
      const end = grid.querySelector('[data-item-key="' + last + '"]').getBoundingClientRect();
      const box = grid.getBoundingClientRect();
      return {
        size,
        initialMs: Math.round(initialMs),
        initialCards,
        dimensions,
        steps,
        jumpMs: Math.round(jumpMs),
        cards,
        dom: document.querySelectorAll('*').length,
        endVisible: end.top >= box.top && end.bottom <= box.bottom + 1,
      };
    }, size);
    await cdp.send('HeapProfiler.collectGarbage');
    const heapMiB =
      Math.round(((await cdp.send('Runtime.getHeapUsage')).usedSize / 1048576) * 10) / 10;
    console.log(JSON.stringify({ ...results, heapMiB }));
    assert.ok(results.endVisible);
    assert.ok(
      results.cards < 128 && results.initialCards < 128,
      'Mounted cards exceeded the viewport budget',
    );
    if (size === 10000) {
      for (const width of [1280, 768, 390, 320]) {
        await page.setViewportSize({ width, height: 720 });
        const measured = await page.evaluate(async () => {
          const { state, tick } = window.explorer;
          const rows = [];
          for (const mode of ['list', 'grid']) {
            state.displayMode.value = mode;
            await tick();
            const el = document.querySelector(mode === 'grid' ? '.grid-layout' : '.file-list-body');
            for (const fraction of [0, 0.5, 1, 0]) {
              el.scrollTop = (el.scrollHeight - el.clientHeight) * fraction;
              await tick();
              const box = el.getBoundingClientRect();
              const items = [...el.querySelectorAll('.selectable-item')];
              const first = items[0]?.getBoundingClientRect();
              const last = items.at(-1)?.getBoundingClientRect();
              const id = fraction === 1 ? 'file-10000' : 'file-1';
              if (
                !first ||
                !last ||
                first.top > box.top + 60 ||
                last.bottom < box.bottom - 20 ||
                items.length > 128 ||
                (fraction !== 0.5 && !el.querySelector('[data-item-key="' + id + '"]'))
              ) {
                throw Error(
                  JSON.stringify({
                    mode,
                    fraction,
                    first,
                    last,
                    count: items.length,
                    box,
                    scroll: el.scrollTop,
                    lastId: items.at(-1)?.dataset.itemKey,
                  }),
                );
              }
              rows.push(items.length);
            }
          }
          return Math.max(...rows);
        });
        console.log(JSON.stringify({ width, peakMounted: measured }));
      }
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.evaluate(async () => {
        const { state, tick } = window.explorer;
        state.foldersMode.value = 'top';
        const folders = Array.from({ length: 153 }, (_, i) => ({
          kind: 'folder',
          id: i + 1,
          encryptedName: 'folder-' + i,
          decryptedName: 'folder-' + i,
          parentId: null,
          sizeBytes: 0,
        }));
        state.entries.value = [...folders, ...state.entries.value];
        await tick();
        const el = document.querySelector('.grid-layout');
        const folder = el.querySelector('.folder-card');
        folder.click();
        el.scrollTop = el.scrollHeight;
        await tick();
        const last = el.querySelector('[data-item-key="file-10000"]');
        last.dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true }));
        if (state.selectedKeys.value.size !== 10153) throw Error('Range selection lost items');
        state.clearSelection();
        state.searchQuery.value = 'file-000012';
        await tick();
        if (
          el.scrollTop !== 0 ||
          el.querySelectorAll('.grid-card').length !== 1 ||
          !el.querySelector('[data-item-key="file-12"]')
        )
          throw Error('Search result unavailable');
        state.searchQuery.value = '';
        await tick();
        state.setSort('name', 'desc');
        await tick();
        el.scrollTop = el.scrollHeight;
        await tick();
        if (!el.querySelector('[data-item-key="file-1"]')) throw Error('Sort failed');
      });
    }
    await page.close();
  }
} finally {
  await browser?.close();
  await vite.close();
}
