// Historical control only. Never use this digest to create or resume an upload.
import sodium from 'libsodium-wrappers-sumo';

export async function driveFileDigest(file: File) {
  await sodium.ready;
  const state = sodium.crypto_generichash_init(null, 32);
  const stride = 4 * 1024 * 1024;
  for (let at = 0; at < file.size; at += stride) {
    const bytes = new Uint8Array(await file.slice(at, at + stride).arrayBuffer());
    try {
      sodium.crypto_generichash_update(state, bytes);
    } finally {
      bytes.fill(0);
    }
  }
  return btoa(String.fromCharCode(...sodium.crypto_generichash_final(state, 32)));
}
