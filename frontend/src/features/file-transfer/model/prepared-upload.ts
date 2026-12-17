import { encryptFileParts } from '@/shared/crypto/kasumi-crypto';

// NANI authenticates the wrapped digest in every chunk. Once it is known, prepare
// just the prefix and first sealed chunk while POST /files is in flight.
export function prepareUpload(...args: Parameters<typeof encryptFileParts>) {
  const source = encryptFileParts(...args);
  const pending = [source.next(), source.next()];
  // A request failure may close the source before the transport starts reading.
  for (const step of pending) step.catch(() => undefined);
  async function* parts() {
    try {
      while (pending.length) {
        const step = await pending.shift()!;
        if (step.done) return;
        yield step.value;
      }
      yield* source;
    } finally {
      await source.return(undefined);
    }
  }
  return {
    parts: parts(),
    close: async () => {
      pending.length = 0;
      await source.return(undefined);
    },
  };
}
