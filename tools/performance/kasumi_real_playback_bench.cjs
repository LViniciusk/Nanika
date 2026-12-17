const { chromium } = require('../frontend/node_modules/playwright');
const { readFileSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const { setTimeout: sleep } = require('node:timers/promises');

const credentials = JSON.parse(readFileSync(0, 'utf8'));
const outputFile = process.argv[2];
const browserBin = process.env.NANIKA_CHROMIUM_BIN || '/usr/bin/brave-browser';
const continuous = process.env.NANIKA_KASUMI_BENCH_CONTINUOUS === '1';
const samples = [];
const protectedHeaders = [
  'cookie',
  'authorization',
  'x-forwarded-for',
  'x-real-ip',
  'cf-connecting-ip',
];
const proxy = http.createServer((inbound, outbound) => {
  const api = inbound.url.startsWith('/backend/');
  const headers = { ...inbound.headers };
  for (const header of protectedHeaders) {
    if (!api || !['cookie', 'authorization'].includes(header)) delete headers[header];
  }
  headers.host = api ? '127.0.0.1:8180' : '127.0.0.1:4300';
  const request = http.request(
    {
      hostname: '127.0.0.1',
      port: api ? 8180 : 4300,
      path: api ? inbound.url.slice('/backend'.length) : inbound.url,
      method: inbound.method,
      headers,
    },
    (response) => {
      if (response.headers['set-cookie']) {
        response.headers['set-cookie'] = response.headers['set-cookie'].map((cookie) =>
          cookie.replace(/;\s*Secure/gi, ''),
        );
      }
      outbound.writeHead(response.statusCode, response.headers);
      response.pipe(outbound);
    },
  );
  request.on('error', () => {
    if (outbound.headersSent) outbound.destroy();
    else outbound.writeHead(502).end();
  });
  outbound.on('close', () => request.destroy());
  inbound.pipe(request);
});

async function prepare(page) {
  return page.evaluate(async (creds) => {
    const { authSession } = await import('/src/entities/session/api/auth-session.ts');
    const { kasumiVaultSession: session } =
      await import('/src/entities/kasumi/model/kasumi-vault-state.ts');
    const login = await authSession.loginWithCredentials(creds.username, creds.password);
    if (!login.success) throw new Error('O login Nanika falhou.');
    const config = await session.loadConfig();
    if (!config.enabled || !config.configured)
      throw new Error('O leitor Kasumi está indisponível na API dev.');
    const vaults = await session.loadVaults();
    const folderId = new URL(creds.folderUrl).pathname.split('/').at(-1);
    const vault = vaults.find((linked) => linked.root_folder_id === folderId);
    if (!vault) throw new Error('O cofre indicado não está vinculado à conta de teste.');
    const started = performance.now();
    try {
      await session.unlockWithPassword(vault, creds.vaultPassword, creds.vaultSalt);
    } catch (error) {
      const status = error?.status ?? null;
      if (status) throw new Error(`A API recusou a leitura do snapshot (HTTP ${status}).`);
      if (error instanceof Error && /Nenhum HEAD valido/.test(error.message)) {
        throw new Error('Nenhum snapshot compatível foi encontrado na pasta vinculada.');
      }
      throw new Error('Falha ao abrir o snapshot sincronizado com a senha e o salt fornecidos.');
    }
    const unlockMs = Math.round(performance.now() - started);
    const entries = session.allEntries.value.filter(
      (entry) =>
        !entry.isDirectory &&
        entry.storageKind === 'chunked' &&
        /\.(mp4|m4v)$/i.test(entry.name) &&
        entry.path
          .split('/')
          .slice(0, -1)
          .some((part) => /v[ií]deos?/i.test(part)),
    );
    entries.sort((a, b) => a.sizeBytes - b.sizeBytes || a.path.localeCompare(b.path));
    const entry = entries.find((item) => item.sizeBytes >= 8 * 1024 * 1024) ?? entries.at(-1);
    if (!entry)
      throw new Error('A pasta de vídeos sincronizada não contém MP4/M4V em blocos FastCDC.');
    const chunked = session.getChunkedFileEntry(entry.row.hashHex);
    if (!chunked) throw new Error('O índice do vídeo está indisponível no snapshot.');
    const vueSource = await fetch('/benchmarks/video-playback-browser.mjs').then((response) =>
      response.text(),
    );
    const vueUrl = /from ["']([^"']+\/vue\.js[^"']*)["']/.exec(vueSource)?.[1];
    if (!vueUrl) throw new Error('Não foi possível localizar o módulo Vue do Vite.');
    const { createApp, h } = await import(vueUrl);
    const { default: MediaViewer } = await import('/src/widgets/media-viewer/ui/MediaViewer.vue');
    const { attachKasumiMp4Stream, preloadKasumiVideoStart } =
      await import('/src/entities/kasumi/model/kasumi-video-stream.ts');
    const reads = { fastCdc: 0, fastCdcCompleted: 0, peakConcurrentFastCdc: 0, fullFile: 0 };
    const completedChunks = new Set();
    let activeReads = 0;
    window.kasumiBenchmarkReads = reads;
    const countedRead = async (file, index, signal) => {
      reads.fastCdc += 1;
      activeReads += 1;
      reads.peakConcurrentFastCdc = Math.max(reads.peakConcurrentFastCdc, activeReads);
      try {
        const bytes = await session.readFastCdcChunk(file, index, signal);
        completedChunks.add(index);
        reads.fastCdcCompleted = completedChunks.size;
        return bytes;
      } finally {
        activeReads -= 1;
      }
    };
    await window.kasumiBenchmarkPreviewOpened();
    window.kasumiBenchmarkPreviewStarted = performance.now();
    const controller = new AbortController();
    window.addEventListener('pagehide', () => controller.abort(), { once: true });
    const readChunk = preloadKasumiVideoStart(chunked, countedRead, controller.signal);
    const app = createApp({
      render: () =>
        h(MediaViewer, {
          entry: {
            id: 1,
            kind: 'file',
            sizeBytes: entry.sizeBytes,
            decryptedName: entry.name,
            mimeType: 'video/mp4',
          },
          readonlyMode: true,
          retryMutedOnPlaybackBlock: true,
          decryptBlob: (_entry, signal, onProgress) => {
            reads.fullFile += 1;
            return session.readFileBlob(entry.row, 'video/mp4', {
              signal,
              onProgress: (progress) =>
                onProgress?.({ loaded: progress.loadedBytes, total: progress.totalBytes }),
            });
          },
          attachVideoStream: (videoEl, _entry, onError, startPlayback) =>
            attachKasumiMp4Stream({
              videoEl,
              entry: chunked,
              readChunk,
              onError,
              startPlayback: () => {
                window.kasumiBenchmarkReadsAtPlayRequest = { ...reads };
                startPlayback();
              },
            }),
        }),
    });
    app.mount('#app');
    return {
      unlockMs,
      sizeBytes: entry.sizeBytes,
      chunks: chunked.chunks.length,
      identity: entry.row.hashHex,
    };
  }, credentials);
}

async function playback(page) {
  return page.evaluate(async (playToEnd) => {
    const waitUntil = (predicate, timeout) =>
      new Promise((resolve) => {
        const end = performance.now() + timeout;
        const poll = () => {
          if (predicate()) resolve(true);
          else if (
            performance.now() > end ||
            document.querySelector('.video-error-overlay .error-text')
          )
            resolve(false);
          else setTimeout(poll, 30);
        };
        poll();
      });
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let video;
    let firstFrame;
    let readsAtPlaybackStart = null;
    let seekStarted;
    let seekTarget;
    let seekFrame;
    let stall;
    const stalls = [];
    const finishStall = () => {
      if (stall === undefined) return;
      const duration = performance.now() - stall;
      if (duration >= 100) stalls.push(duration);
      stall = undefined;
    };
    const observeVideo = () => {
      const current = document.querySelector('video.video-node');
      if (!current || video === current) return;
      video = current;
      current.addEventListener('playing', () => {
        readsAtPlaybackStart ??= { ...window.kasumiBenchmarkReads };
      }, { once: true });
      current.addEventListener('waiting', () => {
        if (
          firstFrame !== undefined &&
          !current.paused &&
          !current.ended &&
          (seekStarted === undefined || seekFrame !== undefined)
        )
          stall ??= performance.now();
      });
      const onFrame = (_, metadata) => {
        if (video !== current) return;
        firstFrame ??= performance.now();
        finishStall();
        if (
          seekStarted !== undefined &&
          !current.seeking &&
          Math.abs(metadata.mediaTime - seekTarget) < 1
        )
          seekFrame ??= performance.now();
        current.requestVideoFrameCallback(onFrame);
      };
      current.requestVideoFrameCallback(onFrame);
    };
    const monitor = new MutationObserver(observeVideo);
    monitor.observe(document.querySelector('#app'), { childList: true, subtree: true });
    observeVideo();
    const started = performance.now();
    await window.kasumiBenchmarkClickThumbnailPlay();
    let bufferedSeek = null;
    let duration = null;
    let reachedEnd = false;
    const played = await waitUntil(
      () => firstFrame !== undefined && !video.paused && video.currentTime > 0,
      60_000,
    );
    if (played) {
      duration = Number.isFinite(video.duration) ? video.duration : null;
      if (playToEnd) {
        reachedEnd = await waitUntil(() => video.ended, (duration ?? 60) * 1000 + 60_000);
      } else {
        await wait(Math.min(9_500, (duration ?? 72) * 120));
        finishStall();
        if (duration && duration > 2) {
          seekTarget = Math.min(duration - 1, duration * 0.8);
          bufferedSeek = Array.from(
            { length: video.buffered.length },
            (_, i) => video.buffered.start(i) <= seekTarget && video.buffered.end(i) > seekTarget,
          ).some(Boolean);
          seekStarted = performance.now();
          video.currentTime = seekTarget;
          await waitUntil(() => seekFrame !== undefined, 45_000);
          if (seekFrame !== undefined) await wait(2500);
        }
      }
    }
    finishStall();
    monitor.disconnect();
    return {
      firstFrameMs: firstFrame === undefined ? null : Math.round(firstFrame - started),
      previewToFrameMs:
        firstFrame === undefined
          ? null
          : Math.round(firstFrame - window.kasumiBenchmarkPreviewStarted),
      seekToFrameMs: seekFrame === undefined ? null : Math.round(seekFrame - seekStarted),
      seekTargetSeconds: seekTarget ?? null,
      durationSeconds: duration,
      startedAfterThumbnailClick: played,
      muted: video?.muted ?? false,
      ...(playToEnd ? { reachedEnd, playedSeconds: video?.currentTime ?? 0 } : {}),
      bufferedSeek,
      stalls: stalls.length,
      stallMs: Math.round(stalls.reduce((sum, value) => sum + value, 0)),
      reads: window.kasumiBenchmarkReads,
      hasViewerError: Boolean(document.querySelector('.video-error-overlay .error-text')),
      readsAtPlayRequest: window.kasumiBenchmarkReadsAtPlayRequest ?? null,
      readsAtPlaybackStart,
    };
  }, continuous);
}

async function measurePlayback(browser, context, page) {
  const browserCdp = await browser.newBrowserCDPSession();
  const pageCdp = await context.newCDPSession(page);
  await pageCdp.send('Performance.enable');
  async function sampleMemory() {
    const [{ processInfo }, { metrics }] = await Promise.all([
      browserCdp.send('SystemInfo.getProcessInfo'),
      pageCdp.send('Performance.getMetrics'),
    ]);
    let rssMiB = 0;
    for (const { id } of processInfo) {
      try {
        rssMiB +=
          Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${id}/status`, 'utf8'))?.[1] ?? 0) /
          1024;
      } catch (error) {
        if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
      }
    }
    return {
      rssMiB,
      heapMiB: (metrics.find(({ name }) => name === 'JSHeapUsedSize')?.value ?? 0) / 1024 ** 2,
    };
  }
  const initial = await sampleMemory();
  const peak = { ...initial };
  let active = true;
  const polling = (async () => {
    while (active) {
      const current = await sampleMemory();
      for (const metric of Object.keys(peak))
        peak[metric] = Math.max(peak[metric], current[metric]);
      await sleep(250);
    }
  })();
  try {
    const result = await playback(page);
    return {
      ...result,
      peakRssDeltaMiB: +(peak.rssMiB - initial.rssMiB).toFixed(2),
      peakJsHeapDeltaMiB: +(peak.heapMiB - initial.heapMiB).toFixed(2),
    };
  } finally {
    active = false;
    await polling;
    await browserCdp.detach();
  }
}

async function main() {
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${proxy.address().port}`;
  const browser = await chromium.launch({
    executablePath: browserBin,
    headless: true,
    args: ['--disable-gpu'],
  });
  try {
    let previousIdentity;
    for (let n = 0; n < 3; n++) {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        await page.route(`${origin}/__real_kasumi_bench`, (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><meta charset="utf-8"><div id="app"></div>',
          }),
        );
        let phase = 'unlock';
        const requests = { unlock: [], play: [] };
        await page.exposeFunction('kasumiBenchmarkPreviewOpened', () => {
          phase = 'play';
        });
        await page.exposeFunction('kasumiBenchmarkClickThumbnailPlay', async () => {
          if (await page.locator('video.video-node').count()) {
            throw new Error('O player abriu antes do clique na thumbnail.');
          }
          await page.getByRole('button', { name: 'Reproduzir vídeo', exact: true }).click();
        });
        page.on('requestfinished', async (request) => {
          const pathname = new URL(request.url()).pathname;
          if (!/\/kasumi\/vaults\/\d+\/(list|object)$/.test(pathname)) return;
          const bucket = requests[phase];
          const { responseEnd, responseStart } = request.timing();
          const size = await request.sizes().catch(() => null);
          bucket.push({
            bodyBytes: size?.responseBodySize ?? 0,
            waitMs: Math.round(responseStart),
            totalMs: Math.round(responseEnd),
          });
        });
        await page.goto(origin + '/__real_kasumi_bench');
        const { identity, ...fixture } = await prepare(page);
        if (n > 0 && identity !== previousIdentity)
          throw new Error('O vídeo selecionado mudou entre as repetições.');
        previousIdentity = identity;
        const result = await measurePlayback(browser, context, page);
        samples.push({ ...fixture, ...result, requests });
        console.log(JSON.stringify({ run: n + 1, ...fixture, ...result }));
        if (outputFile)
          writeFileSync(
            outputFile,
            JSON.stringify(
              {
                environment: 'Nanika dev local com cofre sincronizado no Google Drive',
                browser: browser.version(),
                mode: continuous ? 'continuous' : 'seek',
                samples,
              },
              null,
              2,
            ) + '\n',
          );
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
    proxy.close();
  }
}

main().catch((error) => {
  // Avoid reporting URLs, object identifiers or credential values in errors.
  const match = error.message.match(
    /(?:O login Nanika falhou\.|O leitor Kasumi está indisponível na API dev\.|O cofre indicado não está vinculado à conta de teste\.|A API recusou a leitura do snapshot \(HTTP \d+\)\.|Nenhum snapshot compatível foi encontrado na pasta vinculada\.|Falha ao abrir o snapshot sincronizado com a senha e o salt fornecidos\.|A pasta de vídeos sincronizada não contém MP4\/M4V em blocos FastCDC\.|O índice do vídeo está indisponível no snapshot\.|O vídeo selecionado mudou entre as repetições\.)/,
  );
  console.error(match?.[0] ?? 'A execução falhou no navegador ou na API do cofre.');
  proxy.close();
  process.exitCode = 1;
});
