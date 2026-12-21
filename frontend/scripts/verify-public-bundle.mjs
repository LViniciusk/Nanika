import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const assetsDir = fileURLToPath(new URL('../dist/assets', import.meta.url));
const FORBIDDEN_PUBLIC_MARKERS = [
  'drive.readonly',
  'kasumi-bridge',
  'entities/kasumi',
  'deployment-manifest.self-hosted',
  'KasumiVaultPage',
];

if (!fs.existsSync(assetsDir)) {
  console.error(`[verify-public-bundle] dist assets directory not found: ${assetsDir}`);
  process.exit(1);
}

const jsFiles = fs.readdirSync(assetsDir).filter((name) => name.endsWith('.js'));
if (jsFiles.length === 0) {
  console.error(`[verify-public-bundle] no JS assets found in ${assetsDir}`);
  process.exit(1);
}

const violations = [];
for (const file of jsFiles) {
  const content = fs.readFileSync(path.join(assetsDir, file), 'utf8');
  for (const marker of FORBIDDEN_PUBLIC_MARKERS) {
    if (content.includes(marker)) {
      violations.push({ file, marker });
    }
  }
}

if (violations.length > 0) {
  console.error('[verify-public-bundle] Self-hosted code/scopes leaked into public bundle:');
  for (const v of violations) {
    console.error(`  - ${v.file}: contains "${v.marker}"`);
  }
  process.exit(1);
}

console.log(
  `[verify-public-bundle] OK: verified ${jsFiles.length} JS bundle files contain zero self-hosted markers.`,
);
