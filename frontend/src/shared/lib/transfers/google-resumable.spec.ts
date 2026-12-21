import { afterEach, describe, expect, it, vi } from 'vitest';
import { putGoogleRange, readGoogleReceipt } from './google-resumable';

const session =
  'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=fixture';
const override = { 'X-HTTP-Status-Code-Override': '308' };
const range = { Range: 'bytes=0-4' };

describe('Google resumable receipts in browsers that reject HTTP 308', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('requests the override on both data and status PUTs without enabling redirects', async () => {
    const send = vi.fn().mockResolvedValue(new Response());
    vi.stubGlobal('fetch', send);
    const signal = new AbortController().signal;
    await putGoogleRange(session, 'fixture', 'bytes 0-4/10', new Blob(['abcde']), signal);
    await putGoogleRange(session, 'fixture', 'bytes */10', undefined, signal);
    expect(send).toHaveBeenCalledTimes(2);
    for (const [url, options] of send.mock.calls) {
      expect(url).toBe(session);
      expect(options).toMatchObject({
        method: 'PUT',
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: { Authorization: 'Bearer fixture', 'X-GUploader-No-308': 'yes' },
        signal,
      });
    }
    expect(send.mock.calls[1]![1].body).toBeUndefined();
    expect(send.mock.calls[1]![1].headers['Content-Range']).toBe('bytes */10');
    expect(() =>
      putGoogleRange(
        'https://example.invalid/upload/drive/',
        'fixture',
        'bytes */10',
        undefined,
        signal,
      ),
    ).toThrow();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([
    [308, range],
    [200, { ...range, ...override }],
    [200, range],
  ] as const)(
    'continues at the acknowledged offset for HTTP %i, including filtered CORS',
    async (status, headers) => {
      const response = new Response(null, { status, headers });
      expect(await readGoogleReceipt(response, 10)).toEqual({ kind: 'incomplete', offset: 5 });
    },
  );

  it('does not treat an override as a completed object even when a body is present', async () => {
    const response = Response.json({ id: 'ignored' }, { headers: override });
    expect(await readGoogleReceipt(response, 10)).toEqual({ kind: 'incomplete', offset: 0 });
  });

  it.each(['invalid', 'bytes=1-4', 'bytes=0-10', 'bytes=0-99999999999999999999'])(
    'rejects a malformed or out-of-bounds prefix %s',
    async (value) => {
      await expect(
        readGoogleReceipt(new Response(null, { headers: { ...override, Range: value } }), 10),
      ).rejects.toThrow('Range');
    },
  );

  it('requires an ID before finalization and rejects a redirected reply', async () => {
    await expect(readGoogleReceipt(new Response(null), 10)).rejects.toThrow('ID');
    const response = Response.json({ id: 'object' }, { status: 201 });
    Object.defineProperty(response, 'redirected', { value: true });
    await expect(readGoogleReceipt(response, 10)).rejects.toThrow(/redirect/);
    await expect(readGoogleReceipt(Response.json({ id: 'object' }), 10)).resolves.toEqual({
      kind: 'completed',
      externalFileId: 'object',
    });
  });
});
