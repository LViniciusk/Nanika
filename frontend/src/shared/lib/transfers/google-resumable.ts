import { isValidGoogleUploadSessionUrl } from '@/shared/utils/safe-media';

export function putGoogleRange(
  url: string,
  token: string,
  range: string,
  body: Blob | undefined,
  signal: AbortSignal,
) {
  if (!isValidGoogleUploadSessionUrl(url)) throw new Error('Google session response invalid');
  return fetch(url, {
    method: 'PUT',
    redirect: 'error',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal,
    headers: {
      Authorization: 'Bearer ' + token,
      ...(body ? { 'Content-Type': 'application/octet-stream' } : {}),
      'Content-Range': range,
      // Like google-api-go-client: Firefox rejects HTTP 308 with redirect:error,
      // even when Google's acknowledgement has no Location. Keep real redirects blocked.
      'X-GUploader-No-308': 'yes',
    },
    body,
  });
}

export type GoogleReceipt =
  { kind: 'incomplete'; offset: number } | { kind: 'completed'; externalFileId: string };

export async function readGoogleReceipt(response: Response, total: number): Promise<GoogleReceipt> {
  if (response.redirected) throw new Error('Google upload redirected to untrusted URL');
  const { status, headers } = response;
  if (status !== 308 && status !== 200 && status !== 201) {
    throw new Error('Google resumable upload failed with status ' + status);
  }
  const range = headers?.get('Range');
  const incomplete =
    status === 308 || (status === 200 && headers?.get('X-HTTP-Status-Code-Override') === '308');
  if (!incomplete) {
    const body: unknown = await response.json().catch(() => null);
    if (
      typeof body === 'object' &&
      body !== null &&
      'id' in body &&
      typeof body.id === 'string' &&
      body.id
    ) {
      return { kind: 'completed', externalFileId: body.id };
    }
    // CORS may expose Range but hide the override. Only an explicit,
    // validated prefix can advance the upload. A 200 alone never completes it.
    if (status !== 200 || !range)
      throw new Error('Google Drive upload failed: ID missing from response');
  }
  if (!range) return { kind: 'incomplete', offset: 0 };
  const match = /^bytes=(\d+)-(\d+)$/.exec(range.trim());
  if (!match) throw new Error('Google resumable Range inválido');
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (start !== 0 || !Number.isSafeInteger(end) || end < 0 || end >= total) {
    throw new Error('Google resumable Range inválido');
  }
  return { kind: 'incomplete', offset: end + 1 };
}
