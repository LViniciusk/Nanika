import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

// Validate recovery after missing and corrupt IndexedDB metadata.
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
    const { storeCiphertext, readCiphertext } =
      await import('/src/entities/kasumi/model/cipher-cache.ts');
    const value = new Uint8Array([4, 7, 9]);
    await storeCiphertext('ok', value);
    const database = await new Promise((resolve, reject) => {
      const req = indexedDB.open('nanika-kasumi-playback');
      req.onsuccess = () => resolve(req.result);
      req.onerror = reject;
    });
    await new Promise((resolve, reject) => {
      const tx = database.transaction(['parts', 'metadata'], 'readwrite');
      tx.objectStore('parts').put(value, 'orphan');
      tx.objectStore('parts').put(value, 'corrupt');
      tx.objectStore('metadata').put({ key: 'corrupt', stored: Date.now(), bytes: -2 });
      tx.oncomplete = resolve;
      tx.onabort = reject;
    });
    if ((await readCiphertext('corrupt')) !== null) throw Error('bad cache hit');
    await storeCiphertext('fresh', value);
    const keys = await new Promise((resolve, reject) => {
      const req = database.transaction('parts').objectStore('parts').getAllKeys();
      req.onsuccess = () => resolve(req.result);
      req.onerror = reject;
    });
    database.close();
    return { keys, valid: Array.from(await readCiphertext('ok')) };
  });
  assert.deepEqual(result, { keys: ['fresh', 'ok'], valid: [4, 7, 9] });
  console.log('Ciphertext cache recovery passed');
} finally {
  await browser?.close();
  await vite.close();
}
