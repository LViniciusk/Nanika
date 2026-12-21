// Run through run.sh. Keep the metrics independent of names, payloads and credentials.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as wait } from 'node:timers/promises';

const { chromium } = createRequire(new URL('../../../frontend/package.json', import.meta.url))(
  '@playwright/test',
);
const [duration, out, temp, network, db, api, web] = process.argv.slice(2);
const seconds = Number(duration);
function check(ok, label) {
  if (!ok) throw new Error(label);
}
const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const sql = (query, admin = false) =>
  docker(
    'exec',
    db,
    'psql',
    '-XqAt',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    'postgres',
    '-d',
    admin ? 'postgres' : 'nanika_e2e_mixed',
    '-c',
    query,
  );
function validate() {
  check(
    [network, db, api, web].every((id) => /^[a-f0-9]{64}$/.test(id)),
    'lab-identifiers',
  );
  const info = JSON.parse(docker('network', 'inspect', network))[0];
  check(
    info.Internal &&
      /^nanika-mixed-[a-f0-9]{16}$/.test(info.Name) &&
      Object.keys(info.Containers).length === 3 &&
      [db, api, web].every((id) => info.Containers[id]),
    'lab-network',
  );
  check(sql('select current_database()') === 'nanika_e2e_mixed', 'lab-database');
  return (id) => 'http://' + info.Containers[id].IPv4Address.split('/')[0];
}
const durations = {},
  totals = {},
  samples = [];
const count = (key) => {
  totals[key] = (totals[key] ?? 0) + 1;
};
const record = (key, ms) => (durations[key] ??= []).push(ms);
const round = (n) => Math.round(n * 100) / 100;
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const q = (p) => round(sorted[Math.ceil(sorted.length * p) - 1]);
  return { n: sorted.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: q(1) };
}
let base, browser, jwt;
const block = 4194304;
const file = (name) => readFileSync(temp + '/' + name);
async function request(key, path, options = {}, status = 200) {
  const t = performance.now();
  const res = await fetch(base + path, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
  });
  const body = Buffer.from(await res.arrayBuffer());
  check(res.status === status, key + '-http-' + res.status);
  record(key, performance.now() - t);
  return status === 206
    ? body
    : body.length && res.headers.get('Content-Type')?.includes('json')
      ? JSON.parse(body)
      : null;
}
const post = (data, headers = {}) => ({
  method: 'POST',
  headers: { ...headers, 'Content-Type': 'application/json' },
  body: JSON.stringify(data),
});
async function reserve(bytes, video = false) {
  const item = await request(
    'reserve',
    '/pubshare/uploads',
    post({
      name: randomBytes(10).toString('hex') + (video ? '.mp4' : '.bin'),
      mime_type: video ? 'video/mp4' : 'application/octet-stream',
      size_bytes: bytes,
    }),
    201,
  );
  check(
    item.chunk_size === block && Number.isSafeInteger(item.id) && item.upload_token,
    'pubshare-contract',
  );
  return {
    ...item,
    url: '/pubshare/uploads/' + item.id,
    headers: { 'X-Pubshare-Upload-Token': item.upload_token },
  };
}
const put = (item, index, body) =>
  request('pubBlock', item.url + '/chunks/' + index, {
    method: 'PUT',
    headers: item.headers,
    body,
  });
const finish = (item) =>
  request('complete', item.url + '/complete', { method: 'POST', headers: item.headers });
const remove = (item) => request('remove', '/pubshare/items/' + item.id, { method: 'DELETE' });
const cancel = (item) => request('cancel', item.url, { method: 'DELETE', headers: item.headers });
async function verify(path, data, offset, headers = {}) {
  const range = await request(
    'range',
    path,
    { headers: { ...headers, Range: 'bytes=' + offset + '-' + (data.length - 1) } },
    206,
  );
  check(range.equals(data.subarray(offset)), 'content-mismatch');
  count('verifiedRanges');
}
async function pubCycle(i) {
  const data = randomBytes((i % 24 === 0 ? block : 0) + 98304);
  const item = await reserve(data.length);
  const first = data.subarray(0, block);
  await put(item, 0, first);
  if (i % 6 === 0) {
    await put(item, 0, first);
    count('duplicateReceipts');
  }
  if (i % 4 === 1) {
    await cancel(item);
    return;
  }
  if (data.length > block) await put(item, 1, data.subarray(block));
  await finish(item);
  await verify('/pubshare/items/' + item.id + '/content', data, Math.max(0, data.length - 131072));
  await remove(item);
  count('pubCompleted');
}
async function driveCycle(i) {
  const headers = { Authorization: 'Bearer ' + jwt };
  const pending = i % 5 === 1,
    data = randomBytes(65536);
  const { file_id: id } = await request(
    'driveInit',
    '/files',
    post(
      {
        folder_id: null,
        encrypted_name: 'ciphertext',
        name_hash: randomBytes(32).toString('base64url'),
        encrypted_fdk: 'fixture',
        total_chunks: pending ? 2 : 1,
        size_bytes: data.length + (pending ? block : 0),
      },
      headers,
    ),
    201,
  );
  const path = '/files/' + id;
  await request('driveBlock', path + '/chunks', {
    method: 'POST',
    headers: { ...headers, 'X-Chunk-Index': pending ? '1' : '0' },
    body: data,
  });
  if (pending) {
    await request('driveCancel', path + '/pending-upload', { method: 'DELETE', headers }, 204);
    return;
  }
  await verify(path + '/download', data, 0, headers);
  await request('trash', path, { method: 'DELETE', headers });
  await request('purge', '/trash' + path, { method: 'DELETE', headers });
  count('driveCompleted');
}
async function outage() {
  const data = randomBytes(65536);
  const item = await reserve(data.length);
  await put(item, 0, data);
  validate();
  try {
    sql('ALTER DATABASE nanika_e2e_mixed ALLOW_CONNECTIONS false', true);
    sql(
      "select pg_terminate_backend(pid) from pg_stat_activity where datname='nanika_e2e_mixed'",
      true,
    );
    for (let i = 0; i < 3; i++) {
      const response = await fetch(base + '/pubshare/config', {
        signal: AbortSignal.timeout(6000),
      });
      await response.arrayBuffer();
      check([500, 503].includes(response.status), 'outage-not-observed');
      count('expectedFailures');
      await wait(600);
    }
  } finally {
    sql('ALTER DATABASE nanika_e2e_mixed ALLOW_CONNECTIONS true', true);
  }
  const t = performance.now();
  let consecutive = 0;
  while (consecutive < 6 && performance.now() - t < 20000) {
    const res = await fetch(base + '/pubshare/config', { signal: AbortSignal.timeout(5000) });
    await res.arrayBuffer();
    if (res.ok) consecutive++;
    else {
      consecutive = 0;
      count('recovering');
      await wait(150);
    }
  }
  check(consecutive === 6, 'reconnect');
  record('recovery', performance.now() - t);
  await put(item, 0, data);
  await finish(item);
  await verify('/pubshare/items/' + item.id + '/content', data, 0);
  await remove(item);
  count('outages');
}
async function replay(page, url) {
  const begin = performance.now();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 10000 });
  const video = page.locator('video').first();
  const start = page.getByRole('button', { name: 'Reproduzir vídeo', exact: true });
  await Promise.race([
    video.waitFor({ state: 'attached', timeout: 9000 }),
    start.waitFor({ timeout: 9000 }),
  ]);
  if (await start.isVisible()) await start.click({ timeout: 3000 });
  await video.waitFor({ state: 'attached', timeout: 7000 });
  const result = await video.evaluate(async (v) => {
    const frame = () =>
      new Promise((resolve) => v.requestVideoFrameCallback(() => resolve(performance.now())));
    let stalls = 0,
      seeking = false;
    v.muted = true;
    const t = performance.now();
    return Promise.race([
      (async () => {
        await v.play();
        await frame();
        const first = performance.now();
        v.addEventListener('waiting', () => {
          if (!seeking) stalls++;
        });
        await new Promise((r) => setTimeout(r, 1100));
        const before = v.currentTime;
        seeking = true;
        const at = performance.now();
        const ready = new Promise((r) => v.addEventListener('seeked', r, { once: true }));
        v.currentTime = v.duration * 0.78;
        await ready;
        await frame();
        const seek = performance.now() - at;
        seeking = false;
        const resumed = v.currentTime;
        await new Promise((r) => setTimeout(r, 700));
        const ok = before > 0.4 && v.currentTime > resumed + 0.2 && v.videoWidth > 0;
        v.pause();
        return { ok, seek, stalls, first: first - t, elapsed: performance.now() - t };
      })(),
      new Promise((resolve) => setTimeout(() => resolve({ ok: false }), 10000)),
    ]);
  });
  check(result.ok, 'video-playback');
  record('openToFrame', performance.now() - begin - result.elapsed + result.first);
  record('seek', result.seek);
  totals.stalls = (totals.stalls ?? 0) + result.stalls;
  count('plays');
}

async function sample(t, cdp, expected) {
  const summary = JSON.parse(
    sql(`SELECT json_build_object(
    'pub', (SELECT coalesce(sum(size_bytes),0) FROM pubshare_items),
    'charged',(SELECT used_bytes FROM pubshare_settings WHERE id=1),
    'drive',(SELECT count(*) FROM files),
    'driveUsed',(SELECT coalesce(sum(used_storage_bytes),0) FROM users),
    'fileCount',(SELECT coalesce(sum(file_count),0) FROM users),
    'queue',(SELECT count(*) FROM pubshare_pending_deletes)+(SELECT count(*) FROM pending_local_deletions),
    'rows',(SELECT coalesce(json_agg(json_build_array(id,size_bytes,uploaded_chunks)), '[]') FROM pubshare_items))`),
  );
  check(
    summary.pub === summary.charged && !summary.drive && !summary.driveUsed && !summary.fileCount,
    'accounting',
  );
  const allowed = new Map();
  for (const [id, size, n] of summary.rows) {
    check(expected.has(id), 'unexpected-reservation');
    for (let i = 0; i < n; i++)
      allowed.set('pubshare/' + id + '/' + i + '.enc', Math.min(block, size - i * block) + 40);
  }
  const report = docker(
    'exec',
    api,
    'sh',
    '-ec',
    `awk '/^VmRSS:/{print $2}' /proc/1/status; ls /proc/1/fd|wc -l; find /app/nanika_storage -type f -printf '%P %s\\n'`,
  );
  const [rss, fd, ...files] = report.split('\n');
  let orphanBytes = 0,
    temporary = 0;
  for (const line of files) {
    const [name, length] = line.split(' ');
    if (name === '.nanika-writers') continue;
    if (name.includes('.staging/')) temporary++;
    if (!allowed.has(name)) orphanBytes += Number(length);
    else {
      check(allowed.get(name) === Number(length), 'length-mismatch');
      allowed.delete(name);
    }
  }
  const response = await fetch(base + '/metrics', {
    headers: { Authorization: 'Bearer ' + file('metrics').toString().trim() },
    signal: AbortSignal.timeout(4000),
  });
  const free = Number((await response.text()).match(/^nanika_postgres_pool_available (\d+)/m)?.[1]);
  check(Number.isInteger(free) && free <= 3, 'pool-metrics');
  const heap = await cdp.send('Runtime.getHeapUsage');
  const row = {
    second: round(t),
    rssKiB: Number(rss),
    fds: Number(fd),
    heapBytes: heap.usedSize,
    busy: 3 - free,
    queued: summary.queue,
    temporary,
    orphanBytes,
    missing: allowed.size,
    reservations: summary.rows.length,
  };
  samples.push(row);
  appendFileSync(out + '/samples.jsonl', JSON.stringify(row) + '\n');
  return row;
}
async function main() {
  const address = validate();
  base = address(api) + ':8080';
  const login = await request('login', '/login', post(JSON.parse(file('user'))));
  jwt = login.token;
  check(jwt, 'fixture-login');
  const media = file('media.mp4');
  check(media.length > block && media.length < 2 * block, 'video-size');
  const video = await reserve(media.length, true);
  await put(video, 0, media.subarray(0, block));
  await put(video, 1, media.subarray(block));
  await finish(video);
  await verify('/pubshare/items/' + video.id + '/content', media, block - 4096);
  browser = await chromium.launch({
    args: [
      '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ' + new URL(address(web)).hostname,
    ],
  });
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  const url = address(web) + '/pubshare/' + video.public_id;
  const expected = new Set([video.id]);
  const idle = await reserve(65536);
  await put(idle, 0, randomBytes(65536));
  expected.add(idle.id);
  // The five-minute run tests the server janitor. Long runs also cross two real hours.
  const natural = seconds >= 7800;
  if (!natural)
    sql("UPDATE pubshare_items SET updated_at=now()-interval '3 hours' WHERE id=" + idle.id);
  const start = performance.now();
  const elapsed = () => (performance.now() - start) / 1000;
  let nextFault = Math.min(90, seconds / 3),
    nextSample = 0;
  let expired = false;
  for (let i = 0; elapsed() < seconds; i++) {
    const begin = elapsed();
    if (begin >= nextFault && begin + 5 < seconds) {
      await outage();
      nextFault += 3600;
    }
    const tasks = [pubCycle(i), driveCycle(i * 2), driveCycle(i * 2 + 1)];
    if (i % 3 === 0) tasks.push(replay(page, url));
    await Promise.all(tasks);
    count('cycles');
    if (begin >= nextSample) {
      const row = await sample(elapsed(), cdp, expected);
      if (!expired && row.reservations === 1) {
        check(!natural || elapsed() >= 7195, 'early-expiry');
        expired = true;
        expected.delete(idle.id);
      }
      if (natural && elapsed() > 7650) check(expired, 'expiry-deadline');
      nextSample += 15;
    }
    await wait(Math.max(0, Math.min(begin + 5, seconds) - elapsed()) * 1000);
  }
  const actual = elapsed();
  if (!expired) expired = sql('SELECT count(*) FROM pubshare_items WHERE id=' + idle.id) === '0';
  if (!expired && seconds < 300) await cancel(idle);
  await remove(video);
  const end = await sample(elapsed(), cdp, new Set());
  const passed = Boolean(
    actual >= seconds &&
    totals.outages &&
    totals.plays &&
    totals.driveCompleted &&
    totals.pubCompleted &&
    durations.cancel &&
    durations.driveCancel &&
    (seconds < 300 || expired) &&
    !end.busy &&
    !end.queued &&
    !end.orphanBytes &&
    !end.missing &&
    !end.temporary &&
    !end.reservations &&
    !totals.stalls,
  );
  const metrics = Object.fromEntries(
    Object.entries(durations).map(([key, values]) => [key, stats(values)]),
  );
  const resources = Object.fromEntries(
    Object.keys(end)
      .filter((k) => k !== 'second')
      .map((k) => [k, stats(samples.map((s) => s[k]))]),
  );
  const result = {
    passed,
    requested: seconds,
    elapsed: round(actual),
    natural,
    expired,
    totals,
    metrics,
    resources,
    end,
  };
  writeFileSync(out + '/result.json', JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ passed, seconds, expired, totals, end }));
  if (!passed) process.exitCode = 1;
}
try {
  await main();
} catch (error) {
  const code = /^[a-zA-Z0-9-]+$/.test(error.message)
    ? error.message
    : (error.message.match(/net::ERR_[A-Z_]+/)?.[0] ?? error.name);
  const at = error.stack?.match(/run\.mjs:(\d+)/)?.[1];
  console.error('Mixed lab stopped', code, at ?? '', JSON.stringify(totals));
  process.exitCode = 1;
} finally {
  await browser?.close();
}
