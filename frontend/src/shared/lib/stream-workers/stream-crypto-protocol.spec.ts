import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStreamCryptoMessageHandler } from './stream-crypto-protocol';

interface PostedMessage {
  message: Record<string, any>;
  transferables: Transferable[];
}

describe('stream-crypto protocol', () => {
  function harness(
    options: {
      decrypt?: (...args: any[]) => Uint8Array;
      ready?: PromiseLike<unknown>;
    } = {},
  ): {
    handle: (data: any) => Promise<void>;
    posts: PostedMessage[];
    decrypt: ReturnType<typeof vi.fn>;
  } {
    const posts: PostedMessage[] = [];
    const decryptSpy = vi
      .fn()
      .mockImplementation(options.decrypt ?? (() => new Uint8Array([7, 8])));
    const processMessage = createStreamCryptoMessageHandler(
      (message, transferables = []) => posts.push({ message, transferables }),
      {
        ready: options.ready ?? Promise.resolve(),
        crypto_aead_xchacha20poly1305_ietf_decrypt_detached: decryptSpy,
      } as any,
    );
    const handle = (data: Record<string, unknown> & { type: string }) =>
      processMessage({ associatedData: new ArrayBuffer(44), ...data });
    return { handle, posts, decrypt: decryptSpy };
  }

  it('preserves successful decryption and plaintext transfer', async () => {
    let capturedFdk!: Uint8Array;
    let capturedChunkNonce!: Uint8Array;
    const { handle, posts, decrypt } = harness({
      decrypt: (...args: any[]) => {
        capturedChunkNonce = args[4];
        capturedFdk = args[5];
        return new Uint8Array([7, 8]);
      },
    });
    const encryptedChunk = new Uint8Array(17).buffer;
    const fdk = new Uint8Array(32).fill(0x5a).buffer;
    const baseNonce = new Uint8Array(24).fill(0x6b).buffer;

    await handle({ type: 'DECRYPT_CHUNK', encryptedChunk, fdk, baseNonce, chunkIndex: 2 });

    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(posts[0]!.message['type']).toBe('CHUNK_DECRYPTED');
    expect(posts[0]!.message['chunkIndex']).toBe(2);
    expect(posts[0]!.transferables).toEqual([posts[0]!.message['decryptedChunk']]);
    expect(new Uint8Array(fdk)).toEqual(new Uint8Array(32));
    expect(new Uint8Array(baseNonce)).toEqual(new Uint8Array(24));
    expect(capturedFdk).toEqual(new Uint8Array(32));
    expect(capturedChunkNonce).toEqual(new Uint8Array(24));
  });

  it('passes the Drive header bytes as associated data', async () => {
    const { handle, posts, decrypt } = harness();
    const header = new Uint8Array(44 + 32).fill(4);
    await handle({
      type: 'DECRYPT_CHUNK',
      encryptedChunk: new ArrayBuffer(17),
      fdk: new ArrayBuffer(32),
      baseNonce: new ArrayBuffer(24),
      associatedData: header.buffer,
      chunkIndex: 0,
    });
    expect(decrypt.mock.calls[0]?.[3]).toEqual(header);
    expect(posts[0]?.message['type']).toBe('CHUNK_DECRYPTED');
  });

  it('rejects a chunk without the complete authenticated header or oversized associated data', async () => {
    const { handle, posts, decrypt } = harness();
    await handle({
      type: 'DECRYPT_CHUNK',
      encryptedChunk: new ArrayBuffer(17),
      fdk: new ArrayBuffer(32),
      baseNonce: new ArrayBuffer(24),
      associatedData: new ArrayBuffer(43),
      chunkIndex: 0,
    });
    await handle({
      type: 'DECRYPT_CHUNK',
      encryptedChunk: new ArrayBuffer(17),
      fdk: new ArrayBuffer(32),
      baseNonce: new ArrayBuffer(24),
      associatedData: new ArrayBuffer(44 + 16 * 1024 + 1),
      chunkIndex: 1,
    });
    expect(decrypt).not.toHaveBeenCalled();
    expect(posts[0]?.message).toMatchObject({
      type: 'ERROR',
      message: 'Invalid associated data length.',
    });
    expect(posts[1]?.message).toMatchObject({
      type: 'ERROR',
      message: 'Invalid associated data length.',
    });
  });

  it('preserves authentication error responses', async () => {
    let capturedFdk!: Uint8Array;
    let capturedChunkNonce!: Uint8Array;
    const { handle, posts } = harness({
      decrypt: (...args: any[]) => {
        capturedChunkNonce = args[4];
        capturedFdk = args[5];
        throw new Error('authentication failure');
      },
    });
    const fdk = new Uint8Array(32).fill(0x5a).buffer;
    const baseNonce = new Uint8Array(24).fill(0x6b).buffer;

    await handle({
      type: 'DECRYPT_CHUNK',
      encryptedChunk: new Uint8Array(17).buffer,
      fdk,
      baseNonce,
      chunkIndex: 3,
    });

    expect(posts).toEqual([
      {
        message: { type: 'ERROR', chunkIndex: 3, message: 'authentication failure' },
        transferables: [],
      },
    ]);
    expect(new Uint8Array(fdk)).toEqual(new Uint8Array(32));
    expect(new Uint8Array(baseNonce)).toEqual(new Uint8Array(24));
    expect(capturedFdk).toEqual(new Uint8Array(32));
    expect(capturedChunkNonce).toEqual(new Uint8Array(24));
  });

  it('preserves short-chunk validation and ignores non-decrypt messages', async () => {
    const { handle, posts, decrypt } = harness();
    const fdk = new Uint8Array(32).fill(0x5a).buffer;
    const baseNonce = new Uint8Array(24).fill(0x6b).buffer;

    await handle({ type: 'INIT', logsEnabled: false });
    await handle({ type: 'OTHER' });
    await handle({
      type: 'DECRYPT_CHUNK',
      encryptedChunk: new Uint8Array(15).buffer,
      fdk,
      baseNonce,
      chunkIndex: 4,
    });

    expect(decrypt).not.toHaveBeenCalled();
    expect(posts).toEqual([
      {
        message: {
          type: 'ERROR',
          chunkIndex: 4,
          message: 'Chunk 4 is too small to contain a MAC tag.',
        },
        transferables: [],
      },
    ]);
    expect(new Uint8Array(fdk)).toEqual(new Uint8Array(32));
    expect(new Uint8Array(baseNonce)).toEqual(new Uint8Array(24));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs received messages when enabled and awaits Sodium only once', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { handle, posts, decrypt } = harness();
    const fdk = new Uint8Array(32).fill(0x11).buffer;
    const baseNonce = new Uint8Array(24).fill(0x22).buffer;

    await handle({ type: 'INIT', logsEnabled: true });
    await handle({
      type: 'DECRYPT_CHUNK',
      encryptedChunk: new Uint8Array(16).buffer,
      fdk,
      baseNonce,
      chunkIndex: 0x0102,
    });
    await handle({
      type: 'DECRYPT_CHUNK',
      encryptedChunk: new Uint8Array(16).buffer,
      fdk,
      baseNonce,
      chunkIndex: 0,
    });

    expect(decrypt).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(
      '[CryptoWorker] Received message:',
      'DECRYPT_CHUNK',
      'chunkIndex:',
      0x0102,
    );
    expect(posts.filter(({ message }) => message['type'] === 'CHUNK_DECRYPTED')).toHaveLength(2);
  });

  it('derives each chunk nonce from the base nonce and chunk index', async () => {
    let capturedNonce!: Uint8Array;
    const { handle } = harness({
      decrypt: (...args: any[]) => {
        capturedNonce = args[4].slice();
        return new Uint8Array([1]);
      },
    });
    const baseNonce = new Uint8Array(24).fill(0xff).buffer;

    await handle({
      type: 'DECRYPT_CHUNK',
      encryptedChunk: new Uint8Array(17).buffer,
      fdk: new Uint8Array(32).buffer,
      baseNonce,
      chunkIndex: 0x0102,
    });

    const expected = new Uint8Array(24).fill(0xff);
    expected[23] = (expected[23] ?? 0) ^ 0x02;
    expected[22] = (expected[22] ?? 0) ^ 0x01;
    expect(capturedNonce).toEqual(expected);
  });

  it('falls back to a sanitized message when the thrown value has none', async () => {
    const { handle, posts } = harness({
      decrypt: () => {
        throw {};
      },
    });

    await handle({
      type: 'DECRYPT_CHUNK',
      encryptedChunk: new Uint8Array(17).buffer,
      fdk: new Uint8Array(32).buffer,
      baseNonce: new Uint8Array(24).buffer,
      chunkIndex: 6,
    });

    expect(posts).toEqual([
      {
        message: { type: 'ERROR', chunkIndex: 6, message: 'Unknown decryption error.' },
        transferables: [],
      },
    ]);
  });

  it('wipes transferred key material when Sodium initialization fails', async () => {
    const fdk = new Uint8Array(32).fill(0x5a).buffer;
    const baseNonce = new Uint8Array(24).fill(0x6b).buffer;
    const { handle, posts, decrypt } = harness({
      ready: Promise.reject(new Error('sodium init failed')),
    });

    await handle({
      type: 'DECRYPT_CHUNK',
      encryptedChunk: new Uint8Array(17).buffer,
      fdk,
      baseNonce,
      chunkIndex: 5,
    });

    expect(decrypt).not.toHaveBeenCalled();
    expect(posts).toEqual([
      {
        message: { type: 'ERROR', chunkIndex: 5, message: 'sodium init failed' },
        transferables: [],
      },
    ]);
    expect(new Uint8Array(fdk)).toEqual(new Uint8Array(32));
    expect(new Uint8Array(baseNonce)).toEqual(new Uint8Array(24));
  });
});
