import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../../', import.meta.url));
const MiB = 1024 ** 2;
const prefix = '/__video_bench';
const profiles = {
  local: { latencyMs: 5, bytesPerSecond: 48 * MiB },
  restricted: {
    latencyMs: 100,
    bytesPerSecond: Math.round(0.9 * MiB),
    outageAfterBytes: 5 * MiB,
    outageMs: 10_000,
  },
};
const scenarios = ['drive-local', 'drive-google', 'pubshare', 'kasumi', 'pubshare-fallback'];
const metrics = [
  'firstFrameMs',
  'rebufferCount',
  'rebufferMs',
  'seekToFrameMs',
  'peakRssDeltaMiB',
  'peakJsHeapDeltaMiB',
  'mediaMiB',
];
const settings = {
  beforeSeekMs: 9_500,
  afterSeekMs: 2_500,
  seekTime: 59,
  fallbackSeekTime: 7,
  startupTimeoutMs: 55_000,
  seekTimeoutMs: 55_000,
  memoryIntervalMs: 250,
};
const fixtureVersion = 2;
const browserFlags = ['--disable-gpu', '--autoplay-policy=no-user-gesture-required'];
const options = parseArgs({
  allowPositionals: true,
  options: {
    compare: { type: 'boolean' },
    'require-stable': { type: 'boolean' },
    out: { type: 'string' },
    runs: { type: 'string', default: '3' },
    profile: { type: 'string', multiple: true },
    scenario: { type: 'string', multiple: true },
    frontend: { type: 'string', default: 'http://127.0.0.1:4300' },
    'fixture-dir': {
      type: 'string',
      default: path.join(root, 'tools/performance/results/video-playback-fixtures'),
    },
    'light-fixture': { type: 'boolean' },
    'moov-at-end': { type: 'boolean' },
    'split-moov': { type: 'boolean' },
    'cipher-cache': { type: 'string', default: 'off' },
    'concurrent-upload': { type: 'boolean' },
    jitter: { type: 'boolean' },
  },
});

const sha = (buffer) => createHash('sha256').update(buffer).digest('hex');
const round = (number) => Number(number.toFixed(2));
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
  renameSync(temporary, file);
}

function quantile(sorted, fraction) {
  const index = (sorted.length - 1) * fraction;
  const lower = Math.floor(index);
  return round(sorted[lower] + (sorted[Math.ceil(index)] - sorted[lower]) * (index - lower));
}

function readPhases(group) {
  const reads = group.flatMap((sample) => sample.measurements?.reads ?? []);
  if (!reads.length) return;
  const transfers = reads.filter((read) => !read.hit);
  const phases = { hits: reads.length - transfers.length, reads: reads.length };
  for (const field of ['cacheMs', 'queueMs', 'networkMs', 'decryptMs']) {
    const values = (field === 'queueMs' || field === 'networkMs' ? transfers : reads)
      .map((read) => read[field])
      .filter(Number.isFinite)
      .sort((a, b) => a - b);
    if (values.length) phases[field] = { p50: quantile(values, 0.5), p95: quantile(values, 0.95) };
  }
  return phases;
}

function summarize(samples) {
  return [...new Set(samples.map(({ scenario, profile }) => `${scenario}/${profile}`))].map(
    (name) => {
      const group = samples.filter(({ scenario, profile }) => `${scenario}/${profile}` === name);
      const measurements = {};
      for (const metric of metrics) {
        const values = group
          .map((sample) => sample[metric])
          .filter(Number.isFinite)
          .sort((a, b) => a - b);
        measurements[metric] = values.length
          ? {
              n: values.length,
              p50: quantile(values, 0.5),
              p95: quantile(values, 0.95),
            }
          : { n: 0, p50: null, p95: null };
      }
      return {
        name,
        reads: readPhases(group),
        samples: group.length,
        startups: group.filter((sample) => sample.firstFrameMs !== null).length,
        successfulSeeks: group.filter((sample) => sample.status === 'ok').length,
        continuedPlayback: group.filter((sample) => sample.frameAfterSeek).length,
        bufferedSeeks: group.filter((sample) => sample.seekWasBuffered).length,
        measurements,
      };
    },
  );
}

function compare([beforeFile, afterFile]) {
  if (!beforeFile || !afterFile || options.positionals.length !== 2) {
    throw new Error('Use --compare BASELINE.json CANDIDATE.json.');
  }
  const before = json(beforeFile);
  const after = json(afterFile);
  if (!before.complete || !after.complete) console.warn('At least one run is incomplete.');
  for (const key of ['schema', 'fixtureVersion', 'settings', 'profiles']) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key]))
      throw new Error(`Incompatible ${key}.`);
  }
  if (JSON.stringify(before.fixtures) !== JSON.stringify(after.fixtures)) {
    throw new Error('Fixture hashes differ. Use the same fixture files.');
  }
  for (const key of ['browser', 'browserFlags', 'cpu', 'architecture', 'node', 'kernel']) {
    if (JSON.stringify(before.environment[key]) !== JSON.stringify(after.environment[key])) {
      console.warn(`Comparison uses different ${key}.`);
    }
  }
  const groups = [];
  for (const original of before.summary) {
    const candidate = after.summary.find((group) => group.name === original.name);
    if (!candidate) {
      console.warn(`Missing candidate group ${original.name}.`);
      continue;
    }
    console.log(
      `\n${original.name}: startup ${original.startups}/${original.samples} → ${candidate.startups}/${candidate.samples}, seek ${original.successfulSeeks}/${original.samples} → ${candidate.successfulSeeks}/${candidate.samples}, continued ${original.continuedPlayback}/${original.samples} → ${candidate.continuedPlayback}/${candidate.samples}, buffered seeks ${original.bufferedSeeks} → ${candidate.bufferedSeeks}`,
    );
    if (original.samples !== candidate.samples) console.warn('Sample counts differ.');
    const rows = metrics.map((metric) => {
      const a = original.measurements[metric];
      const b = candidate.measurements[metric];
      const difference = a.p50 === null || b.p50 === null ? null : round(b.p50 - a.p50);
      const tailDifference = a.p95 === null || b.p95 === null ? null : round(b.p95 - a.p95);
      return {
        metric,
        nBefore: a.n,
        nAfter: b.n,
        p50Before: a.p50,
        p50After: b.p50,
        deltaP50: difference,
        deltaP50Pct: difference === null || !a.p50 ? null : round((100 * difference) / a.p50),
        p95Before: a.p95,
        p95After: b.p95,
        deltaP95: tailDifference,
      };
    });
    console.table(rows);
    if (candidate.reads) console.table(candidate.reads);
    groups.push({ before: original, after: candidate, rows });
  }
  if (groups.length === 0) throw new Error('No groups in common.');
  if (options.values['require-stable']) {
    if (
      !before.complete ||
      !after.complete ||
      groups.length !== before.summary.length ||
      groups.length !== after.summary.length
    )
      throw Error('Expected the same complete scenario matrix.');
    for (const { before: a, after: b } of groups) {
      if (
        a.samples !== b.samples ||
        b.successfulSeeks !== b.samples ||
        b.continuedPlayback !== b.samples
      )
        throw Error('Incomplete playback sample in ' + b.name);
      for (const metric of ['rebufferCount', 'rebufferMs']) {
        const x = a.measurements[metric],
          y = b.measurements[metric];
        if (y.n !== b.samples || x.n !== a.samples || y.p95 > x.p95 || y.p50 > x.p50)
          throw Error('Rebuffer regression or missing measurements in ' + b.name);
      }
    }
  }
  if (options.values.out) {
    if (existsSync(options.values.out)) throw new Error('Comparison output already exists.');
    writeJson(options.values.out, { beforeFile, afterFile, groups });
  }
}

function createFixtures(directory, lightFixture) {
  const ffmpeg = process.env.NANIKA_FFMPEG_BIN ?? 'ffmpeg';
  mkdirSync(directory, { recursive: true });
  const fixtureSpecs = {
    main: lightFixture
      ? { seconds: 72, size: '640x360', bitrate: '1800k' }
      : { seconds: 72, size: '960x540', bitrate: '4400k' },
    fallback: { seconds: 12, size: '640x360', bitrate: '3500k' },
  };
  const files = {};
  const generators = {};
  for (const [name, spec] of Object.entries(fixtureSpecs)) {
    const tail =
      Boolean(options.values['moov-at-end'] || options.values['split-moov']) && name === 'main';
    const variant = (lightFixture && name === 'main' ? '-light' : '') + (tail ? '-tail' : '');
    const file = path.join(directory, `video-v${fixtureVersion}-${name}${variant}.mp4`);
    if (!existsSync(file)) {
      const temporary = `${file}.${process.pid}.tmp.mp4`;
      const { seconds, size, bitrate } = spec;
      const generator = execFileSync(ffmpeg, ['-version'], {
        encoding: 'utf8',
      }).split('\n')[0];
      execFileSync(
        ffmpeg,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          `testsrc2=size=${size}:rate=24`,
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:sample_rate=48000',
          '-t',
          String(seconds),
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-threads',
          '2',
          '-c:a',
          'aac',
          '-b:a',
          '96k',
          '-pix_fmt',
          'yuv420p',
          '-g',
          '48',
          '-keyint_min',
          '48',
          '-sc_threshold',
          '0',
          '-b:v',
          bitrate,
          '-minrate',
          bitrate,
          '-maxrate',
          bitrate,
          '-bufsize',
          bitrate,
          '-x264-params',
          'nal-hrd=cbr',
          ...(tail ? [] : ['-movflags', '+faststart']),
          '-y',
          temporary,
        ],
        { stdio: 'inherit' },
      );
      renameSync(temporary, file);
      writeFileSync(`${file}.generator`, generator + '\n');
    }
    files[name] = readFileSync(file);
    if (name === 'main' && options.values['split-moov']) {
      // Force a mid-moov FastCDC boundary. A free box after moov makes a
      // backwards probe observable without changing any media offset.
      const main = files.main;
      let cursor = 0;
      while (cursor + 8 <= main.length) {
        const size = main.readUInt32BE(cursor);
        if (size < 8 || cursor + size > main.length) throw Error('Malformed MP4 fixture');
        if (main.toString('ascii', cursor + 4, cursor + 8) === 'moov') {
          settings.splitOffset = cursor + Math.floor(size / 2);
          break;
        }
        cursor += size;
      }
      if (!settings.splitOffset) throw Error('Expected moov');
      const free = Buffer.alloc(2 * MiB);
      free.writeUInt32BE(free.length);
      free.write('free', 4);
      files.main = Buffer.concat([main, free]);
    }
    generators[name] = existsSync(`${file}.generator`)
      ? readFileSync(`${file}.generator`, 'utf8').trim()
      : null;
  }
  return {
    files,
    generators,
    metadata: Object.fromEntries(
      Object.entries(files).map(([name, bytes]) => [
        name,
        { ...fixtureSpecs[name], sha256: sha(bytes), bytes: bytes.length },
      ]),
    ),
  };
}

const fixtureToken = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(
  JSON.stringify({
    user_id: '991',
    jti: 'synthetic-session',
    email: 'benchmark@example.invalid',
    name: 'Video benchmark',
    is_vault_initialized: false,
  }),
).toString('base64url')}.synthetic`;

function createOrigin(frontend, fixtures) {
  const encrypted = new Map();
  let current;
  function serveJson(response, data, code = 200) {
    response.writeHead(code, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    response.end(JSON.stringify(data));
  }

  async function serveBytes(request, response, bytes, type, maxRange, state, kind) {
    const info = {
      kind,
      start: 0,
      end: bytes.length - 1,
      status: 200,
      sent: 0,
      completed: false,
    };
    state.requests.push(info);
    const range = request.headers.range;
    if (range) {
      const parts = /^bytes=(\d*)-(\d*)$/.exec(range);
      const suffix = parts?.[1] === '' && parts[2];
      if (parts && (parts[1] || suffix)) {
        info.start = suffix ? Math.max(0, bytes.length - Number(suffix)) : Number(parts[1]);
        info.end = parts[1] && parts[2] ? Math.min(info.end, Number(parts[2])) : info.end;
      }
      if (!parts || (!parts[1] && !suffix) || info.start >= bytes.length || info.end < info.start) {
        info.status = 416;
        response.writeHead(416, { 'Content-Range': `bytes */${bytes.length}` }).end();
        return;
      }
      info.status = 206;
      info.end = Math.min(info.end, info.start + maxRange - 1);
    } else if (bytes.length > maxRange) {
      info.status = 400;
      serveJson(response, { code: 'RANGE_REQUIRED' }, 400);
      return;
    }
    const jitter = settings.jitter ? [0, 40, 170, 10, 90, 30][(state.requests.length - 1) % 6] : 0;
    info.latencyMs = state.network.latencyMs + jitter;
    await delay(info.latencyMs);
    if (response.destroyed) return;
    const headers = {
      'Content-Type': type,
      'Content-Length': info.end - info.start + 1,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    if (range) headers['Content-Range'] = `bytes ${info.start}-${info.end}/${bytes.length}`;
    response.writeHead(info.status, headers);
    response.flushHeaders();
    for (let at = info.start; at <= info.end && !response.destroyed;) {
      const next = Math.min(info.end + 1, at + 64 * 1024);
      if (
        !state.outageInjected &&
        state.bytesSent >= (state.network.outageAfterBytes ?? Infinity)
      ) {
        state.outageInjected = true;
        state.nextWrite = Math.max(performance.now(), state.nextWrite) + state.network.outageMs;
      }
      state.nextWrite =
        Math.max(performance.now(), state.nextWrite) +
        ((next - at) * 1000) / state.network.bytesPerSecond;
      await delay(Math.max(0, state.nextWrite - performance.now()));
      if (response.destroyed) return;
      await new Promise((resolve) => response.write(bytes.subarray(at, next), resolve));
      info.sent += next - at;
      state.bytesSent += next - at;
      at = next;
    }
    if (!response.destroyed) {
      response.end();
      info.completed = true;
    }
  }

  const server = http.createServer((request, response) => {
    handle(request, response).catch((error) => {
      if (response.headersSent) response.destroy(error);
      else serveJson(response, { error: error.message }, 500);
    });
  });

  async function handle(request, response) {
    const url = new URL(request.url, 'http://localhost');
    const { pathname } = url;
    if (pathname === prefix) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(
        '<!doctype html><meta charset="utf-8"><div id="app"></div><script type="module" src="/benchmarks/video-playback-browser.mjs"></script>',
      );
      return;
    }
    if (pathname === `${prefix}/source`) {
      response.writeHead(200, { 'Content-Type': 'video/mp4' });
      response.end(fixtures.main);
      return;
    }
    if (pathname.startsWith(`${prefix}/prepare/`) && request.method === 'PUT' && !current) {
      const parts = [];
      for await (const chunk of request) parts.push(chunk);
      encrypted.set(pathname.slice(`${prefix}/prepare/`.length), Buffer.concat(parts));
      response.writeHead(204).end();
      return;
    }
    if (pathname === '/backend/login') return serveJson(response, { token: fixtureToken });
    if (pathname === '/backend/api/vault/init') return serveJson(response, {});
    if (pathname === '/backend/files/991/download' && !request.headers.range) {
      return serveJson(response, {
        storage_provider: 'google_drive',
        external_file_id: 'benchmark',
        access_token: 'synthetic-oauth',
      });
    }
    if (
      current &&
      (pathname === '/backend/files/991/download' || pathname === `${prefix}/google`)
    ) {
      const limit = pathname.endsWith('/google') ? Infinity : 4 * MiB + 16;
      return serveBytes(
        request,
        response,
        encrypted.get('drive'),
        'application/octet-stream',
        limit,
        current,
        'drive',
      );
    }
    if (current && pathname.startsWith(`${prefix}/seed/`)) {
      const bytes = encrypted.get(`kasumi/${pathname.split('/').at(-1)}`);
      if (!bytes) return serveJson(response, {}, 404);
      response
        .writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'no-store',
        })
        .end(bytes);
      return;
    }
    if (current && pathname.startsWith(`${prefix}/object/`)) {
      const chunk = encrypted.get(`kasumi/${pathname.split('/').at(-1)}`);
      return serveBytes(
        request,
        response,
        chunk,
        'application/octet-stream',
        Infinity,
        current,
        'kasumi',
      );
    }
    if (current && pathname === '/backend/pubshare/items/991/content') {
      const fallback = current.scenario === 'pubshare-fallback';
      if (fallback && request.headers['sec-fetch-dest'] === 'video') {
        current.requests.push({
          kind: 'pubshare',
          status: 503,
          sent: 0,
          completed: true,
        });
        return serveJson(response, { error: 'Synthetic native media failure' }, 503);
      }
      return serveBytes(
        request,
        response,
        fallback ? fixtures.fallback : fixtures.main,
        'video/mp4',
        8 * MiB,
        current,
        'pubshare',
      );
    }
    if (pathname.startsWith('/backend/') || pathname.startsWith(`${prefix}/`)) {
      return serveJson(response, { error: 'No fixture for this request' }, 404);
    }
    const upstreamUrl = new URL(frontend);
    upstreamUrl.pathname = pathname;
    upstreamUrl.search = url.search;
    const proxy = http.get(
      upstreamUrl,
      { headers: { accept: request.headers.accept ?? '*/*' } },
      (upstream) => {
        const headers = { ...upstream.headers };
        delete headers['content-security-policy'];
        response.writeHead(upstream.statusCode, headers);
        if (pathname === '/ffmpeg-core.wasm' && current) {
          const state = current;
          upstream.on('data', (chunk) => {
            state.ffmpegWasmBytes += chunk.length;
          });
        }
        upstream.pipe(response);
      },
    );
    proxy.on('error', (error) => response.destroy(error));
    response.on('close', () => proxy.destroy());
  }

  return {
    server,
    begin(scenario, profile) {
      current = {
        scenario,
        network: profiles[profile],
        nextWrite: 0,
        requests: [],
        ffmpegWasmBytes: 0,
        bytesSent: 0,
        outageInjected: false,
      };
      return current;
    },
  };
}

function sourceHash() {
  const hash = createHash('sha256');
  const frontend = path.join(root, 'frontend');
  const paths = readdirSync(path.join(frontend, 'src'), {
    recursive: true,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(frontend, path.join(entry.parentPath, entry.name)));
  paths.push(
    'benchmarks/video-playback-browser.mjs',
    'package-lock.json',
    'vite.config.ts',
    '../tools/performance/video_playback_bench.mjs',
  );
  for (const file of paths.sort())
    hash
      .update(file)
      .update('\0')
      .update(sha(readFileSync(path.join(frontend, file))));
  return hash.digest('hex');
}

async function memory(browserCdp, pageCdp) {
  const [{ processInfo }, { metrics: performanceMetrics }] = await Promise.all([
    browserCdp.send('SystemInfo.getProcessInfo'),
    pageCdp.send('Performance.getMetrics'),
  ]);
  let rss = 0;
  for (const { id } of processInfo) {
    try {
      const status = readFileSync(`/proc/${id}/status`, 'utf8');
      rss += Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0) / 1024;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    }
  }
  if (rss === 0)
    throw new Error(
      'Cannot read Chromium RSS from /proc. Run Node and Chromium on the same Linux host.',
    );
  const heap = performanceMetrics.find(({ name }) => name === 'JSHeapUsedSize')?.value;
  if (heap === undefined) throw new Error('Chromium did not report JSHeapUsedSize.');
  return { rss, heap: heap / MiB };
}

async function openHarness(browser, origin) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 720 },
  });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    return url.origin === origin ? route.continue() : route.abort();
  });
  await context.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (
        typeof input === 'string' &&
        input.startsWith('https://www.googleapis.com/drive/v3/files/')
      ) {
        return originalFetch('/__video_bench/google', init);
      }
      return originalFetch(input, init);
    };
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => console.error(`Browser: ${error.message}`));
  await page.goto(origin + prefix);
  await page.waitForFunction(() => typeof window.mountVideoBenchmark === 'function');
  return { context, page };
}

async function runSample(browser, origin, fixture, state, scenario, profile, iteration) {
  const { context, page } = await openHarness(browser, origin);
  try {
    const sizeBytes = scenario.startsWith('drive')
      ? fixture.driveBytes
      : scenario === 'pubshare-fallback'
        ? fixture.fallbackBytes
        : fixture.mainBytes;
    await page.evaluate((data) => window.mountVideoBenchmark(data), {
      scenario,
      sizeBytes,
      driveDigest: fixture.driveDigest,
      kasumiChunkSizes: fixture.kasumiChunkSizes,
      cipherCache: settings.cipherCache,
      concurrentUpload: settings.concurrentUpload,
    });
    await page.getByRole('button', { name: 'Reproduzir vídeo' }).waitFor();
    const [browserCdp, pageCdp] = await Promise.all([
      browser.newBrowserCDPSession(),
      context.newCDPSession(page),
    ]);
    await pageCdp.send('Performance.enable');
    const initial = await memory(browserCdp, pageCdp);
    const peak = { ...initial };
    let sampling = true;
    let memorySamples = 1;
    const poll = (async () => {
      while (sampling) {
        const value = await memory(browserCdp, pageCdp);
        peak.rss = Math.max(peak.rss, value.rss);
        peak.heap = Math.max(peak.heap, value.heap);
        memorySamples += 1;
        await delay(settings.memoryIntervalMs);
      }
    })();
    let result;
    try {
      result = await page.evaluate((data) => window.measureVideoBenchmark(data), {
        ...settings,
        seekTime: scenario === 'pubshare-fallback' ? settings.fallbackSeekTime : settings.seekTime,
      });
    } finally {
      sampling = false;
      await poll;
      await browserCdp.detach();
    }
    await page.evaluate(() => window.unmountVideoBenchmark());
    if (
      scenario === 'kasumi' &&
      settings.concurrentUpload &&
      (result.measurements?.uploadError || !(result.measurements?.confirmedUploadMiB > 0))
    )
      throw Error('No concurrent upload confirmations. Discard sample.');
    if (scenario === 'kasumi' && settings.cipherCache === 'warm' && state.requests.length)
      throw Error(
        `Expected a warm cache. Discard sample. Network requests ${state.requests.length}, max lookup ${Math.max(...(result.measurements?.reads ?? []).map((read) => read.cacheMs))} ms.`,
      );
    const requests = state.requests.map((request) => ({ ...request }));
    return {
      scenario,
      profile,
      iteration,
      ...result,
      peakRssMiB: round(peak.rss),
      peakRssDeltaMiB: round(peak.rss - initial.rss),
      peakJsHeapMiB: round(peak.heap),
      peakJsHeapDeltaMiB: round(peak.heap - initial.heap),
      memorySamples,
      mediaRequests: requests.length,
      mediaMiB: round(requests.reduce((total, request) => total + request.sent, 0) / MiB),
      ffmpegWasmMiB: round(state.ffmpegWasmBytes / MiB),
      requests,
      outageInjected: state.outageInjected,
    };
  } finally {
    await context.close();
  }
}

async function run() {
  const { values } = options;
  if (!['off', 'cold', 'warm'].includes(values['cipher-cache']))
    throw Error('Unknown cache profile');
  if (values['cipher-cache'] !== 'off') settings.cipherCache = values['cipher-cache'];
  if (values.jitter) settings.jitter = true;
  if (values['concurrent-upload']) settings.concurrentUpload = true;
  const runs = Number(values.runs);
  const selectedProfiles = values.profile ?? Object.keys(profiles);
  const selectedScenarios = values.scenario ?? scenarios;
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer.');
  if (selectedProfiles.some((name) => !Object.hasOwn(profiles, name)))
    throw new Error('Unknown network profile.');
  if (selectedScenarios.some((name) => !scenarios.includes(name)))
    throw new Error('Unknown scenario.');
  const matrix = selectedProfiles.flatMap((profile) =>
    selectedScenarios
      .filter((scenario) => scenario !== 'pubshare-fallback' || profile === 'local')
      .map((scenario) => ({ scenario, profile })),
  );
  if (!matrix.length) throw new Error('No compatible scenario and profile selected.');
  const createdAt = new Date().toISOString();
  const target =
    values.out ??
    path.join(
      root,
      'tools/performance/results',
      `video-playback-${createdAt.replace(/:/g, '-')}.json`,
    );
  if (existsSync(target))
    throw new Error('Output already exists. Choose a new path to preserve the baseline.');
  const requireFrontend = createRequire(path.join(root, 'frontend/package.json'));
  const { chromium } = requireFrontend('playwright');
  const chromiumBin = process.env.NANIKA_CHROMIUM_BIN ?? chromium.executablePath();
  const launch = () =>
    chromium.launch({
      executablePath: chromiumBin,
      headless: true,
      args: browserFlags,
    });
  const frontend = new URL(values.frontend);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(frontend.hostname) ||
    frontend.protocol !== 'http:'
  ) {
    throw new Error('Use a local HTTP Vite frontend.');
  }
  const environment = {
    browser: execFileSync(chromiumBin, ['--version'], {
      encoding: 'utf8',
    }).trim(),
    browserFlags,
    node: process.version,
    architecture: os.arch(),
    kernel: os.release(),
    cpu: os.cpus()[0]?.model,
    logicalCpus: os.cpus().length,
    commit: execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim(),
    sourceSha256: sourceHash(),
  };
  const { files, generators, metadata } = createFixtures(
    values['fixture-dir'],
    values['light-fixture'],
  );
  const { server, begin } = createOrigin(frontend, files);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const samples = [];
  const snapshot = () =>
    writeJson(target, {
      schema: 1,
      createdAt,
      environment: { ...environment, fixtureGenerators: generators },
      fixtureVersion,
      fixtures: metadata,
      settings,
      profiles,
      samples,
      summary: summarize(samples),
      complete: samples.length === runs * matrix.length,
    });
  try {
    const setupBrowser = await launch();
    let fixture;
    try {
      const { page } = await openHarness(setupBrowser, origin);
      fixture = await page.evaluate(
        (split) => window.prepareVideoBenchmark(split),
        settings.splitOffset,
      );
    } finally {
      await setupBrowser.close();
    }
    fixture.mainBytes = files.main.length;
    fixture.fallbackBytes = files.fallback.length;
    for (let iteration = 1; iteration <= runs; iteration += 1) {
      for (const { scenario, profile } of matrix) {
        const browser = await launch();
        try {
          const sample = await runSample(
            browser,
            origin,
            fixture,
            begin(scenario, profile),
            scenario,
            profile,
            iteration,
          );
          samples.push(sample);
          snapshot();
          console.log(
            `${iteration} ${scenario}/${profile} ${sample.status} frame=${sample.firstFrameMs}ms stalls=${sample.rebufferMs}ms seek=${sample.seekToFrameMs}ms RSS=+${sample.peakRssDeltaMiB}MiB media=${sample.mediaMiB}MiB ${sample.error ?? ''}`,
          );
        } finally {
          await browser.close();
        }
      }
    }
  } finally {
    server.close();
  }
  console.log(target);
}

if (options.values.compare) compare(options.positionals);
else await run();
