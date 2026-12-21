import { chromium } from '@playwright/test';
import { createServer } from 'vite';
const vite = await createServer({
  server: { host: '127.0.0.1', port: 0, open: false },
  logLevel: 'error',
});
await vite.listen();
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.route('**/cost.html', (r) =>
    r.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
  );
  await page.goto('http://127.0.0.1:' + vite.httpServer.address().port + '/cost.html');
  console.log(
    JSON.stringify(
      await page.evaluate(async () => {
        const { createPubshareState } =
          await import('/src/entities/pubshare/model/pubshare-state.ts');
        const { authSession } = await import('/src/entities/session/api/auth-session.ts');
        const { sortEntries, fileType, fileTypeLabel } =
          await import('/src/entities/drive-entry/lib/file-list-sort.ts');
        const total = 10000,
          wait = (ms) => new Promise((r) => setTimeout(r, ms)),
          now = () => performance.now();
        const names = ['mp4', 'mp3', 'jpg', 'json', 'pdf', 'txt', 'xlsx', 'zip', 'gz', 'log'];
        const files = Array.from({ length: total }, (_, i) => ({
          id: i + 1,
          name: 'Ação-' + ((i * 337) % 10000) + '.' + names[(i * 37) % 10],
          public_id: 'ID' + i,
          parent_id: null,
          is_folder: false,
          mime_type: 'application/octet-stream',
          updated_at: '2026-12-20T01:00:00Z',
          size_bytes: 1024,
          has_thumbnail: false,
        }));
        const folder = {
          ...files[0],
          id: total + 1,
          is_folder: true,
          public_id: 'target',
          name: 'Deep',
        };
        const ordered = [...files].sort((a, b) => a.name.localeCompare(b.name));
        const offsets = new Map(ordered.map((entry, index) => [entry.name, index + 1]));
        const outside = [...files.slice(0, -1), folder];
        async function measure(deep) {
          const state = createPubshareState();
          let calls = 0,
            firstUsefulMs = 0,
            rowsBeforeLast = 0;
          const start = now();
          authSession.getApiClient = () => ({
            get: async (path) => {
              const url = new URL(path, location.origin);
              const q = url.searchParams;
              if (
                calls &&
                !firstUsefulMs &&
                state.currentEntries.value.some((e) => e.kind === 'file')
              ) {
                firstUsefulMs = now() - start;
                if (deep && state.currentPath.value.at(-1).name !== folder.name)
                  throw Error('path');
              }
              calls++;
              await wait(50);
              rowsBeforeLast = state.entries.value.length;
              if (url.pathname === '/pubshare/public/target') return folder;
              if (url.pathname === '/pubshare/items') {
                if (Number(q.get('parent_id')) !== (deep ? folder.id : 0))
                  throw Error('folder priority');
                if (deep)
                  return {
                    breadcrumbs: [folder],
                    items: [{ ...files.at(-1), parent_id: folder.id }],
                    has_more: false,
                    has_other_folders: true,
                  };
                const begin = offsets.get(q.get('after_name')) ?? 0;
                return {
                  breadcrumbs: [],
                  items: ordered.slice(begin, begin + 500),
                  has_more: begin + 500 < total,
                  has_other_folders: false,
                };
              }
              if (
                url.pathname !== '/pubshare/tree' ||
                Number(q.get('exclude_parent_id')) !== folder.id
              )
                throw Error(path);
              const begin = Number(q.get('after_id'));
              return { items: outside.slice(begin, begin + 500), has_more: begin + 500 < total };
            },
          });
          if (deep) state.applyExternalFolder((await state.getEntryByPublicId('target')).id);
          if (!(await state.reload({ enabled: true }))) throw Error(state.error.value);
          if (!firstUsefulMs || state.entries.value.length !== total + Number(deep))
            throw Error('incomplete catalog');
          return {
            calls,
            firstUsefulMs,
            rowsBeforeLast,
            totalMs: now() - start,
            rows: state.entries.value.length,
            entries: state.entries.value,
          };
        }
        const { entries, ...root } = await measure(false);
        const deep = await measure(true);
        delete deep.entries;
        entries.sort((a, b) => a.id - b.id);
        const times = [];
        const collator = new Intl.Collator();
        for (let i = 0; i < 6; i++) {
          const t0 = now(),
            a = sortEntries(entries, 'type', 'asc', 'mixed'),
            t1 = now();
          const b = entries
            .map((e) => ({ e, key: fileTypeLabel(fileType(e)) }))
            .sort((a, b) => collator.compare(a.key, b.key) || a.e.id - b.e.id)
            .map((v) => v.e);
          const t2 = now();
          if (!a.every((e, i) => e === b[i])) throw Error('order mismatch');
          times.push([t1 - t0, t2 - t1]);
        }
        return { root, deep, times };
      }),
    ),
  );
} finally {
  await browser.close();
  await vite.close();
}
