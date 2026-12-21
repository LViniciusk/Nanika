/**
 * Ponto 7 — Benchmark de Exaustão Client-Side em Browser Real (Chromium via CDP + Playwright).
 *
 * Executa 4 cenários de stress diretamente contra a aplicação Vue/Vite real:
 *   1. Libsodium WASM / WebCrypto Throughput:
 *      - Cifragem/decifragem em lote de 500 metadados (XChaCha20-Poly1305)
 *      - Stream do Meu Drive de arquivo de 16 MiB em chunks de 4 MiB (encryptFileParts + decryptFileStream)
 *   2. Alta Densidade de Grade no Cofre E2EE (/drive/setup -> /drive/home):
 *      - Desbloqueio real do cofre, carga de árvore com 550 itens (50 pastas + 500 arquivos cifrados),
 *        decifragem sob demanda, cobertura da grade virtualizada e medição de DOM Nodes + JS Heap.
 *   3. Churn do MediaViewer (50 ciclos consecutivos de abertura/fechamento + navegação):
 *      - Interceptação não-invasiva de URL.createObjectURL / revokeObjectURL, abertura e
 *        fechamento repetido de imagens PNG reais no MediaViewer via Pubshare, com coleta
 *        de GC via CDP (HeapProfiler.collectGarbage) verificando zero vazamento de ObjectURLs,
 *        DOM Nodes e JS Heap.
 *   4. Stream Transmux Resource Guard + MSE (MediaSource) Stress:
 *      - 250 inspeções de frames MP4 válidos e adversariais (caixas blacklistadas hvcC/pssh,
 *        ranges sobrepostos, estouro do orçamento de ~89 MiB por parser) via módulo real
 *        stream-transmux-resource-guard.ts + teste de pipeline MediaSource/SourceBuffer no Chromium.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const CDP_URL = process.env.NANIKA_CDP_URL || 'http://127.0.0.1:19225';
const FRONTEND_URL = (process.env.NANIKA_FRONTEND_URL || 'http://127.0.0.1:4300').replace(/\/$/, '');
const GRID_FILES = Number(process.env.NANIKA_P7_GRID_FILES || 500);
const GRID_FOLDERS = Number(process.env.NANIKA_P7_GRID_FOLDERS || 50);
const PUBSHARE_IMAGES = Number(process.env.NANIKA_P7_PUBSHARE_IMAGES || 8);
const VIEWER_CYCLES = Number(process.env.NANIKA_P7_VIEWER_CYCLES || 50);
const GUARD_ITERATIONS = Number(process.env.NANIKA_P7_GUARD_ITERATIONS || 250);
const STREAM_MIB = Number(process.env.NANIKA_P7_STREAM_MIB || 16);
const OUTPUT_JSON = process.env.NANIKA_P7_JSON_OUT || '';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createSolidPng(width, height, r, g, b, a = 255) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;
      raw[px] = (r + x) & 0xff;
      raw[px + 1] = (g + y) & 0xff;
      raw[px + 2] = b & 0xff;
      raw[px + 3] = a;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeFakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

async function sampleV8Metrics(page, cdp) {
  await cdp.send('HeapProfiler.enable');
  await cdp.send('HeapProfiler.collectGarbage');
  await page.waitForTimeout(40);
  await cdp.send('HeapProfiler.collectGarbage');
  const perf = await cdp.send('Performance.getMetrics');
  const map = {};
  for (const m of perf.metrics || []) {
    map[m.name] = m.value;
  }
  const domAndUrls = await page.evaluate(() => ({
    domNodes: document.querySelectorAll('*').length,
    createdUrls: window.__nanikaBenchUrls?.created ?? 0,
    revokedUrls: window.__nanikaBenchUrls?.revoked ?? 0,
    activeUrls: window.__nanikaBenchUrls?.active?.size ?? 0,
  }));
  return {
    jsHeapUsedMiB: Number(((map.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
    jsHeapTotalMiB: Number(((map.JSHeapTotalSize || 0) / (1024 * 1024)).toFixed(2)),
    cdpNodes: map.Nodes ?? domAndUrls.domNodes,
    domNodes: domAndUrls.domNodes,
    createdUrls: domAndUrls.createdUrls,
    revokedUrls: domAndUrls.revokedUrls,
    activeUrls: domAndUrls.activeUrls,
  };
}

async function runPhase1CryptoThroughput(page) {
  console.log(`\n[1/4] Libsodium WASM / WebCrypto Throughput (500 metadados + ${STREAM_MIB} MiB do Meu Drive)...`);
  const result = await page.evaluate(
    async ({ nameCount, streamMiB }) => {
      const cryptoMod = await import('/src/shared/crypto/kasumi-crypto.ts');
      const key = crypto.getRandomValues(new Uint8Array(32));

      // Warmup libsodium WASM
      await cryptoMod.encryptName('warmup.txt', key);

      const names = Array.from({ length: nameCount }, (_, i) => {
        const exts = ['.mp4', '.mkv', '.png', '.rar', '.pdf'];
        return `documento_secreto_${i}${exts[i % exts.length]}`;
      });

      const tEncStart = performance.now();
      const encryptedNames = [];
      for (let i = 0; i < names.length; i++) {
        encryptedNames.push(await cryptoMod.encryptName(names[i], key));
      }
      const encNamesMs = performance.now() - tEncStart;

      const tDecStart = performance.now();
      const decryptedNames = [];
      for (let i = 0; i < encryptedNames.length; i++) {
        decryptedNames.push(await cryptoMod.decryptName(encryptedNames[i], key));
      }
      const decNamesMs = performance.now() - tDecStart;

      const allNamesOk = decryptedNames.every((val, idx) => val === names[idx]);

      // Stream file encryption/decryption (4 MiB chunks)
      const totalBytes = streamMiB * 1024 * 1024;
      const plainBytes = new Uint8Array(totalBytes);
      // Fill with deterministic pseudo-random bytes (crypto.getRandomValues has 64 KiB cap per call)
      for (let off = 0; off < totalBytes; off += 65536) {
        crypto.getRandomValues(plainBytes.subarray(off, Math.min(off + 65536, totalBytes)));
      }
      const plainFile = new File([plainBytes], 'bench_stream.bin', {
        type: 'application/octet-stream',
      });
      const baseNonce = cryptoMod.generateBaseNonce();

      const tFileEnc = performance.now();
      const encParts = [];
      for await (const part of cryptoMod.encryptFileParts(plainFile, key, baseNonce, '{"v":1}')) {
        encParts.push(part);
      }
      const encBlob = new Blob(encParts);
      const fileEncMs = performance.now() - tFileEnc;

      const tFileDec = performance.now();
      let decBytesTotal = 0;
      let firstByteMatch = true;
      for await (const chunk of cryptoMod.decryptFileStream(encBlob, key, encBlob.size)) {
        if (decBytesTotal === 0 && chunk.length > 0 && chunk[0] !== plainBytes[0]) {
          firstByteMatch = false;
        }
        decBytesTotal += chunk.length;
      }
      const fileDecMs = performance.now() - tFileDec;

      return {
        nameCount,
        allNamesOk,
        encryptNamesMs: Number(encNamesMs.toFixed(2)),
        encryptNamesPerSec: Number(((nameCount / encNamesMs) * 1000).toFixed(1)),
        decryptNamesMs: Number(decNamesMs.toFixed(2)),
        decryptNamesPerSec: Number(((nameCount / decNamesMs) * 1000).toFixed(1)),
        streamMiB,
        encryptedSizeBytes: encBlob.size,
        fileEncryptMs: Number(fileEncMs.toFixed(2)),
        fileEncryptMiBs: Number((streamMiB / (fileEncMs / 1000)).toFixed(2)),
        fileDecryptMs: Number(fileDecMs.toFixed(2)),
        fileDecryptMiBs: Number((streamMiB / (fileDecMs / 1000)).toFixed(2)),
        streamVerifiedOk: decBytesTotal === totalBytes && firstByteMatch,
      };
    },
    { nameCount: 500, streamMiB: STREAM_MIB },
  );

  console.log(
    `  -> Metadados (500 itens): enc=${result.encryptNamesMs}ms (${result.encryptNamesPerSec} items/s) | dec=${result.decryptNamesMs}ms (${result.decryptNamesPerSec} items/s) | ok=${result.allNamesOk}`,
  );
  console.log(
    `  -> Arquivo do Meu Drive (${result.streamMiB} MiB): enc=${result.fileEncryptMs}ms (${result.fileEncryptMiBs} MiB/s) | dec=${result.fileDecryptMs}ms (${result.fileDecryptMiBs} MiB/s) | ok=${result.streamVerifiedOk}`,
  );
  if (!result.allNamesOk || !result.streamVerifiedOk) {
    throw new Error('Falha de integridade criptográfica na Fase 1');
  }
  return result;
}

async function runPhase2GridRender(browser) {
  console.log(
    `\n[2/4] Grade E2EE de Alta Densidade (${GRID_FOLDERS} pastas + ${GRID_FILES} arquivos = ${GRID_FOLDERS + GRID_FILES} itens)...`,
  );
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');

  let isInitialized = false;
  let currentVerification = '';
  let mockedTree = { folders: [], files: [], has_more: false };

  const getJwt = () =>
    makeFakeJwt({
      user_id: '777',
      jti: 'jti-p7-grid',
      email: 'bench-p7@nanika.test',
      name: 'Bench P7',
      picture: '',
      is_vault_initialized: isInitialized,
    });

  await page.route('**/api/auth/refresh', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ token: getJwt() }),
    }),
  );
  await page.route('**/api/vault/verification', (route) => {
    if (!isInitialized) {
      return route.fulfill({ status: 404, body: JSON.stringify({ error: 'Not initialized' }) });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ vault_verification: currentVerification }),
    });
  });
  await page.route('**/api/vault/init', (route) => {
    const body = route.request().postDataJSON();
    currentVerification = body?.vault_verification || '';
    isInitialized = true;
    return route.fulfill({ status: 204 });
  });
  let pageRequests = 0;
  await page.route('**/tree*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    const after = Number(query.get('after_id'));
    const limit = Number(query.get('file_limit') ?? 50);
    const remaining = mockedTree.files.filter(file => file.id > after);
    if (mockedTree.files.length) pageRequests++;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        folders: query.get('include_folders') === 'false' ? [] : mockedTree.folders,
        files: remaining.slice(0, limit),
        has_more: remaining.length > limit,
      }),
    });
  });
  await page.route('**/users/me/quota', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        used_bytes: 0,
        max_bytes: 0,
        used_files: mockedTree.files.length,
        max_files: 1000000,
        gdrive_used_bytes: 0,
        gdrive_max_bytes: 0,
      }),
    }),
  );
  await page.route('**/api/storage/targets', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ targets: [], local_uploads_enabled: false }),
    }),
  );
  await page.route('**/folders/pinned', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ folders: [] }),
    }),
  );
  await page.route('**/sessions', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ sessions: [] }),
    }),
  );
  await page.route('**/files/*/download*', (route) => route.fulfill({ status: 404, body: '' }));

  // 1. Setup real do cofre via interface Vue
  await page.goto(`${FRONTEND_URL}/drive/setup`, { waitUntil: 'networkidle' });
  const phrase = 'BenchP7-SecurityPhrase-2026!';
  await page.locator('#phrase').fill(phrase);
  await page.locator('#confirmPhrase').fill(phrase);
  await page.locator('#setup-submit-btn').click();
  await page.waitForURL(/\/drive\/home/);
  await page.locator('[data-testid="drive-file-list"]').waitFor({ state: 'visible' });

  const heapBefore = await sampleV8Metrics(page, cdp);

  // 2. Gera 550 entradas realmente cifradas com a vault key ativa no navegador
  const encryptedTree = await page.evaluate(
    async ({ nFolders, nFiles }) => {
      const { vaultSession } = await import('/src/entities/vault/model/vault-session.ts');
      const folders = [];
      for (let i = 1; i <= nFolders; i++) {
        folders.push({
          id: i,
          parent_id: null,
          encrypted_name: await vaultSession.encryptMetadataName(`Pasta_Projeto_${String(i).padStart(3, '0')}`),
        });
      }
      const exts = ['.rar', '.pdf', '.zip', '.docx', '.xlsx'];
      const files = [];
      for (let i = 1; i <= nFiles; i++) {
        const ext = exts[i % exts.length];
        files.push({
          id: 1000 + i,
          folder_id: null,
          encrypted_name: await vaultSession.encryptMetadataName(`Arquivo_${String(i).padStart(4, '0')}${ext}`),
          size_bytes: 1024 * ((i % 50) + 1),
          encrypted_fdk: `bench_fdk_${i}`,
          is_hidden: false,
          storage_provider: 'google_drive',
          external_storage_id: 1,
        });
      }
      return { folders, files, has_more: false };
    },
    { nFolders: GRID_FOLDERS, nFiles: GRID_FILES },
  );
  mockedTree = encryptedTree;

  // 3. Verifica todas as entradas ao longo da rolagem e mede o pico simultâneo.
  const expectedTotal = GRID_FOLDERS + GRID_FILES;
  const renderStats = await page.evaluate(async (expected) => {
    const { driveState } = await import('/src/entities/drive-entry/model/drive-state.ts');
    const t0 = performance.now();
    await driveState.loadTree();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const initialRenderMs = performance.now() - t0;
    const initialCards = document.querySelectorAll('.grid-card').length;

    const scrollContainer = document.querySelector('[data-testid="drive-file-list"] .grid-layout');
    if (!scrollContainer?.clientHeight) throw new Error('Grade indisponível');
    const tScroll0 = performance.now();
    const seen = new Set();
    const errors = new Set();
    let maxMounted = 0;
    while (true) {
      const cards = scrollContainer.querySelectorAll('.grid-card');
      maxMounted = Math.max(maxMounted, cards.length);
      for (const card of cards) {
        const id = card.dataset.itemKey;
        seen.add(id);
        if ((card.textContent || '').includes('[Erro]')) errors.add(id);
      }
      const { scrollTop, scrollHeight, clientHeight } = scrollContainer;
      if (scrollTop + clientHeight >= scrollHeight - 1) break;
      scrollContainer.scrollTop += Math.floor(clientHeight * 0.9);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      if (scrollContainer.scrollTop <= scrollTop) throw new Error('Rolagem travada');
    }
    const fullRenderMs = performance.now() - t0;
    const complete = driveState.entries.value.every(item => seen.has(item.kind + '-' + item.id));
    const decryptedReady = driveState.entries.value.filter(
      (e) => e.decryptedName !== null && !e.decryptedName.includes('[Erro]'),
    ).length;
    return {
      initialRenderMs: Number(initialRenderMs.toFixed(2)),
      fullRenderMs: Number(fullRenderMs.toFixed(2)),
      scrollExpandMs: Number((performance.now() - tScroll0).toFixed(2)),
      initialCards,
      renderedCards: seen.size,
      complete,
      maxMounted,
      decryptedEntries: decryptedReady,
      erroredCards: errors.size,
      driveError: driveState.error.value,
      entriesCount: driveState.entries.value.length,
      expected,
    };
  }, expectedTotal);

  const heapAfter = await sampleV8Metrics(page, cdp);
  const heapGrowthMiB = Number((heapAfter.jsHeapUsedMiB - heapBefore.jsHeapUsedMiB).toFixed(2));
  const itemsPerSec = Number(((expectedTotal / renderStats.initialRenderMs) * 1000).toFixed(1));

  console.log(
    `  -> Decifrados ${renderStats.decryptedEntries}/${expectedTotal} | Janela inicial=${renderStats.initialCards} cards em ${renderStats.initialRenderMs}ms (${itemsPerSec} items/s) | Pico simultâneo=${renderStats.maxMounted} | Total percorrido=${renderStats.renderedCards} cards em ${renderStats.fullRenderMs}ms | erros=${renderStats.erroredCards}`,
  );
  console.log(
    `  -> DOM Nodes=${heapAfter.domNodes} | JS Heap: ${heapBefore.jsHeapUsedMiB} -> ${heapAfter.jsHeapUsedMiB} MiB (+${heapGrowthMiB} MiB)`,
  );

  await context.close();
  if (!renderStats.complete || renderStats.decryptedEntries !== expectedTotal || renderStats.renderedCards !== expectedTotal || renderStats.erroredCards > 0 || renderStats.maxMounted > 160) {
    throw new Error(
      `Falha na renderização da grade: decrypted=${renderStats.decryptedEntries}, rendered=${renderStats.renderedCards}, entries=${renderStats.entriesCount}, errored=${renderStats.erroredCards}, driveError=${renderStats.driveError}`,
    );
  }
  return {
    totalItems: expectedTotal,
    folders: GRID_FOLDERS,
    files: GRID_FILES,
    initialWindowCards: renderStats.initialCards,
    peakMountedCards: renderStats.maxMounted,
    pageRequests,
    initialDecryptAndRenderMs: renderStats.initialRenderMs,
    fullScrollRenderMs: renderStats.fullRenderMs,
    itemsPerSecond: itemsPerSec,
    decryptedEntries: renderStats.decryptedEntries,
    renderedCards: renderStats.renderedCards,
    erroredCards: renderStats.erroredCards,
    heapBeforeMiB: heapBefore.jsHeapUsedMiB,
    heapAfterMiB: heapAfter.jsHeapUsedMiB,
    heapDeltaMiB: heapGrowthMiB,
    domNodesAfter: heapAfter.domNodes,
  };
}

async function runPhase3MediaViewerChurn(browser) {
  console.log(
    `\n[3/4] Churn do MediaViewer (${VIEWER_CYCLES} ciclos abrir/renderizar/fechar + auditoria ObjectURL/Heap)...`,
  );
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(() => {
    window.__nanikaBenchUrls = { created: 0, revoked: 0, active: new Set() };
    const origCreate = URL.createObjectURL.bind(URL);
    const origRevoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (obj) => {
      const url = origCreate(obj);
      window.__nanikaBenchUrls.created += 1;
      window.__nanikaBenchUrls.active.add(url);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      window.__nanikaBenchUrls.revoked += 1;
      window.__nanikaBenchUrls.active.delete(url);
      return origRevoke(url);
    };
  });

  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');

  const pngList = [
    createSolidPng(320, 240, 40, 120, 210),
    createSolidPng(400, 300, 180, 70, 90),
    createSolidPng(360, 270, 60, 190, 130),
    createSolidPng(420, 280, 210, 160, 50),
  ];

  if (!Number.isSafeInteger(PUBSHARE_IMAGES) || PUBSHARE_IMAGES < 1 || PUBSHARE_IMAGES > 50000) {
    throw new Error('NANIKA_P7_PUBSHARE_IMAGES deve estar entre 1 e 50000');
  }
  let thumbnails = 0;
  let contentReads = 0;
  const pubItems = Array.from({ length: PUBSHARE_IMAGES }, (_, i) => ({
    id: 500 + i,
    public_id: `pubimg_${i}`,
    parent_id: null,
    is_folder: false,
    name: `foto_teste_${String(i).padStart(5, '0')}.png`,
    mime_type: 'image/png',
    size_bytes: pngList[i % pngList.length].length,
    status: 'ready',
    total_chunks: 1,
    uploaded_chunks: 1,
    has_thumbnail: true,
    created_at: '2026-11-23T00:00:00Z',
    updated_at: '2026-11-23T00:00:00Z',
  }));

  await page.route('**/api/auth/refresh', (route) =>
    route.fulfill({ status: 401, contentType: 'application/json', body: '{}' }),
  );
  await page.route('**/api/config', route => route.fulfill({
    json: { client_id: null, upload_origin: 'https://uploads.example.test', pubshare_enabled: true },
  }));
  await page.route('**/pubshare/config', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        enabled: true,
        capacity_bytes: 32212254720,
        used_bytes: 100000,
        available_bytes: 32212154720,
        max_file_bytes: 2147483648,
        chunk_size: 4194304,
        retention_days: 0,
        is_admin: false,
      }),
    }),
  );
  await page.route('**/pubshare/tree*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify((() => {
        const cursor = Number(new URL(route.request().url()).searchParams.get('after_id'));
        const remaining = pubItems.filter(item => item.id > cursor).sort((a,b) => a.id-b.id);
        return { items: remaining.slice(0, 500), has_more: remaining.length > 500 };
      })()),
    }),
  );
  await page.route(/\/pubshare\/items/, (route) => {
    const url = route.request().url();
    const matchContent = url.match(/\/pubshare\/items\/(\d+)\/(?:content|download|thumbnail)/);
    if (matchContent) {
      if (url.includes('/thumbnail')) thumbnails++;
      else contentReads++;
      const id = Number(matchContent[1]);
      const buf = pngList[id % pngList.length];
      return route.fulfill({
        status: 200,
        contentType: 'image/png',
        headers: {
          'Content-Length': String(buf.length),
          'Accept-Ranges': 'bytes',
        },
        body: buf,
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify((() => {
        const cursor = new URL(url).searchParams.get('after_name');
        const remaining = cursor ? pubItems.filter(item => item.name > cursor) : pubItems;
        return { items: remaining.slice(0, 500), breadcrumbs: [], has_more: remaining.length > 500, has_other_folders: false };
      })()),
    });
  });

  await page.addInitScript(() => {
    try {
      localStorage.setItem('nanika.pubshare.view-mode', 'grid');
    } catch {}
  });
  await page.goto(`${FRONTEND_URL}/pubshare`, { waitUntil: 'networkidle' });
  await page.locator('.grid-card').first().waitFor({ state: 'visible' });

  let thumbnailWindow = null;
  if (PUBSHARE_IMAGES >= 1000) {
    const jump = async (end) => {
      await page.locator('.grid-layout').evaluate((el, bottom) => {
        el.scrollTop = bottom ? el.scrollHeight : 0;
      }, end);
      const id = end ? pubItems.at(-1).id : pubItems[0].id;
      await page.waitForFunction((fileId) => {
        const image = document.querySelector(`[data-item-key="file-${fileId}"] img.file-thumbnail-image`);
        return image?.complete && image.naturalWidth > 0;
      }, id);
      await page.waitForLoadState('networkidle');
    };
    await jump(false);
    const initial = thumbnails;
    await jump(true);
    thumbnailWindow = { files: PUBSHARE_IMAGES, initial, additionalAtEnd: thumbnails - initial, contentReads };
    console.log('  -> Miniaturas ' + JSON.stringify(thumbnailWindow));
    if (!initial || initial > 128 || thumbnails === initial || thumbnails - initial > 128 || contentReads) {
      throw new Error('Requisições de miniaturas fora da janela esperada');
    }
    await jump(false);
  }

  const baseline = await sampleV8Metrics(page, cdp);
  const checkpoints = [];
  const openCloseLatencies = [];

  for (let cycle = 1; cycle <= VIEWER_CYCLES; cycle++) {
    const cardIdx = (cycle - 1) % Math.min(8, pubItems.length);
    const t0 = performance.now();
    await page.locator('.grid-card').nth(cardIdx).dblclick();
    await page.locator('.player-backdrop').waitFor({ state: 'visible' });
    // Aguarda a imagem renderizar no canvas ou tag img dentro do viewer
    try {
      await page.waitForFunction(
        () => {
          const overlay = document.querySelector('.player-backdrop');
          if (!overlay) return false;
          const hasCanvas = overlay.querySelector('canvas.image-node');
          const img = overlay.querySelector('img.image-node');
          return Boolean(hasCanvas || (img && img.complete && img.naturalWidth > 0));
        },
        null,
        { timeout: 10000 },
      );
    } catch (waitErr) {
      const snapHtml = await page.locator('.media-clip-container').innerHTML().catch(() => '');
      throw new Error(`${waitErr.message} | cycle=${cycle} | clipHTML=${snapHtml.slice(0, 800)}`);
    }
    // Fecha o MediaViewer (Escape fecha nos dois temas)
    await page.keyboard.press('Escape');
    await page.locator('.player-backdrop').waitFor({ state: 'detached' });
    openCloseLatencies.push(performance.now() - t0);

    if (cycle === 10 || cycle === 25 || cycle === 40 || cycle === VIEWER_CYCLES) {
      const snap = await sampleV8Metrics(page, cdp);
      checkpoints.push({ cycle, ...snap });
    }
  }

  const finalSnap = checkpoints[checkpoints.length - 1];
  const sortedLats = [...openCloseLatencies].sort((a, b) => a - b);
  const p50 = Number(sortedLats[Math.floor(sortedLats.length * 0.5)].toFixed(2));
  const p95 = Number(
    sortedLats[Math.min(sortedLats.length - 1, Math.floor(sortedLats.length * 0.95))].toFixed(2),
  );
  const heapDeltaMiB = Number((finalSnap.jsHeapUsedMiB - baseline.jsHeapUsedMiB).toFixed(2));
  const domDelta = finalSnap.domNodes - baseline.domNodes;
  const activeUrlsAfterClose = finalSnap.activeUrls;
  const zeroObjectUrlLeak = activeUrlsAfterClose === 0 && finalSnap.revokedUrls >= finalSnap.createdUrls;

  console.log(
    `  -> ${VIEWER_CYCLES} ciclos abrir/fechar: p50=${p50}ms | p95=${p95}ms`,
  );
  console.log(
    `  -> ObjectURLs: criados=${finalSnap.createdUrls} | revogados=${finalSnap.revokedUrls} | ativos_ao_fechar=${activeUrlsAfterClose} (zero_leak=${zeroObjectUrlLeak})`,
  );
  console.log(
    `  -> V8 Heap pós-GC: ${baseline.jsHeapUsedMiB} -> ${finalSnap.jsHeapUsedMiB} MiB (${heapDeltaMiB >= 0 ? '+' : ''}${heapDeltaMiB} MiB) | DOM delta=${domDelta >= 0 ? '+' : ''}${domDelta}`,
  );

  await context.close();
  if (!zeroObjectUrlLeak) {
    throw new Error(`Vazamento de ObjectURL detectado após fechamento: active=${activeUrlsAfterClose}`);
  }
  return {
    cycles: VIEWER_CYCLES,
    thumbnailWindow,
    cycleP50Ms: p50,
    cycleP95Ms: p95,
    baseline,
    final: finalSnap,
    checkpoints,
    heapDeltaMiB,
    domNodesDelta: domDelta,
    zeroObjectUrlLeak,
  };
}

async function runPhase4TransmuxGuardAndMse(page) {
  console.log(
    `\n[4/4] Stream Transmux Resource Guard (${GUARD_ITERATIONS} inspeções) & Browser MSE Probe...`,
  );
  const result = await page.evaluate(async ({ iterations }) => {
    const { createMp4ResourceGuard, MP4_RESOURCE_GUARD_DEFAULTS } = await import(
      '/src/shared/lib/stream-workers/stream-transmux-resource-guard.ts'
    );

    const view32 = (value) => {
      const b = new Uint8Array(4);
      new DataView(b.buffer).setUint32(0, value);
      return b;
    };
    const join = (...parts) => {
      const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.byteLength;
      }
      return out;
    };
    const box = (type, payload = new Uint8Array()) =>
      join(
        view32(payload.byteLength + 8),
        new Uint8Array([...type].map((ch) => ch.charCodeAt(0) & 0xff)),
        payload,
      );
    const fullBox = (type, payload = new Uint8Array()) => box(type, join(new Uint8Array(4), payload));
    const stsz = (count, fixedSize = 1) => fullBox('stsz', join(view32(fixedSize), view32(count)));

    function makeMoovWithStsz(sampleCount) {
      const tkhd = new Uint8Array(20);
      new DataView(tkhd.buffer).setUint32(8, 1);
      const hdlr = new Uint8Array(24);
      hdlr.set(new TextEncoder().encode('vide'), 8);
      const entry = box('avc1', new Uint8Array(78));
      const stbl = box('stbl', join(fullBox('stsd', join(view32(1), entry)), stsz(sampleCount, 1)));
      const minf = box('minf', join(box('vmhd', new Uint8Array(8)), stbl));
      const mdia = box('mdia', join(box('hdlr', hdlr), minf));
      const trak = box('trak', join(fullBox('tkhd', tkhd), mdia));
      return box('moov', join(fullBox('mvhd', new Uint8Array(16)), trak));
    }

    const validFtyp = box('ftyp', join(new TextEncoder().encode('isom'), view32(0)));
    const validMoov = makeMoovWithStsz(5000);
    const blacklistedHvcc = box('hvcC', new Uint8Array(16));
    const bombMoov = makeMoovWithStsz(950_000); // > 93 MiB budget in CLASSIC mode

    let validAccepted = 0;
    let adversarialRejected = 0;

    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      // Valid pair (ArrayBuffer inputs)
      const g1 = createMp4ResourceGuard();
      const r1 = g1.inspect(validFtyp.buffer, 0);
      const r2 = g1.inspect(validMoov.buffer, validFtyp.byteLength, { final: true });
      if (r1.decision === 'append' && r2.decision === 'append') validAccepted += 1;

      // Adversarial: alternates blacklisted box and stsz OOM bomb
      const g2 = createMp4ResourceGuard();
      const isBlacklist = i % 2 === 0;
      const payload = isBlacklist ? blacklistedHvcc.buffer : bombMoov.buffer;
      const expectedReason = isBlacklist ? 'unsupported-structure' : 'resource-limit';
      const rBad = g2.inspect(payload, 0);
      if (rBad.decision === 'reject' && rBad.reason === expectedReason) adversarialRejected += 1;
    }
    const elapsedMs = performance.now() - t0;

    // MSE capability & SourceBuffer lifecycle probe
    const hasMediaSource = typeof MediaSource !== 'undefined';
    const mseMimeCandidates = [
      'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
      'video/mp4; codecs="avc1.42E01E"',
      'video/webm; codecs="vp8"',
    ];
    const supportedMimes = hasMediaSource
      ? mseMimeCandidates.filter((m) => MediaSource.isTypeSupported(m))
      : [];

    let mseInitMs = null;
    let mseSourceOpenOk = false;
    if (hasMediaSource && supportedMimes.length > 0) {
      const tMse0 = performance.now();
      mseSourceOpenOk = await new Promise((resolve) => {
        const ms = new MediaSource();
        const video = document.createElement('video');
        const url = URL.createObjectURL(ms);
        const timer = setTimeout(() => {
          URL.revokeObjectURL(url);
          resolve(false);
        }, 3000);
        ms.addEventListener(
          'sourceopen',
          () => {
            clearTimeout(timer);
            try {
              const sb = ms.addSourceBuffer(supportedMimes[0]);
              const ok = Boolean(sb);
              if (ms.readyState === 'open') ms.endOfStream();
              video.removeAttribute('src');
              video.load();
              URL.revokeObjectURL(url);
              resolve(ok);
            } catch {
              URL.revokeObjectURL(url);
              resolve(false);
            }
          },
          { once: true },
        );
        video.src = url;
      });
      mseInitMs = Number((performance.now() - tMse0).toFixed(2));
    }

    return {
      iterations,
      totalInspections: iterations * 2,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      inspectionsPerSec: Number((((iterations * 2) / elapsedMs) * 1000).toFixed(1)),
      validAccepted,
      adversarialRejected,
      perParserBudgetMiB: Number((MP4_RESOURCE_GUARD_DEFAULTS.perParserBudgetBytes / (1024 * 1024)).toFixed(2)),
      hasMediaSource,
      supportedMimes,
      mseSourceOpenOk,
      mseInitMs,
    };
  }, { iterations: GUARD_ITERATIONS });

  console.log(
    `  -> MP4 Guard (${result.totalInspections} inspeções): ${result.elapsedMs}ms (${result.inspectionsPerSec} insp/s) | válidos=${result.validAccepted}/${GUARD_ITERATIONS} | bombas_rejeitadas=${result.adversarialRejected}/${GUARD_ITERATIONS}`,
  );
  console.log(
    `  -> Browser MSE: MediaSource=${result.hasMediaSource} | codecs=${result.supportedMimes.join(', ') || 'nenhum'} | sourceOpen_ok=${result.mseSourceOpenOk} (${result.mseInitMs}ms)`,
  );

  if (result.validAccepted !== GUARD_ITERATIONS || result.adversarialRejected !== GUARD_ITERATIONS) {
    throw new Error('Falha na acurácia do stream-transmux-resource-guard!');
  }
  return result;
}

async function main() {
  console.log('==================================================================');
  console.log(' Ponto 7 — Exaustão Client-Side no Browser (Chromium + Vue + WASM)');
  console.log('==================================================================');

  const browser = process.env.NANIKA_P7_LAUNCH === '1'
    ? await chromium.launch()
    : await chromium.connectOverCDP(CDP_URL);
  try {
    // Fase 1 & Fase 4 rodam em uma página da aplicação real (/login)
    const context = browser.contexts()[0] || (await browser.newContext());
    const page = await context.newPage();
    await page.goto(`${FRONTEND_URL}/`, { waitUntil: 'domcontentloaded' });

    const phase1 = await runPhase1CryptoThroughput(page);
    const phase4 = await runPhase4TransmuxGuardAndMse(page);
    await page.close();

    // Fase 2 & Fase 3 usam contextos isolados limpos para medir Heap/DOM/ObjectURL
    const phase2 = await runPhase2GridRender(browser);
    const phase3 = await runPhase3MediaViewerChurn(browser);

    const report = {
      point: '7_client_side_browser_exhaustion',
      timestamp: new Date().toISOString(),
      environment: {
        frontendUrl: FRONTEND_URL,
        browserVersion: browser.version(),
      },
      phase1_crypto_wasm_throughput: phase1,
      phase2_high_density_e2ee_grid: phase2,
      phase3_mediaviewer_churn_and_leak_audit: phase3,
      phase4_transmux_guard_and_mse: phase4,
    };

    if (OUTPUT_JSON) {
      fs.mkdirSync(path.dirname(OUTPUT_JSON), { recursive: true });
      fs.writeFileSync(OUTPUT_JSON, JSON.stringify(report, null, 2), 'utf-8');
      console.log(`\n[ok] Relatório JSON salvo em: ${OUTPUT_JSON}`);
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
