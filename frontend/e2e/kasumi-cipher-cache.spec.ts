import { expect, test } from '@playwright/test';

const path = '/src/entities/kasumi/model/cipher-cache.ts';
type Cache = typeof import('../src/entities/kasumi/model/cipher-cache');

test.beforeEach(async ({ page }) => {
  await page.route('**/cache-lab', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Cache</title>' }),
  );
  await page.goto('/cache-lab');
});

test('Kasumi cache enforces scope, cancellation, capacity, expiry and payload size', async ({
  page,
}) => {
  const result = await page.evaluate(async (url) => {
    const { cacheIdentity, readCiphertext, storeCiphertext } = (await import(url)) as Cache;
    const id = (i: number) => cacheIdentity(3, 'object-' + i);
    const key = id(0);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    await storeCiphertext(key, bytes);
    const mine = await readCiphertext(key);
    const other = await readCiphertext(cacheIdentity(4, 'object-0'));
    const stop = new AbortController();
    const cancelled = readCiphertext(key, stop.signal);
    stop.abort();
    const intact = await readCiphertext(key);
    const open = indexedDB.open('nanika-kasumi-playback');
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const writeMeta = (stored: number, size: number) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction('metadata', 'readwrite');
        tx.objectStore('metadata').put({ key, stored, bytes: size });
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    await writeMeta(Date.now() - 16 * 60_000, 4);
    const expired = await readCiphertext(key);
    await writeMeta(Date.now(), 3);
    const wrong = await readCiphertext(key);
    await storeCiphertext(key, null);
    const deleted = await readCiphertext(key);
    for (let n = 1; n <= 66; n++) await storeCiphertext(id(n), bytes);
    const counts = await Promise.all(
      ['metadata', 'parts'].map(
        (store) =>
          new Promise<number>((resolve, reject) => {
            const query = db.transaction(store).objectStore(store).count();
            query.onsuccess = () => resolve(query.result);
            query.onerror = () => reject(query.error);
          }),
      ),
    );
    db.close();
    return {
      mine: mine?.join(),
      intact: intact?.join(),
      cancelled: await cancelled,
      expired,
      wrong,
      deleted,
      other,
      counts,
    };
  }, path);
  expect(result).toEqual({
    mine: '1,2,3,4',
    intact: '1,2,3,4',
    cancelled: null,
    expired: null,
    wrong: null,
    deleted: null,
    other: null,
    counts: [64, 64],
  });
});

test('a blocked database open cannot leak a handle or delay playback after cancellation', async ({
  page,
}) => {
  const result = await page.evaluate(async (url) => {
    const { cacheIdentity, readCiphertext, storeCiphertext } = (await import(url)) as Cache;
    const key = cacheIdentity(1, 'one');
    const open = indexedDB.open('nanika-kasumi-playback', 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore('metadata', { keyPath: 'key' });
      open.result.createObjectStore('parts');
    };
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    // Only the fixture holds the old version. Firefox can omit the blocked
    // event when a second handle closes in response to versionchange.
    const upgrade = indexedDB.open('nanika-kasumi-playback', 2);
    await new Promise<void>((resolve, reject) => {
      db.onversionchange = () => resolve();
      upgrade.onerror = () => reject(upgrade.error);
    });
    const abort = new AbortController();
    const lookup = readCiphertext(key, abort.signal);
    abort.abort();
    const aborted = await lookup;
    const timedOut = await readCiphertext(key);
    db.close();
    const next = await new Promise<IDBDatabase>((resolve, reject) => {
      upgrade.onsuccess = () => resolve(upgrade.result);
      upgrade.onerror = () => reject(upgrade.error);
    });
    next.close();
    const unavailable = await readCiphertext(key);
    const removeDatabase = () =>
      new Promise<void>((resolve, reject) => {
        const remove = indexedDB.deleteDatabase('nanika-kasumi-playback');
        remove.onsuccess = () => resolve();
        remove.onerror = () => reject(remove.error);
      });
    await removeDatabase();
    await storeCiphertext(key, new Uint8Array([8]));
    const recovered = (await readCiphertext(key))?.[0];
    // Deleting again requires the cache's own handle to close on versionchange.
    await removeDatabase();
    return { aborted, timedOut, unavailable, recovered };
  }, path);
  expect(result).toEqual({ aborted: null, timedOut: null, unavailable: null, recovered: 8 });
});
