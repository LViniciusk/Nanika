import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const distDir = fileURLToPath(new URL('../dist', import.meta.url));
const indexHtmlPath = path.join(distDir, 'index.html');

const MAX_INITIAL_JS_GZIP_BYTES = 110 * 1024;
const MAX_INITIAL_CSS_GZIP_BYTES = 20 * 1024;
const MAX_INITIAL_TOTAL_RAW_BYTES = 350 * 1024;
const FORBIDDEN_EAGER_CHUNKS = ['vendor-crypto', 'ffmpeg', 'pdf.worker', 'stream-transmux'];

if (!fs.existsSync(indexHtmlPath)) {
  console.error(`[verify-bundle-budget] dist index.html not found: ${indexHtmlPath}`);
  process.exit(1);
}

const html = fs.readFileSync(indexHtmlPath, 'utf8');
const assetPaths = new Set();

for (const match of html.matchAll(/<script\b[^>]*\bsrc="(\/assets\/[^"]+)"[^>]*>/gi)) {
  assetPaths.add(match[1]);
}
for (const match of html.matchAll(
  /<link\b[^>]*\brel="(?:modulepreload|stylesheet)"[^>]*\bhref="(\/assets\/[^"]+)"[^>]*>/gi,
)) {
  assetPaths.add(match[1]);
}

if (assetPaths.size === 0) {
  console.error('[verify-bundle-budget] No initial /assets/* entries found in dist/index.html.');
  process.exit(1);
}

const violations = [];
let totalRawBytes = 0;
let jsGzipBytes = 0;
let cssGzipBytes = 0;
const entries = [];

for (const webPath of [...assetPaths].sort()) {
  const relPath = webPath.replace(/^\/+/, '');
  const diskPath = path.join(distDir, relPath);
  if (!fs.existsSync(diskPath)) {
    violations.push(`Missing referenced initial asset: ${webPath}`);
    continue;
  }

  for (const forbidden of FORBIDDEN_EAGER_CHUNKS) {
    if (relPath.includes(forbidden)) {
      violations.push(
        `Heavy lazy module leaked into initial entry payload: ${webPath} (${forbidden})`,
      );
    }
  }

  const content = fs.readFileSync(diskPath);
  const rawBytes = content.length;
  const gzipBytes = zlib.gzipSync(content, { level: 9 }).length;
  totalRawBytes += rawBytes;

  if (relPath.endsWith('.js') || relPath.endsWith('.mjs')) {
    jsGzipBytes += gzipBytes;
  } else if (relPath.endsWith('.css')) {
    cssGzipBytes += gzipBytes;
  }

  entries.push({ webPath, rawBytes, gzipBytes });
}

const fmtKiB = (bytes) => `${(bytes / 1024).toFixed(1)} KiB`;

console.log('[verify-bundle-budget] Initial entry assets:');
for (const entry of entries) {
  console.log(
    `  - ${entry.webPath}: ${fmtKiB(entry.rawBytes)} raw (${fmtKiB(entry.gzipBytes)} gzip)`,
  );
}
console.log(
  `[verify-bundle-budget] Totals: raw=${fmtKiB(totalRawBytes)} (max ${fmtKiB(MAX_INITIAL_TOTAL_RAW_BYTES)}), js_gzip=${fmtKiB(jsGzipBytes)} (max ${fmtKiB(MAX_INITIAL_JS_GZIP_BYTES)}), css_gzip=${fmtKiB(cssGzipBytes)} (max ${fmtKiB(MAX_INITIAL_CSS_GZIP_BYTES)})`,
);

if (jsGzipBytes > MAX_INITIAL_JS_GZIP_BYTES) {
  violations.push(
    `Initial JS gzip size ${fmtKiB(jsGzipBytes)} exceeds budget ${fmtKiB(MAX_INITIAL_JS_GZIP_BYTES)}.`,
  );
}
if (cssGzipBytes > MAX_INITIAL_CSS_GZIP_BYTES) {
  violations.push(
    `Initial CSS gzip size ${fmtKiB(cssGzipBytes)} exceeds budget ${fmtKiB(MAX_INITIAL_CSS_GZIP_BYTES)}.`,
  );
}
if (totalRawBytes > MAX_INITIAL_TOTAL_RAW_BYTES) {
  violations.push(
    `Initial total raw size ${fmtKiB(totalRawBytes)} exceeds budget ${fmtKiB(MAX_INITIAL_TOTAL_RAW_BYTES)}.`,
  );
}

if (violations.length > 0) {
  console.error('[verify-bundle-budget] Budget check failed:');
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log('[verify-bundle-budget] OK: initial bundle within budget.');
