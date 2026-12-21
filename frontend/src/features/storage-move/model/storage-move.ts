import { putGoogleRange, readGoogleReceipt } from '@/shared/lib/transfers/google-resumable';
import { ref, type Ref } from 'vue';
import { isValidGoogleUploadSessionUrl } from '@/shared/utils/safe-media';
import { driveApi } from '@/entities/drive-entry/api/drive-api';
import type { StorageMoveJobDto } from '@/entities/drive-entry/api/drive-api';
import type { DriveEntry, StorageTarget } from '@/entities/drive-entry/model/drive-state';

const MOVE_CHUNK_SIZE = 4 * 1024 * 1024;

function diskKey(file: DriveEntry): string | null {
  if (file.storageProvider === 'local') return 'local';
  if (file.storageProvider === 'google_drive' && file.externalStorageId) {
    return `google_drive:${file.externalStorageId}`;
  }
  return null;
}

export function storageMoveSelection(
  selection: readonly DriveEntry[],
  entries: readonly DriveEntry[],
): DriveEntry[] | null {
  const selected = selection.filter((entry) => entry.id > 0 && !entry.isHidden);
  const folderIds = new Set(
    selected.filter((entry) => entry.kind === 'folder').map((entry) => entry.id),
  );
  const files = new Map<number, DriveEntry>();
  const children = new Map<number, DriveEntry[]>();
  if (folderIds.size) {
    for (const entry of entries) {
      if (entry.parentId === null || entry.id <= 0 || entry.isHidden) continue;
      const siblings = children.get(entry.parentId);
      if (siblings) siblings.push(entry);
      else children.set(entry.parentId, [entry]);
    }
  }

  const pending = [...selected];
  const visited = new Set<number>();
  while (pending.length) {
    const entry = pending.pop()!;
    if (entry.kind === 'file') files.set(entry.id, entry);
    else if (!visited.has(entry.id)) {
      visited.add(entry.id);
      for (const child of children.get(entry.id) ?? []) pending.push(child);
    }
  }

  const result = [...files.values()].reverse();
  const source = result[0] && diskKey(result[0]);
  return source && result.every((entry) => diskKey(entry) === source) ? result : null;
}

export function isOnStorageTarget(file: DriveEntry, target: StorageTarget): boolean {
  return (
    file.storageProvider === target.provider &&
    (file.externalStorageId ?? null) === target.externalStorageId
  );
}

export interface StorageMoveView {
  id: number;
  fileId: number;
  fileName: string;
  status: string;
  sourceLabel: string;
  targetLabel: string;
  totalBytes: number;
  transferredBytes: number;
  progress: number;
  errorDetail: string | null;
  isRetryable: boolean;
  items: StorageMoveJobDto['items'];
}

interface GoogleChunkResult {
  kind: 'incomplete' | 'completed';
  nextOffset: number;
  externalFileId?: string;
}

function abortError(): Error {
  return Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

function wait(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface StorageMoveEngine {
  jobs: Ref<StorageMoveView[]>;
  start: (file: DriveEntry, target: StorageTarget) => Promise<void>;
  startFolder: (
    files: readonly DriveEntry[],
    target: StorageTarget,
    onStartError: (file: DriveEntry, error: unknown) => void,
    signal: AbortSignal,
  ) => Promise<void>;
  loadActive: (targets: readonly StorageTarget[], entries: readonly DriveEntry[]) => Promise<void>;
  setLocked: (locked: boolean) => void;
  pause: (moveId: number) => Promise<void>;
  resume: (moveId: number) => Promise<void>;
  cancel: (moveId: number) => Promise<void>;
  clear: (moveId: number) => Promise<void>;
}

export function createStorageMoveEngine(
  onFinished?: () => void | Promise<void>,
  onFailure?: (error: unknown) => void,
): StorageMoveEngine {
  const jobs = ref<StorageMoveView[]>([]);
  const controllers = new Map<number, AbortController>();
  const runningLoops = new Map<number, Promise<void>>();
  const sessions = new Map<number, { uri: string; token: string }>();
  const sourceMetadata = new Map<number, { externalFileId: string; accessToken: string }>();
  const targetFileIds = new Map<number, string>();
  const names = new Map<number, string>();
  const labels = new Map<number, { source: string; target: string }>();
  const preparingFiles = new Set<number>();
  const pausing = new Map<number, Promise<void>>();
  const resuming = new Map<number, Promise<StorageMoveJobDto>>();
  const pausedByLock = new Set<number>();
  let locked = false;
  let lockGeneration = 0;

  function canPause(status: string): boolean {
    return ['prepared', 'transferring', 'target_uploaded'].includes(status);
  }

  function clearItemMaps(items: StorageMoveJobDto['items']): void {
    for (const item of items) {
      targetFileIds.delete(item.id);
      sessions.delete(item.id);
      sourceMetadata.delete(item.id);
    }
  }

  function toView(job: StorageMoveJobDto): StorageMoveView {
    const stored = labels.get(job.id);
    const source =
      stored?.source ??
      (job.source_provider === 'local'
        ? 'Local'
        : `Google ${job.source_external_storage_id ?? ''}`.trim());
    const target =
      stored?.target ??
      (job.target_provider === 'local'
        ? 'Local'
        : `Google ${job.target_external_storage_id ?? ''}`.trim());
    return {
      id: job.id,
      fileId: job.file_id,
      fileName: names.get(job.id) ?? `Arquivo ${job.file_id}`,
      status: job.status,
      sourceLabel: source,
      targetLabel: target,
      totalBytes: job.total_bytes,
      transferredBytes: job.transferred_bytes,
      progress:
        job.total_bytes > 0
          ? Math.min(100, Math.round((job.transferred_bytes / job.total_bytes) * 100))
          : 0,
      errorDetail: job.error_detail ?? null,
      isRetryable: job.is_retryable,
      items: job.items,
    };
  }

  function upsert(job: StorageMoveJobDto): void {
    const view = toView(job);
    const index = jobs.value.findIndex((item) => item.id === view.id);
    if (index >= 0) jobs.value[index] = view;
    else jobs.value = [...jobs.value, view];
  }

  async function readSourceRange(
    job: StorageMoveJobDto,
    item: StorageMoveJobDto['items'][number],
    start: number,
    end: number,
    signal: AbortSignal,
  ): Promise<Blob> {
    if (job.source_provider === 'local') {
      return driveApi.downloadStorageMoveSourceRange(job.id, item.id, start, end, signal);
    }
    const fetchSourceMetadata = async () => {
      const response = await driveApi.getStorageMoveSource(job.id, item.id);
      signal.throwIfAborted();
      const next = {
        externalFileId: response.external_file_id,
        accessToken: response.access_token,
      };
      sourceMetadata.set(item.id, next);
      return next;
    };
    const fetchGoogleRange = async (creds: { externalFileId: string; accessToken: string }) =>
      fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          creds.externalFileId,
        )}?alt=media`,
        {
          headers: {
            Authorization: `Bearer ${creds.accessToken}`,
            Range: `bytes=${start}-${end}`,
          },
          redirect: 'error',
          signal,
        },
      );
    let metadata = sourceMetadata.get(item.id) ?? (await fetchSourceMetadata());
    let response = await fetchGoogleRange(metadata);
    if (response.status === 401 || response.status === 403) {
      sourceMetadata.delete(item.id);
      metadata = await fetchSourceMetadata();
      response = await fetchGoogleRange(metadata);
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.blob();
  }

  async function progress(moveId: number, itemId: number, transferredBytes: number): Promise<void> {
    const job = await driveApi.reportStorageMoveProgress(moveId, itemId, transferredBytes);
    upsert(job);
  }

  async function transferToLocal(
    job: StorageMoveJobDto,
    item: StorageMoveJobDto['items'][number],
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const response = await driveApi.getStorageMoveUploadedChunks(job.id, item.id);
    const uploaded = new Set(response.uploaded_chunks);
    const chunks = Math.max(1, Math.ceil(item.total_bytes / MOVE_CHUNK_SIZE));
    for (let index = 0; index < chunks; index += 1) {
      if (signal.aborted) throw abortError();
      const start = index * MOVE_CHUNK_SIZE;
      const end = Math.min(start + MOVE_CHUNK_SIZE, item.total_bytes) - 1;
      if (!uploaded.has(index)) {
        const chunk =
          item.total_bytes === 0
            ? new Blob([])
            : await readSourceRange(job, item, start, end, signal);
        signal.throwIfAborted();
        const receipt = await driveApi.uploadStorageMoveChunk(
          job.id,
          item.id,
          index,
          chunk,
          signal,
        );
        signal.throwIfAborted();
        // The PUT already commits server-side progress, including out-of-order ranges.
        // Never infer a continuous prefix from the highest chunk encountered.
        const current = jobs.value.find((entry) => entry.id === job.id);
        const target = current?.items.find((entry) => entry.id === item.id);
        if (current && target && current.status === 'transferring') {
          target.transferred_bytes = receipt.transferred_bytes;
          current.transferredBytes = current.items.reduce(
            (sum, entry) => sum + entry.transferred_bytes,
            0,
          );
          current.progress = current.totalBytes
            ? Math.min(100, Math.round((current.transferredBytes / current.totalBytes) * 100))
            : 0;
        }
      }
    }
    signal.throwIfAborted();
    const acknowledged = await driveApi.markStorageMoveTargetUploaded(job.id, item.id);
    upsert(acknowledged);
  }

  async function writeGoogleChunk(
    session: { uri: string; token: string },
    start: number,
    total: number,
    chunk: Blob,
    signal: AbortSignal,
  ): Promise<GoogleChunkResult> {
    const response = await putGoogleRange(
      session.uri,
      session.token,
      `bytes ${start}-${start + chunk.size - 1}/${total}`,
      chunk,
      signal,
    );
    if (response.status === 308 || response.status === 200 || response.status === 201) {
      const receipt = await readGoogleReceipt(response, total);
      if (receipt.kind === 'incomplete') return { kind: 'incomplete', nextOffset: receipt.offset };
      return { kind: 'completed', nextOffset: total, externalFileId: receipt.externalFileId };
    }
    if (response.status >= 400 && response.status < 500) {
      throw new Error('Google Drive recusou o envio.');
    }
    throw new Error(`Google Drive respondeu ${response.status}.`);
  }

  async function transferToGoogle(
    job: StorageMoveJobDto,
    item: StorageMoveJobDto['items'][number],
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const uploadedId = targetFileIds.get(item.id);
    if (uploadedId) {
      upsert(await driveApi.markStorageMoveTargetUploaded(job.id, item.id, uploadedId));
      targetFileIds.delete(item.id);
      return;
    }
    const session = await driveApi.createStorageMoveGoogleSession(job.id, item.id);
    signal.throwIfAborted();
    if (!isValidGoogleUploadSessionUrl(session.session_uri)) {
      throw new Error('Sessão de upload do Google Drive inválida.');
    }
    const active = { uri: session.session_uri, token: session.access_token };
    sessions.set(item.id, active);
    try {
      let externalFileId: string | undefined;
      let start = 0;
      let stalled = 0;
      while (start < item.total_bytes) {
        if (signal.aborted) throw abortError();
        const end = Math.min(start + MOVE_CHUNK_SIZE, item.total_bytes) - 1;
        const chunk = await readSourceRange(job, item, start, end, signal);
        signal.throwIfAborted();
        const result = await writeGoogleChunk(active, start, item.total_bytes, chunk, signal);
        if (result.nextOffset < start || result.nextOffset > end + 1) {
          throw new Error('Offset do Google Drive inválido.');
        }
        if (result.nextOffset === start) {
          stalled += 1;
          if (stalled > 3) throw new Error('O Google Drive não avançou o upload.');
        } else {
          stalled = 0;
        }
        if (result.kind === 'completed' && result.externalFileId) {
          externalFileId = result.externalFileId;
          targetFileIds.set(item.id, externalFileId);
        }
        start = result.nextOffset;
        await progress(job.id, item.id, start);
      }
      if (!externalFileId) throw new Error('O Google Drive não confirmou o arquivo enviado.');
      const acknowledged = await driveApi.markStorageMoveTargetUploaded(
        job.id,
        item.id,
        externalFileId,
      );
      upsert(acknowledged);
      targetFileIds.delete(item.id);
    } finally {
      sessions.delete(item.id);
    }
  }

  async function finishCleanup(moveId: number, signal: AbortSignal): Promise<StorageMoveJobDto> {
    let current = await driveApi.completeStorageMove(moveId);
    upsert(current);
    let delay = 500;
    for (let attempt = 0; attempt < 30 && current.status === 'cleanup_pending'; attempt += 1) {
      await wait(delay, signal);
      current = await driveApi.getStorageMove(moveId, signal);
      upsert(current);
      delay = Math.min(delay * 1.5, 2000);
    }
    return current;
  }

  async function failureState(
    job: StorageMoveJobDto,
    error: unknown,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return;
    const items = job.items.flatMap((item) => {
      const externalId = targetFileIds.get(item.id) ?? item.target_external_file_id;
      return externalId ? [{ item_id: item.id, target_external_file_id: externalId }] : [];
    });
    try {
      const reported = await driveApi.reportStorageMoveFailure(
        job.id,
        'STORAGE_MOVE_FAILED',
        'target_write',
        true,
        items,
      );
      upsert(reported);
    } catch {
      upsert({
        ...job,
        status: 'failed',
        error_detail: error instanceof Error ? error.message : 'Falha na transferência.',
      });
    }
  }

  function notifyServerFailure(job: StorageMoveJobDto): boolean {
    if (job.status !== 'failed') return false;
    const detail =
      job.error_code === 'STORAGE_MOVE_TARGET_CONFLICT'
        ? job.error_code
        : job.error_detail || 'Falha na transferência.';
    onFailure?.(new Error(detail));
    return true;
  }

  async function run(moveId: number): Promise<void> {
    const generation = lockGeneration;
    if (locked || pausedByLock.has(moveId)) return;
    const existingController = controllers.get(moveId);
    const activeLoop = runningLoops.get(moveId);
    if (activeLoop && existingController && !existingController.signal.aborted) {
      return activeLoop;
    }
    if (activeLoop) {
      await activeLoop.catch(() => undefined);
    }
    if (locked || generation !== lockGeneration || pausedByLock.has(moveId)) return;
    const controller = new AbortController();
    controllers.set(moveId, controller);
    const loopSlot: { promise?: Promise<void> } = {};
    const loopPromise = (async () => {
      let job: StorageMoveJobDto | null = null;
      try {
        job = await driveApi.getStorageMove(moveId, controller.signal);
        controller.signal.throwIfAborted();
        upsert(job);
        if (notifyServerFailure(job) || ['paused', 'cancelled', 'completed'].includes(job.status))
          return;
        if (job.status === 'cleanup_pending') {
          const completed = await finishCleanup(moveId, controller.signal);
          if (completed.status === 'completed') {
            clearItemMaps(completed.items);
            await onFinished?.();
          } else {
            notifyServerFailure(completed);
          }
          return;
        }
        if (job.status === 'prepared' || job.status === 'transferring') {
          job = await driveApi.resumeStorageMove(moveId);
          upsert(job);
          controller.signal.throwIfAborted();
          if (notifyServerFailure(job)) return;
        }
        for (const item of job.items) {
          controller.signal.throwIfAborted();
          if (item.status === 'target_uploaded' || item.status === 'completed') continue;
          if (job.target_provider === 'local') {
            await transferToLocal(job, item, controller.signal);
          } else {
            await transferToGoogle(job, item, controller.signal);
          }
        }
        controller.signal.throwIfAborted();
        let completed = await driveApi.completeStorageMove(moveId);
        upsert(completed);
        if (completed.status === 'cleanup_pending') {
          completed = await finishCleanup(moveId, controller.signal);
        }
        if (notifyServerFailure(completed)) return;
        if (completed.status === 'completed') {
          clearItemMaps(completed.items);
          await onFinished?.();
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          onFailure?.(error);
          if (job) await failureState(job, error, controller.signal);
        }
      } finally {
        if (controllers.get(moveId) === controller) controllers.delete(moveId);
        if (runningLoops.get(moveId) === loopSlot.promise) runningLoops.delete(moveId);
      }
    })();
    loopSlot.promise = loopPromise;
    runningLoops.set(moveId, loopPromise);
    return loopPromise;
  }

  async function prepare(file: DriveEntry, target: StorageTarget): Promise<number | null> {
    if (locked || preparingFiles.has(file.id)) return null;
    const generation = lockGeneration;
    preparingFiles.add(file.id);
    try {
      const job = await driveApi.startStorageMove(file.id, {
        provider: target.provider,
        externalStorageId: target.externalStorageId,
      });
      names.set(job.id, file.decryptedName ?? `Arquivo ${file.id}`);
      labels.set(job.id, {
        source:
          file.storageProvider === 'local'
            ? 'Local'
            : `Google ${file.externalStorageId ?? ''}`.trim(),
        target: target.label,
      });
      upsert(job);
      if (locked || generation !== lockGeneration) {
        await pauseForLock(job.id);
        return null;
      }
      return job.id;
    } finally {
      preparingFiles.delete(file.id);
    }
  }

  async function start(file: DriveEntry, target: StorageTarget): Promise<void> {
    const moveId = await prepare(file, target);
    if (moveId !== null) void run(moveId);
  }

  async function startFolder(
    files: readonly DriveEntry[],
    target: StorageTarget,
    onStartError: (file: DriveEntry, error: unknown) => void,
    signal: AbortSignal,
  ): Promise<void> {
    for (const file of files) {
      if (signal.aborted || locked) return;
      if (isOnStorageTarget(file, target)) continue;
      try {
        const moveId = await prepare(file, target);
        if (moveId !== null) await run(moveId);
      } catch (error) {
        onStartError(file, error);
      }
    }
  }

  async function loadActive(
    targets: readonly StorageTarget[],
    entries: readonly DriveEntry[],
  ): Promise<void> {
    if (locked) return;
    const generation = lockGeneration;
    try {
      const response = await driveApi.getActiveStorageMoves();
      if (locked || generation !== lockGeneration) return;
      for (const job of response.moves) {
        if (
          preparingFiles.has(job.file_id) ||
          pausing.has(job.id) ||
          (pausedByLock.has(job.id) && canPause(job.status))
        )
          continue;
        const file = entries.find((entry) => entry.kind === 'file' && entry.id === job.file_id);
        names.set(job.id, file?.decryptedName ?? `Arquivo ${job.file_id}`);
        labels.set(job.id, {
          source:
            job.source_provider === 'local'
              ? 'Local'
              : (targets.find(
                  (target) => target.externalStorageId === job.source_external_storage_id,
                )?.label ?? 'Google Drive'),
          target:
            job.target_provider === 'local'
              ? 'Local'
              : (targets.find(
                  (target) => target.externalStorageId === job.target_external_storage_id,
                )?.label ?? 'Google Drive'),
        });
        upsert(job);
        if (
          ['prepared', 'transferring', 'target_uploaded', 'cleanup_pending'].includes(job.status)
        ) {
          void run(job.id);
        }
      }
    } catch {
      // Active moves are best-effort.
    }
  }

  async function pause(moveId: number): Promise<void> {
    controllers.get(moveId)?.abort();
    const activeLoop = runningLoops.get(moveId);
    if (activeLoop) {
      await activeLoop.catch(() => undefined);
    }
    await resuming.get(moveId)?.catch(() => undefined);
    try {
      const job = await driveApi.pauseStorageMove(moveId);
      upsert(job);
      if (job.status === 'cleanup_pending' && !locked) {
        void run(moveId);
      }
    } catch {
      // State sync errors are ignored; UI keeps the last known state.
    }
  }

  function pauseForLock(moveId: number): Promise<void> {
    pausedByLock.add(moveId);
    const pending = pausing.get(moveId);
    if (pending) return pending;
    const request = pause(moveId)
      .then(() => {
        const job = jobs.value.find((view) => view.id === moveId);
        if (job && canPause(job.status)) job.status = 'paused';
      })
      .finally(() => pausing.delete(moveId));
    pausing.set(moveId, request);
    return request;
  }

  function setLocked(value: boolean): void {
    if (locked === value) return;
    locked = value;
    if (!locked) return;
    lockGeneration += 1;
    for (const controller of controllers.values()) controller.abort();
    for (const job of jobs.value) {
      if (canPause(job.status)) void pauseForLock(job.id);
    }
    sourceMetadata.clear();
  }

  async function resume(moveId: number): Promise<void> {
    const generation = lockGeneration;
    await pausing.get(moveId);
    if (locked || generation !== lockGeneration || resuming.has(moveId)) return;
    const existing = jobs.value.find((item) => item.id === moveId);
    const request = driveApi.resumeStorageMove(moveId);
    resuming.set(moveId, request);
    let job: StorageMoveJobDto;
    try {
      job = await request;
    } finally {
      resuming.delete(moveId);
    }
    upsert(job);
    if (locked || generation !== lockGeneration) {
      await pauseForLock(moveId);
      return;
    }
    pausedByLock.delete(moveId);
    if (existing?.status === 'failed') clearItemMaps(job.items);
    void run(moveId);
  }

  async function cancel(moveId: number): Promise<void> {
    controllers.get(moveId)?.abort();
    const activeLoop = runningLoops.get(moveId);
    if (activeLoop) {
      await activeLoop.catch(() => undefined);
    }
    const view = jobs.value.find((item) => item.id === moveId);
    const items =
      view?.items.flatMap((item) => {
        const externalId = targetFileIds.get(item.id) ?? item.target_external_file_id;
        return externalId ? [{ item_id: item.id, target_external_file_id: externalId }] : [];
      }) ?? [];
    const job = await driveApi.cancelStorageMove(moveId, items);
    clearItemMaps(job.items);
    if (view) clearItemMaps(view.items);
    upsert(job);
    pausedByLock.delete(moveId);
  }

  async function clear(moveId: number): Promise<void> {
    const view = jobs.value.find((item) => item.id === moveId);
    if (view && ['completed', 'cancelled', 'failed'].includes(view.status)) {
      await driveApi.clearStorageMove(moveId);
      jobs.value = jobs.value.filter((item) => item.id !== moveId);
      clearItemMaps(view.items);
      controllers.delete(moveId);
      names.delete(moveId);
      labels.delete(moveId);
      pausedByLock.delete(moveId);
    }
  }

  return { jobs, start, startFolder, loadActive, setLocked, pause, resume, cancel, clear };
}
