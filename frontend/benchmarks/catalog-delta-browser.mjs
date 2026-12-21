import process from 'node:process';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';
const unlocked = process.argv.includes('--unlocked');
const batches = process.argv.includes('--batches');
const reference = process.argv.includes('--reference');
const vite = await createServer({
  server: { host: '127.0.0.1', port: 0, open: false },
  logLevel: 'error',
});
await vite.listen();
const browser = await chromium.launch();
try {
  for (const total of batches
    ? [100000]
    : unlocked
      ? [10000, 100000]
      : [10000, 25000, 25001, 100000]) {
    const page = await browser.newPage();
    await page.route('**/cost.html', (r) =>
      r.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
    );
    await page.goto('http://127.0.0.1:' + vite.httpServer.address().port + '/cost.html');
    console.log(
      JSON.stringify(
        await page.evaluate(
          async ({ total, unlocked, reference, batches }) => {
            const { createDriveState } =
              await import('/src/entities/drive-entry/model/drive-state.ts');
            const { createDriveApi } = await import('/src/entities/drive-entry/api/drive-api.ts');
            const { saveCatalog, readCatalog } =
              await import('/src/entities/drive-entry/model/catalog-sync.ts');
            const owner = 'bench' + total;
            const files = Array.from({ length: total }, (_, i) => ({
              id: i + 1,
              folder_id: null,
              encrypted_name: ('' + i).padEnd(120, 'a'),
              encrypted_fdk: 'x'.repeat(110),
              size_bytes: 1000,
              external_storage_id: null,
              is_hidden: false,
              storage_provider: 'local',
              updated_at: new Date(1700000000000 + i * 1000).toISOString(),
            }));
            const { encryptName, decryptName } =
              await import('/src/shared/crypto/kasumi-crypto.ts');
            const { MetadataPool } = await import('/src/shared/crypto/metadata-pool.ts');
            const key = crypto.getRandomValues(new Uint8Array(32));
            const pool = new MetadataPool();
            if (unlocked) {
              for (const file of files)
                file.encrypted_name = await encryptName('Ação-' + file.id + '.mp4', key);
            }
            let calls = 0,
              bytes = 0,
              rev = 1,
              changedCount = 1;
            const api = createDriveApi({
              apiClient: {
                get: async (path) => {
                  const p = new URL(path, location.origin).searchParams;
                  const end = Number(p.get('after_id')) + Number(p.get('file_limit'));
                  const changed = p.get('since') !== String(rev);
                  const offset = Number(p.get('after_change')?.split('.')[1] ?? 0);
                  const updates = changed
                    ? files.slice(offset, Math.min(offset + 500, changedCount))
                    : [];
                  const more = changed && offset + updates.length < changedCount;
                  if (
                    offset &&
                    (p.get('until') !== String(rev) || p.get('since') !== String(rev - 1))
                  )
                    throw Error('mismatched revision');
                  const serialized = JSON.stringify({
                    revision: String(rev),
                    folders: [],
                    ...(p.has('since')
                      ? {
                          delta: true,
                          changed_files: updates.map((file) => file.id),
                          changed_folders: [],
                          files: updates,
                          ...(more ? { delta_cursor: '0.' + updates.at(-1).id } : {}),
                          has_more: more,
                        }
                      : {
                          files: files.slice(Number(p.get('after_id')), end),
                          has_more: end < total,
                        }),
                  });
                  calls++;
                  bytes += serialized.length;
                  return JSON.parse(serialized);
                },
              },
            });
            const fresh = () =>
              createDriveState({
                driveApi: api,
                vaultSession: {
                  isUnlocked: { __v_isRef: true, value: unlocked },
                  decryptMetadataName: (name) => decryptName(name, key),
                  decryptMetadataBatch: (names) => pool.process(names, key),
                },
                authSession: {
                  onSessionInvalidated() {},
                  getSessionIdentity: () => ({ userId: owner, jti: 'test' }),
                },
              });
            const drive = fresh(),
              now = () => performance.now(),
              wait = (ms) => new Promise((r) => setTimeout(r, ms));
            async function load(state) {
              calls = bytes = 0;
              const last = state.entries.value.at(-1),
                start = now();
              await state.loadTree({ silent: true });
              const ms = now() - start;
              let frameMs;
              if (unlocked) {
                document.body.textContent = state.currentEntries.value
                  .slice(0, 60)
                  .map((e) => e.decryptedName)
                  .join(' ');
                await new Promise(requestAnimationFrame);
                frameMs = now() - start;
                if (state.entries.value.at(-1)?.decryptedName !== 'Ação-' + total + '.mp4')
                  throw Error('metadata mismatch');
              }
              if (last && !reference && last !== state.entries.value.at(-1))
                throw Error('discarded unchanged entry');
              if (
                state.error.value ||
                state.entries.value.length !== total ||
                state.entries.value[0].sizeBytes !== files[0].size_bytes
              )
                throw Error(state.error.value || 'bad state');
              return { ms, frameMs, calls, bytes, lastReused: last === state.entries.value.at(-1) };
            }
            const cold = await load(drive);
            await wait(400);
            const focus = await load(drive);
            if (batches) {
              const measurements = [];
              for (const count of [501, 10000]) {
                changedCount = count;
                rev++;
                for (let i = 0; i < count; i++) files[i] = { ...files[i], size_bytes: 1000 + rev };
                const previous = drive.entries.value;
                const measurement = await load(drive);
                if (measurement.calls !== Math.ceil(count / 500))
                  throw Error('unexpected number of requests');
                for (let i = 0; i < total; i++) {
                  const entry = drive.entries.value[i];
                  if (
                    entry.sizeBytes !== files[i].size_bytes ||
                    (entry === previous[i]) !== i >= count
                  )
                    throw Error('incorrect item ' + i);
                }
                measurements.push({ count, ...measurement });
                await wait(400);
              }
              const searches = [];
              if (unlocked) {
                for (const [term, expected] of [
                  ['Ação-', total],
                  ['Ação-' + total + '.mp4', 1],
                  ['.mp4', total],
                ]) {
                  const start = now(),
                    requests = calls;
                  drive.setSearchQuery(term);
                  const result = drive.currentEntries.value;
                  const elapsed = now() - start;
                  if (
                    result.length !== expected ||
                    calls !== requests ||
                    (expected === 1 && result[0].id !== total)
                  )
                    throw Error('invalid search');
                  searches.push({ matches: result.length, ms: elapsed });
                  await wait(150);
                }
              }
              pool.close();
              key.fill(0);
              return { total, cold, focus, measurements, searches };
            }
            const delta = [];
            for (let i = 0; i < (unlocked ? 20 : 5); i++) {
              rev++;
              files[0] = { ...files[0], size_bytes: 1000 + rev };
              delta.push(await load(drive));
              await wait(unlocked ? 150 : 350);
            }
            if (unlocked) {
              pool.close();
              key.fill(0);
              const frames = delta.map((d) => d.frameMs).sort((a, b) => a - b);
              return {
                total,
                unlocked,
                cold,
                focus,
                p95FrameMs: frames[Math.ceil(frames.length * 0.95) - 1],
                delta,
              };
            }
            const begin = now();
            await saveCatalog({ files, folders: [], revision: String(rev), owner }, () => true);
            const saveMs = now() - begin;
            const cached = (await readCatalog(owner))?.revision === String(rev);
            const reopen = await load(fresh());
            return { total, cold, focus, delta, saveMs, cached, reopen };
          },
          { total, unlocked, reference, batches },
        ),
      ),
    );
    await page.close();
  }
} finally {
  await browser.close();
  await vite.close();
}
