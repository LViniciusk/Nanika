import sodium from 'libsodium-wrappers-sumo';

export async function initializeSodium() {
  await sodium.ready;
  const SodiumCtor = sodium.randombytes_buf(0).constructor as typeof Uint8Array;

  // The wrapper checks the Uint8Array constructor. Only allocate when crossing
  // realms, e.g. tests with jsdom. Callers wipe temporary key copies in finally.
  function prepareBufferForSodium(input: Uint8Array) {
    if (input.constructor === SodiumCtor) return input;
    const copy = new SodiumCtor(input.length);
    copy.set(input);
    return copy;
  }
  function prepareKeyForSodium(key: Uint8Array) {
    const buffer = prepareBufferForSodium(key);
    return { buffer, isCopy: buffer !== key };
  }
  return { sodium, SodiumCtor, prepareBufferForSodium, prepareKeyForSodium };
}
