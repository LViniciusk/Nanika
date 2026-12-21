import { describe, expect, it } from 'vitest';
import { readMediaBlob } from './bounded-media-response';

describe('readMediaBlob', () => {
  it('accepts a matching range and tolerates Content-Range hidden by CORS', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const range = { start: 4, end: 6 };
    const exposed = new Response(bytes, {
      status: 206,
      headers: { 'Content-Range': 'bytes 4-6/12', 'Content-Length': '3' },
    });
    await expect(readMediaBlob(exposed, 3, range)).resolves.toHaveProperty('size', 3);
    await expect(
      readMediaBlob(new Response(bytes, { status: 206 }), 3, range),
    ).resolves.toHaveProperty('size', 3);
  });

  it('rejects a full response or a partial response with the wrong offset', async () => {
    const range = { start: 4, end: 6 };
    const bytes = new Uint8Array([1, 2, 3]);
    const wrongRange = new Response(bytes, {
      status: 206,
      headers: { 'Content-Range': 'bytes 0-2/12' },
    });
    await expect(readMediaBlob(new Response(bytes), 3, range)).rejects.toHaveProperty(
      'status',
      200,
    );
    const wrongSize = new Response(bytes, {
      status: 206,
      headers: { 'Content-Range': 'bytes 4-6/13' },
    });
    await expect(readMediaBlob(wrongSize, 3, { ...range, total: 12 })).rejects.toHaveProperty(
      'status',
      206,
    );
    await expect(readMediaBlob(wrongRange, 3, range)).rejects.toHaveProperty('status', 206);
  });

  it('stops reading a body beyond its byte budget and rejects premature EOF', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4));
      },
    });
    await expect(readMediaBlob(new Response(stream), 3)).rejects.toThrow('excede');
    await expect(readMediaBlob(new Response(new Uint8Array(2)), 3)).rejects.toThrow('incompleta');
  });
});
