/// <reference lib="webworker" />
import type { MetadataRequest, MetadataResult } from './metadata-pool';
import { decryptName } from './kasumi-crypto';
import { normalizeSearchText, driveNameKey } from '../utils/search-text';
import { warmUpSodium } from './sodium';

warmUpSodium();

addEventListener('message', async (event: MessageEvent<MetadataRequest>) => {
  const { key, names } = event.data;
  const result: MetadataResult = [];
  try {
    for (const ciphertext of names) {
      try {
        const name = await decryptName(ciphertext, key);
        result.push({ name, normalized: normalizeSearchText(name), key: driveNameKey(name) });
      } catch {
        result.push(null);
      }
    }
  } finally {
    key.fill(0);
  }
  postMessage(result);
});
