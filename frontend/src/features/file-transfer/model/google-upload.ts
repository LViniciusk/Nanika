import { requests } from '@/shared/lib/transfers/request-scheduler';
import { encryptFileParts } from '@/shared/crypto/kasumi-crypto';
import { isValidGoogleUploadSessionUrl } from '@/shared/utils/safe-media';
import {
  DRIVE_CHUNK_REQUEST_DEADLINE_MS,
  withDeadlineSignal,
} from '@/shared/lib/transfers/transfer-limits';
import { frameUploadChunks } from './upload-stream-framer';
import { googleFramePool, policy } from './transfer-scheduler';
import { waitWhilePaused, throwIfAborted, type UploadContext } from './transfer-control';

interface GoogleUploadSessionResponse {
  status?: 'completed' | string;
  external_file_id?: string;
  session_uri?: string;
  access_token?: string;
}

type GoogleChunkResult =
  | { kind: 'incomplete'; offset: number }
  | { kind: 'completed'; externalFileId: string }
  | { kind: 'restart' };

function parseGoogleChunkResponse(
  status: number,
  range: string | null,
  body: unknown,
  total: number,
): GoogleChunkResult {
  if (status === 308) {
    if (!range) return { kind: 'incomplete', offset: 0 };
    const match = /^bytes=(\d+)-(\d+)$/.exec(range.trim());
    if (!match) throw new Error('Google resumable Range inválido');
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start !== 0 ||
      end < 0 ||
      end >= total
    ) {
      throw new Error('Google resumable Range inválido');
    }
    return { kind: 'incomplete', offset: end + 1 };
  }
  if (status === 200 || status === 201) {
    const externalFileId =
      typeof body === 'object' && body !== null && 'id' in body
        ? (body as { id?: unknown }).id
        : undefined;
    if (typeof externalFileId !== 'string' || !externalFileId) {
      throw new Error('Google Drive upload failed: ID missing from response');
    }
    return { kind: 'completed', externalFileId };
  }
  throw new Error(`Google resumable upload failed with status ${status}`);
}

interface Session {
  session_uri: string;
  access_token: string;
}

function backoff(attempt: number, retryAfter: string | null, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const delay =
    retryAfter && /^\d+$/.test(retryAfter)
      ? Number(retryAfter) * 1000
      : retryAfter
        ? Date.parse(retryAfter) - Date.now()
        : 0;
  if (delay > 60000)
    throw new Error('Google Drive temporariamente indisponível. Tente novamente mais tarde.');
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => {
        signal?.removeEventListener('abort', cancel);
        resolve();
      },
      Math.max(250 * 2 ** attempt, delay || 0),
    );
    const cancel = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

async function putGoogleFrame(
  session: Session,
  blob: Blob,
  start: number,
  total: number,
  refresh: () => Promise<string>,
  signal?: AbortSignal,
): Promise<GoogleChunkResult> {
  let query = false;
  let renewed = false;
  let retries = 0;
  while (true) {
    signal?.throwIfAborted();
    const deadline = withDeadlineSignal(signal, DRIVE_CHUNK_REQUEST_DEADLINE_MS);
    let retryAfter: string | null = null;
    try {
      let response: Response;
      try {
        response = await requests.run(
          'upload',
          () =>
            fetch(session.session_uri, {
              method: 'PUT',
              redirect: 'error',
              credentials: 'omit',
              signal: deadline.signal,
              headers: {
                Authorization: 'Bearer ' + session.access_token,
                ...(!query ? { 'Content-Type': 'application/octet-stream' } : {}),
                'Content-Range': query
                  ? 'bytes */' + total
                  : 'bytes ' + start + '-' + (start + blob.size - 1) + '/' + total,
              },
              body: query ? undefined : blob,
            }),
          deadline.signal,
        );
      } catch (error) {
        if (signal?.aborted || query) throw error;
        query = true;
        continue;
      }
      if (response.redirected) throw new Error('Google upload redirected to untrusted URL');
      const { status } = response;
      if (status === 308 || status === 200 || status === 201) {
        const body = status === 308 ? null : await response.json().catch(() => null);
        try {
          return parseGoogleChunkResponse(status, response.headers.get('Range'), body, total);
        } catch (error) {
          if (query) throw error;
          query = true;
          continue;
        }
      }
      if (status === 404 || status === 410) return { kind: 'restart' };
      if (status === 401 && !renewed) {
        renewed = true;
        session.access_token = await refresh();
        continue;
      }
      const reason =
        status === 403
          ? (await response.json().catch(() => null))?.error?.errors?.[0]?.reason
          : null;
      const throttled =
        status === 429 ||
        (status === 403 && ['userRateLimitExceeded', 'rateLimitExceeded'].includes(reason));
      if (status >= 500 || status === 408) {
        if (query) throw new Error('Google resumable query failed with status ' + status);
        query = true;
        continue;
      }
      if (!throttled || retries >= 3)
        throw new Error('Google Drive upload failed with status ' + status);
      retryAfter = response.headers.get('Retry-After');
    } finally {
      deadline.cleanup();
    }
    await backoff(retries++, retryAfter, signal);
  }
}

export function uploadGoogleResumable(context: UploadContext) {
  return googleFramePool.run(() => runUpload(context), context.control?.signal);
}

async function runUpload({
  client,
  fileId,
  file,
  fdk,
  baseNonce,
  metadata,
  encryptedSize,
  onProgress,
  control,
  recoveryEnvelope,
  preparedParts,
}: UploadContext): Promise<void> {
  let session: Session | null = null;
  let confirmedOffset = 0;
  let sessionReplacements = 0;
  let noAdvance = 0;
  const refresh = async () => {
    const response = await client.post<GoogleUploadSessionResponse>(
      `/files/${fileId}/external-upload-session`,
      { refresh_only: true },
      { withCredentials: true, bypassLogout: true, signal: control?.signal },
    );
    if (response.status !== 'refreshed' || !response.access_token)
      throw new Error('Google token refresh failed');
    return response.access_token;
  };

  while (true) {
    throwIfAborted(control);
    await waitWhilePaused(control);
    if (!session) {
      const response = await client.post<GoogleUploadSessionResponse>(
        `/files/${fileId}/external-upload-session`,
        {},
        { withCredentials: true, bypassLogout: true, signal: control?.signal },
      );
      if (response.status === 'completed') {
        if (!response.external_file_id) {
          throw new Error('Google Drive upload failed: ID missing from response');
        }
        await client.post(
          `/files/${fileId}/finalize-external`,
          { external_file_id: response.external_file_id },
          { withCredentials: true, bypassLogout: true },
        );
        onProgress?.({ loaded: encryptedSize, total: encryptedSize });
        return;
      }
      if (
        !response.session_uri ||
        !response.access_token ||
        !isValidGoogleUploadSessionUrl(response.session_uri)
      ) {
        throw new Error('Google session response invalid');
      }
      session = { session_uri: response.session_uri, access_token: response.access_token };
      confirmedOffset = 0;
    }

    const frames = frameUploadChunks(
      preparedParts ??
        encryptFileParts(
          file,
          fdk,
          baseNonce,
          metadata,
          control?.signal,
          recoveryEnvelope,
          confirmedOffset,
        ),
      encryptedSize - confirmedOffset,
      policy.frameSize,
    );
    preparedParts = undefined; // Retries need a new stream starting at the confirmed offset.
    const iterator = frames[Symbol.asyncIterator]();
    const iteratorStart = confirmedOffset;
    let published = 0;
    let restart = false;
    let reserved = false;
    let nextStepPromise: Promise<IteratorResult<{ index: number; blob: Blob }>> | null =
      iterator.next();
    nextStepPromise.catch(() => undefined);

    try {
      while (true) {
        throwIfAborted(control);
        await waitWhilePaused(control);
        const step = await (nextStepPromise ?? iterator.next());
        nextStepPromise = null;
        if (reserved) {
          googleFramePool.release();
          reserved = false;
        }
        if (step.done) {
          throw new Error('Google resumable upload completed without external ID');
        }
        const frame = step.value;
        const start = iteratorStart + published;
        if (start >= encryptedSize || start + frame.blob.size > encryptedSize) {
          throw new Error('Google resumable offset invalid');
        }
        if (start + frame.blob.size < encryptedSize && googleFramePool.tryAcquire()) {
          reserved = true;
          nextStepPromise = iterator.next();
          nextStepPromise.catch(() => undefined);
        }
        const result = await putGoogleFrame(
          session,
          frame.blob,
          start,
          encryptedSize,
          refresh,
          control?.signal,
        );
        if (result.kind === 'restart') {
          if (sessionReplacements >= 1) {
            throw new Error('Google resumable session replacement limit reached');
          }
          sessionReplacements += 1;
          session = null;
          confirmedOffset = 0;
          noAdvance = 0;
          restart = true;
          break;
        }
        if (result.kind === 'completed') {
          await client.post(
            `/files/${fileId}/finalize-external`,
            { external_file_id: result.externalFileId },
            { withCredentials: true, bypassLogout: true },
          );
          onProgress?.({ loaded: encryptedSize, total: encryptedSize });
          return;
        }
        if (result.offset < start || result.offset > start + frame.blob.size) {
          throw new Error('Google resumable offset invalid');
        }
        if (result.offset === encryptedSize) {
          throw new Error('Google resumable upload completed without external ID');
        }
        const previous = confirmedOffset;
        confirmedOffset = result.offset;
        if (confirmedOffset > previous) noAdvance = 0;
        else if (++noAdvance >= 3) throw new Error('Google resumable upload made no progress');
        onProgress?.({
          loaded: confirmedOffset,
          total: encryptedSize,
        });
        if (confirmedOffset !== start + frame.blob.size) {
          restart = true;
          break;
        }
        published += frame.blob.size;
      }
    } finally {
      try {
        await iterator.return?.(undefined);
      } catch {
        // Preserve the original error.
      } finally {
        if (reserved) googleFramePool.release();
      }
    }

    if (!restart) throw new Error('Google resumable upload stopped unexpectedly');
  }
}
