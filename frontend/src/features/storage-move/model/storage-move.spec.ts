import { afterEach, describe, expect, it, vi } from 'vitest';
import { driveApi, type StorageMoveJobDto } from '@/entities/drive-entry/api/drive-api';
import { createStorageMoveEngine, storageMoveSelection } from './storage-move';
import type { DriveEntry, StorageTarget } from '@/entities/drive-entry/model/drive-state';

describe('storage move selection', () => {
  const folder = (id: number, parentId: number | null): DriveEntry => ({
    id,
    parentId,
    kind: 'folder',
    sizeBytes: 0,
    encryptedName: 'cipher',
    decryptedName: null,
  });
  const file = (id: number, parentId: number | null, account: number): DriveEntry => ({
    id,
    parentId,
    kind: 'file',
    sizeBytes: 10,
    encryptedName: 'cipher',
    decryptedName: null,
    storageProvider: 'google_drive',
    externalStorageId: account,
  });

  it('includes nested files once and requires the same physical Google account', () => {
    const root = folder(1, null);
    const nested = folder(2, 1);
    const child = file(3, 2, 10);
    const peer = file(4, null, 10);
    const otherAccount = file(5, 2, 11);

    expect(storageMoveSelection([root, child, peer], [root, nested, child, peer])).toEqual(
      expect.arrayContaining([child, peer]),
    );
    expect(storageMoveSelection([root, child, peer], [root, nested, child, peer])).toHaveLength(2);
    expect(storageMoveSelection([root], [root, nested, child, otherAccount])).toBeNull();
    expect(storageMoveSelection([root], [root])).toBeNull();
  });
});

const CHUNK = 4 * 1024 * 1024;

function moveJob(overrides: Partial<StorageMoveJobDto> = {}): StorageMoveJobDto {
  return {
    id: 1,
    file_id: 9,
    status: 'prepared',
    source_provider: 'local',
    source_external_storage_id: null,
    target_provider: 'local',
    target_external_storage_id: null,
    total_bytes: 4,
    transferred_bytes: 0,
    is_retryable: false,
    items: [
      {
        id: 10,
        file_id: 9,
        role: 'original',
        total_bytes: 4,
        transferred_bytes: 0,
        status: 'prepared',
      },
    ],
    ...overrides,
  };
}

function jobStates(job: StorageMoveJobDto = moveJob()) {
  const transferring: StorageMoveJobDto = {
    ...job,
    status: 'transferring',
    items: job.items.map((item) => ({ ...item, status: 'transferring' })),
  };
  const acknowledged: StorageMoveJobDto = {
    ...job,
    status: 'target_uploaded',
    transferred_bytes: job.total_bytes,
    items: job.items.map((item) => ({
      ...item,
      status: 'target_uploaded',
      transferred_bytes: item.total_bytes,
    })),
  };
  const completed: StorageMoveJobDto = {
    ...job,
    status: 'completed',
    transferred_bytes: job.total_bytes,
    items: job.items.map((item) => ({
      ...item,
      status: 'completed',
      transferred_bytes: item.total_bytes,
    })),
  };
  return { job, transferring, acknowledged, completed };
}

const file: DriveEntry = {
  id: 9,
  kind: 'file',
  encryptedName: 'enc',
  decryptedName: 'arquivo.bin',
  parentId: null,
  sizeBytes: 4,
  storageProvider: 'local',
};

const target: StorageTarget = {
  key: 'local',
  provider: 'local',
  label: 'Local',
  externalStorageId: null,
  usedBytes: 0,
  maxBytes: 10,
  availableBytes: 10,
  nanikaUsedBytes: 0,
  status: 'ready',
};

const googleTarget: StorageTarget = {
  ...target,
  key: 'google:55',
  provider: 'google_drive',
  label: 'Google Conta',
  externalStorageId: 55,
};

function mockLocalPipeline(job: StorageMoveJobDto = moveJob()) {
  const states = jobStates(job);
  const start = vi.spyOn(driveApi, 'startStorageMove').mockResolvedValue(states.job);
  const get = vi.spyOn(driveApi, 'getStorageMove').mockResolvedValue(states.job);
  const resume = vi.spyOn(driveApi, 'resumeStorageMove').mockResolvedValue(states.transferring);
  const uploaded = vi
    .spyOn(driveApi, 'getStorageMoveUploadedChunks')
    .mockResolvedValue({ uploaded_chunks: [] });
  const download = vi
    .spyOn(driveApi, 'downloadStorageMoveSourceRange')
    .mockImplementation(async (_moveId, _itemId, startByte, endByte) => {
      return new Blob([new Uint8Array(endByte - startByte + 1)]);
    });
  const upload = vi
    .spyOn(driveApi, 'uploadStorageMoveChunk')
    .mockResolvedValue({ transferred_bytes: job.total_bytes });
  const progress = vi
    .spyOn(driveApi, 'reportStorageMoveProgress')
    .mockImplementation(async (_moveId, itemId, transferredBytes) => ({
      ...states.transferring,
      transferred_bytes: transferredBytes,
      items: states.transferring.items.map((item) =>
        item.id === itemId ? { ...item, transferred_bytes: transferredBytes } : item,
      ),
    }));
  const mark = vi
    .spyOn(driveApi, 'markStorageMoveTargetUploaded')
    .mockResolvedValue(states.acknowledged);
  const complete = vi.spyOn(driveApi, 'completeStorageMove').mockResolvedValue(states.completed);

  return { ...states, start, get, resume, uploaded, download, upload, progress, mark, complete };
}

describe('storage move engine', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('aborts copying when locked and only starts copying again after a manual resume', async () => {
    const pipeline = mockLocalPipeline();
    let inFlight: AbortSignal | undefined;
    pipeline.download.mockImplementationOnce((_moveId, _itemId, _start, _end, signal) => {
      inFlight = signal;
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const paused = { ...pipeline.transferring, status: 'paused' as const };
    const pause = vi.spyOn(driveApi, 'pauseStorageMove').mockResolvedValue(paused);
    const active = vi.spyOn(driveApi, 'getActiveStorageMoves').mockResolvedValue({
      moves: [pipeline.transferring],
    });
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await vi.waitFor(() => expect(inFlight).toBeDefined());
    engine.setLocked(true);
    expect(inFlight?.aborted).toBe(true);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('paused'));
    expect(pause).toHaveBeenCalledWith(1);
    expect(pipeline.complete).not.toHaveBeenCalled();

    pipeline.resume.mockClear();
    await engine.loadActive([], []);
    await engine.resume(1);
    expect(active).not.toHaveBeenCalled();
    expect(pipeline.resume).not.toHaveBeenCalled();
    engine.setLocked(false);
    await engine.loadActive([], []);
    expect(pipeline.download).toHaveBeenCalledOnce();
    await engine.resume(1);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('completed'));
    expect(pipeline.download).toHaveBeenCalledTimes(2);
  });

  it('pauses a job whose preparation response arrives after locking and unlocking', async () => {
    let resolveStart!: (job: StorageMoveJobDto) => void;
    vi.spyOn(driveApi, 'startStorageMove').mockReturnValue(
      new Promise((resolve) => {
        resolveStart = resolve;
      }),
    );
    const pause = vi
      .spyOn(driveApi, 'pauseStorageMove')
      .mockResolvedValue(moveJob({ status: 'paused' }));
    const get = vi.spyOn(driveApi, 'getStorageMove');
    const engine = createStorageMoveEngine();
    const starting = engine.start(file, target);
    engine.setLocked(true);
    engine.setLocked(false);
    resolveStart(moveJob());
    await starting;

    expect(pause).toHaveBeenCalledWith(1);
    expect(get).not.toHaveBeenCalled();
    expect(engine.jobs.value[0]?.status).toBe('paused');
  });

  it('persists the pause after a resume request that was already in flight at lock time', async () => {
    const paused = moveJob({ status: 'paused' });
    const transferring = moveJob({ status: 'transferring' });
    vi.spyOn(driveApi, 'getStorageMove').mockResolvedValue(paused);
    vi.spyOn(driveApi, 'startStorageMove').mockResolvedValue(paused);
    let finishResume!: (job: StorageMoveJobDto) => void;
    const resume = vi.spyOn(driveApi, 'resumeStorageMove').mockReturnValue(
      new Promise((resolve) => {
        finishResume = resolve;
      }),
    );
    const pause = vi.spyOn(driveApi, 'pauseStorageMove').mockResolvedValue(paused);
    const engine = createStorageMoveEngine();
    await engine.start(file, target);

    const resuming = engine.resume(1);
    await vi.waitFor(() => expect(resume).toHaveBeenCalledWith(1));
    engine.setLocked(true);
    expect(pause).not.toHaveBeenCalled();
    finishResume(transferring);
    await resuming;
    expect(pause).toHaveBeenCalledOnce();
    expect(engine.jobs.value[0]?.status).toBe('paused');
  });

  it('runs a folder move in file order, skipping its current disk and reporting start failures', async () => {
    const missing = { ...file, id: 10 };
    const alreadyThere = {
      ...file,
      id: 11,
      storageProvider: 'google_drive',
      externalStorageId: 55,
    };
    const last = { ...file, id: 12 };
    const failed = new Error('Disco indisponível');
    const firstJob = moveJob({ id: 20, file_id: file.id, status: 'completed' });
    const lastJob = moveJob({ id: 21, file_id: last.id, status: 'completed' });
    const start = vi
      .spyOn(driveApi, 'startStorageMove')
      .mockResolvedValueOnce(firstJob)
      .mockRejectedValueOnce(failed)
      .mockResolvedValueOnce(lastJob);
    let finishFirst!: (job: StorageMoveJobDto) => void;
    vi.spyOn(driveApi, 'getStorageMove')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(lastJob);
    const onStartError = vi.fn();
    const engine = createStorageMoveEngine();
    const batch = engine.startFolder(
      [file, missing, alreadyThere, last],
      googleTarget,
      onStartError,
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(finishFirst).toBeTypeOf('function'));
    expect(start).toHaveBeenCalledTimes(1);

    finishFirst(firstJob);
    await batch;

    expect(start.mock.calls.map(([id]) => id)).toEqual([file.id, missing.id, last.id]);
    expect(onStartError).toHaveBeenCalledWith(missing, failed);
    expect(engine.jobs.value.map((job) => job.fileId)).toEqual([file.id, last.id]);
  });

  it('starts a local move, transfers the chunk and reports completion', async () => {
    const pipeline = mockLocalPipeline();
    const onFinished = vi.fn();
    const engine = createStorageMoveEngine(onFinished);

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('completed'));

    expect(pipeline.start).toHaveBeenCalledWith(9, {
      provider: 'local',
      externalStorageId: null,
    });
    expect(pipeline.resume).toHaveBeenCalledWith(1);
    expect(pipeline.uploaded).toHaveBeenCalledWith(1, 10);
    expect(pipeline.download).toHaveBeenCalledWith(1, 10, 0, 3, expect.any(AbortSignal));
    expect(pipeline.upload).toHaveBeenCalledWith(
      1,
      10,
      0,
      expect.any(Blob),
      expect.any(AbortSignal),
    );
    expect(pipeline.progress).not.toHaveBeenCalled();
    expect(pipeline.mark).toHaveBeenCalledWith(1, 10);
    expect(pipeline.complete).toHaveBeenCalledWith(1);
    expect(onFinished).toHaveBeenCalledOnce();

    const view = engine.jobs.value[0]!;
    expect(view).toMatchObject({
      id: 1,
      fileId: 9,
      fileName: 'arquivo.bin',
      status: 'completed',
      sourceLabel: 'Local',
      targetLabel: 'Local',
      totalBytes: 4,
      transferredBytes: 4,
      progress: 100,
      isRetryable: false,
      items: [{ id: 10, status: 'completed' }],
    });
  });

  it('resumes a paused move and skips items already uploaded to the target', async () => {
    const paused = moveJob({ status: 'paused' });
    const prepared = moveJob({
      status: 'prepared',
      items: [{ ...moveJob().items[0]!, status: 'target_uploaded' }],
    });
    const states = jobStates(prepared);
    const start = vi.spyOn(driveApi, 'startStorageMove').mockResolvedValue(paused);
    const get = vi
      .spyOn(driveApi, 'getStorageMove')
      .mockResolvedValueOnce(paused)
      .mockResolvedValue(states.job);
    const resume = vi.spyOn(driveApi, 'resumeStorageMove').mockResolvedValue(prepared);
    const download = vi.spyOn(driveApi, 'downloadStorageMoveSourceRange');
    const complete = vi.spyOn(driveApi, 'completeStorageMove').mockResolvedValue(states.completed);
    vi.spyOn(driveApi, 'markStorageMoveTargetUploaded').mockResolvedValue(states.acknowledged);
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('paused'));
    expect(resume).not.toHaveBeenCalled();

    await engine.resume(1);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('completed'));

    expect(start).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledTimes(2);
    expect(resume).toHaveBeenCalledWith(1);
    expect(download).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledWith(1);
  });

  it('transfers only the missing chunks of a multi-chunk local move', async () => {
    const total = CHUNK + 10;
    const job = moveJob({
      total_bytes: total,
      items: [{ ...moveJob().items[0]!, total_bytes: total }],
    });
    const pipeline = mockLocalPipeline(job);
    pipeline.uploaded.mockResolvedValue({ uploaded_chunks: [0] });
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('completed'));

    expect(pipeline.download).toHaveBeenCalledTimes(1);
    expect(pipeline.download).toHaveBeenCalledWith(
      1,
      10,
      CHUNK,
      total - 1,
      expect.any(AbortSignal),
    );
    expect(pipeline.upload).toHaveBeenCalledTimes(1);
    expect(pipeline.upload).toHaveBeenCalledWith(
      1,
      10,
      1,
      expect.any(Blob),
      expect.any(AbortSignal),
    );
    expect(pipeline.progress).not.toHaveBeenCalled();
  });

  it('uses the server receipt without reporting the same local progress again', async () => {
    const total = 2 * CHUNK;
    const pipeline = mockLocalPipeline(
      moveJob({
        total_bytes: total,
        items: [{ ...moveJob().items[0]!, total_bytes: total }],
      }),
    );
    pipeline.upload.mockResolvedValueOnce({ transferred_bytes: CHUNK });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    pipeline.upload.mockImplementationOnce(async () => {
      await gate;
      return { transferred_bytes: total };
    });
    const engine = createStorageMoveEngine();
    await engine.start(file, target);
    try {
      await vi.waitFor(() => expect(pipeline.upload).toHaveBeenCalledTimes(2));
      expect(engine.jobs.value[0]).toMatchObject({ transferredBytes: CHUNK, progress: 50 });
      expect(pipeline.progress).not.toHaveBeenCalled();
    } finally {
      release();
    }
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('completed'));
  });

  it('creates an empty local staging file without fetching a negative range', async () => {
    const pipeline = mockLocalPipeline(
      moveJob({
        total_bytes: 0,
        items: [{ ...moveJob().items[0]!, total_bytes: 0 }],
      }),
    );
    const engine = createStorageMoveEngine();
    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('completed'));
    expect(pipeline.download).not.toHaveBeenCalled();
    expect(pipeline.upload).toHaveBeenCalledOnce();
    expect(pipeline.upload.mock.calls[0]?.[3].size).toBe(0);
    expect(pipeline.mark).toHaveBeenCalledOnce();
  });

  it('pauses an in-flight move through the backend control', async () => {
    const job = moveJob();
    const pipeline = mockLocalPipeline(job);
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    pipeline.download.mockImplementation(
      (_moveId, _itemId, _start, _end, signal) =>
        new Promise<Blob>((_resolve, reject) => {
          notifyStarted();
          signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
        }),
    );
    const paused = moveJob({ status: 'paused' });
    const pause = vi.spyOn(driveApi, 'pauseStorageMove').mockResolvedValue(paused);
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await started;
    await engine.pause(1);

    expect(pause).toHaveBeenCalledWith(1);
    expect(engine.jobs.value[0]?.status).toBe('paused');
    expect(pipeline.upload).not.toHaveBeenCalled();
  });

  it('does not auto-restart transferring on pause and restarts cleanup_pending after abort', async () => {
    const job = moveJob();
    const pipeline = mockLocalPipeline(job);
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    pipeline.download.mockImplementation(
      (_moveId, _itemId, _start, _end, signal) =>
        new Promise<Blob>((_resolve, reject) => {
          notifyStarted();
          signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
        }),
    );
    const paused = moveJob({ status: 'paused' });
    vi.spyOn(driveApi, 'pauseStorageMove').mockResolvedValueOnce(
      moveJob({ status: 'transferring' }),
    );
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await started;
    await engine.pause(1);

    await Promise.resolve();
    expect(pipeline.get).toHaveBeenCalledTimes(1);

    pipeline.get.mockResolvedValue(paused);
    vi.spyOn(driveApi, 'pauseStorageMove').mockResolvedValueOnce(
      moveJob({ status: 'cleanup_pending' }),
    );
    await engine.pause(1);

    await vi.waitFor(() => expect(pipeline.get).toHaveBeenCalledTimes(2));
    expect(engine.jobs.value[0]?.status).toBe('paused');
  });

  it('ignores pause sync errors and keeps the last known state', async () => {
    const job = moveJob({ status: 'paused' });
    vi.spyOn(driveApi, 'startStorageMove').mockResolvedValue(job);
    vi.spyOn(driveApi, 'getStorageMove').mockResolvedValue(job);
    vi.spyOn(driveApi, 'pauseStorageMove').mockRejectedValue(new Error('offline'));
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value).toHaveLength(1));
    await expect(engine.pause(1)).resolves.toBeUndefined();

    expect(engine.jobs.value[0]?.status).toBe('paused');
  });

  it('propagates resume failures', async () => {
    const paused = moveJob({ status: 'paused' });
    vi.spyOn(driveApi, 'startStorageMove').mockResolvedValue(paused);
    vi.spyOn(driveApi, 'getStorageMove').mockResolvedValue(paused);
    const resume = vi.spyOn(driveApi, 'resumeStorageMove').mockRejectedValue(new Error('denied'));
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('paused'));

    await expect(engine.resume(1)).rejects.toThrow('denied');
    expect(resume).toHaveBeenCalledWith(1);
  });

  it('cancels an in-flight move and keeps the cancelled status', async () => {
    const job = moveJob();
    const pipeline = mockLocalPipeline(job);
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    pipeline.download.mockImplementation(
      (_moveId, _itemId, _start, _end, signal) =>
        new Promise<Blob>((_resolve, reject) => {
          notifyStarted();
          signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
        }),
    );
    const cancelled = moveJob({ status: 'cancelled' });
    const cancel = vi.spyOn(driveApi, 'cancelStorageMove').mockResolvedValue(cancelled);
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await started;
    await engine.cancel(1);

    expect(cancel).toHaveBeenCalledWith(1, []);
    expect(engine.jobs.value[0]?.status).toBe('cancelled');
  });

  it('cancels unknown jobs with an empty item list', async () => {
    const cancelled = moveJob({ id: 99, status: 'cancelled' });
    const cancel = vi.spyOn(driveApi, 'cancelStorageMove').mockResolvedValue(cancelled);
    const engine = createStorageMoveEngine();

    await engine.cancel(99);

    expect(cancel).toHaveBeenCalledWith(99, []);
    expect(engine.jobs.value[0]?.status).toBe('cancelled');
  });

  it('propagates cancel failures', async () => {
    vi.spyOn(driveApi, 'cancelStorageMove').mockRejectedValue(new Error('cancel denied'));
    const engine = createStorageMoveEngine();

    await expect(engine.cancel(5)).rejects.toThrow('cancel denied');
  });

  it('clears terminal jobs from the list and the backend', async () => {
    const pipeline = mockLocalPipeline();
    const clear = vi.spyOn(driveApi, 'clearStorageMove').mockResolvedValue(undefined);
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('completed'));
    await engine.clear(1);

    expect(clear).toHaveBeenCalledWith(1);
    expect(engine.jobs.value).toHaveLength(0);

    await engine.clear(1);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(pipeline.complete).toHaveBeenCalledOnce();
  });

  it('does not clear active or unknown jobs', async () => {
    const paused = moveJob({ status: 'paused' });
    vi.spyOn(driveApi, 'startStorageMove').mockResolvedValue(paused);
    vi.spyOn(driveApi, 'getStorageMove').mockResolvedValue(paused);
    const clear = vi.spyOn(driveApi, 'clearStorageMove').mockResolvedValue(undefined);
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('paused'));
    await engine.clear(1);
    await engine.clear(999);

    expect(clear).not.toHaveBeenCalled();
    expect(engine.jobs.value).toHaveLength(1);
  });

  it('propagates clear failures and keeps the job listed', async () => {
    const pipeline = mockLocalPipeline();
    vi.spyOn(driveApi, 'clearStorageMove').mockRejectedValue(new Error('clear denied'));
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('completed'));

    await expect(engine.clear(1)).rejects.toThrow('clear denied');
    expect(engine.jobs.value[0]?.status).toBe('completed');
    expect(pipeline.complete).toHaveBeenCalled();
  });

  it('loads active moves with entry names and storage target labels', async () => {
    const first = moveJob({
      id: 1,
      file_id: 9,
      status: 'prepared',
      source_provider: 'google_drive',
      source_external_storage_id: 55,
      target_provider: 'local',
    });
    const second = moveJob({
      id: 2,
      file_id: 77,
      status: 'paused',
      source_provider: 'google_drive',
      source_external_storage_id: 99,
      target_provider: 'google_drive',
      target_external_storage_id: 98,
    });
    const pausedFirst = { ...first, status: 'paused' };
    const active = vi
      .spyOn(driveApi, 'getActiveStorageMoves')
      .mockResolvedValue({ moves: [first, second] });
    const get = vi.spyOn(driveApi, 'getStorageMove').mockResolvedValue(pausedFirst);
    const engine = createStorageMoveEngine();

    await engine.loadActive([googleTarget], [{ ...file, decryptedName: 'relatorio.pdf' }]);
    await vi.waitFor(() => expect(get).toHaveBeenCalledWith(1, expect.any(AbortSignal)));

    expect(active).toHaveBeenCalledOnce();
    expect(engine.jobs.value).toHaveLength(2);
    expect(engine.jobs.value[0]).toMatchObject({
      fileName: 'relatorio.pdf',
      sourceLabel: 'Google Conta',
      targetLabel: 'Local',
    });
    expect(engine.jobs.value[1]).toMatchObject({
      fileName: 'Arquivo 77',
      sourceLabel: 'Google Drive',
      targetLabel: 'Google Drive',
    });
  });

  it('swallows active move loading errors', async () => {
    vi.spyOn(driveApi, 'getActiveStorageMoves').mockRejectedValue(new Error('offline'));
    const engine = createStorageMoveEngine();

    await expect(engine.loadActive([], [])).resolves.toBeUndefined();
    expect(engine.jobs.value).toHaveLength(0);
  });

  it('finishes a cleanup_pending move by polling until completed', async () => {
    const cleanup = moveJob({ status: 'cleanup_pending' });
    const completed = moveJob({ status: 'completed' });
    vi.spyOn(driveApi, 'startStorageMove').mockResolvedValue(cleanup);
    const get = vi
      .spyOn(driveApi, 'getStorageMove')
      .mockResolvedValueOnce(cleanup)
      .mockResolvedValue(completed);
    const complete = vi.spyOn(driveApi, 'completeStorageMove').mockResolvedValue(cleanup);
    const onFinished = vi.fn();
    const engine = createStorageMoveEngine(onFinished);

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('completed'), {
      timeout: 3000,
    });

    expect(complete).toHaveBeenCalledWith(1);
    expect(get).toHaveBeenCalledTimes(2);
    expect(onFinished).toHaveBeenCalledOnce();
  });

  it('runs final cleanup after a normal transfer completes', async () => {
    const pipeline = mockLocalPipeline();
    const cleanup = moveJob({ status: 'cleanup_pending' });
    pipeline.complete.mockResolvedValueOnce(cleanup).mockResolvedValue(pipeline.completed);
    const onFinished = vi.fn();
    const engine = createStorageMoveEngine(onFinished);

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('completed'));

    expect(pipeline.complete).toHaveBeenCalledTimes(2);
    expect(onFinished).toHaveBeenCalledOnce();
  });

  it('notifies the workspace if the server returns a failed job during completion', async () => {
    const pipeline = mockLocalPipeline();
    pipeline.complete.mockResolvedValue(
      moveJob({
        status: 'failed',
        error_code: 'STORAGE_MOVE_TARGET_CONFLICT',
        error_detail: 'Destino em conflito.',
      }),
    );
    const onFailure = vi.fn();
    const onFinished = vi.fn();
    const engine = createStorageMoveEngine(onFinished, onFailure);

    await engine.start(file, target);
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce());

    expect(onFailure).toHaveBeenCalledWith(new Error('STORAGE_MOVE_TARGET_CONFLICT'));
    expect(engine.jobs.value[0]?.errorDetail).toBe('Destino em conflito.');
    expect(engine.jobs.value[0]?.status).toBe('failed');
    expect(onFinished).not.toHaveBeenCalled();
  });

  it('skips items that are already completed on entry', async () => {
    const job = moveJob({
      items: [{ ...moveJob().items[0]!, status: 'completed', transferred_bytes: 4 }],
      transferred_bytes: 4,
    });
    const pipeline = mockLocalPipeline(job);
    pipeline.resume.mockResolvedValue(job);
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('completed'));

    expect(pipeline.download).not.toHaveBeenCalled();
    expect(pipeline.upload).not.toHaveBeenCalled();
    expect(pipeline.mark).not.toHaveBeenCalled();
    expect(pipeline.complete).toHaveBeenCalledWith(1);
  });

  it('reports a source failure with target external ids and keeps the failed status', async () => {
    const job = moveJob({
      items: [{ ...moveJob().items[0]!, target_external_file_id: 'external-9' }],
    });
    const pipeline = mockLocalPipeline(job);
    pipeline.download.mockRejectedValue(new Error('origem indisponível'));
    const failed = moveJob({
      status: 'failed',
      error_detail: 'origem indisponível',
      is_retryable: true,
    });
    const report = vi.spyOn(driveApi, 'reportStorageMoveFailure').mockResolvedValue(failed);
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('failed'));

    expect(report).toHaveBeenCalledWith(1, 'STORAGE_MOVE_FAILED', 'target_write', true, [
      { item_id: 10, target_external_file_id: 'external-9' },
    ]);
  });

  it('reports failures without a target id when no external file exists', async () => {
    const pipeline = mockLocalPipeline();
    pipeline.download.mockRejectedValue(new Error('origem indisponível'));
    const failed = moveJob({ status: 'failed', is_retryable: true });
    const report = vi.spyOn(driveApi, 'reportStorageMoveFailure').mockResolvedValue(failed);
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('failed'));

    expect(report).toHaveBeenCalledWith(1, 'STORAGE_MOVE_FAILED', 'target_write', true, []);
  });

  it('falls back to a local failed state when failure reporting rejects', async () => {
    const pipeline = mockLocalPipeline();
    pipeline.download.mockRejectedValue(new Error('origem indisponível'));
    vi.spyOn(driveApi, 'reportStorageMoveFailure').mockRejectedValue(new Error('report offline'));
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('failed'));

    expect(engine.jobs.value[0]?.errorDetail).toBe('origem indisponível');
    expect(engine.jobs.value[0]?.isRetryable).toBe(false);
  });

  it('retries a failed move after resume', async () => {
    const pipeline = mockLocalPipeline();
    pipeline.download.mockRejectedValueOnce(new Error('temporary source failure'));
    const failed = moveJob({ status: 'failed', is_retryable: true });
    vi.spyOn(driveApi, 'reportStorageMoveFailure').mockResolvedValue(failed);
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('failed'));

    pipeline.get.mockResolvedValue(pipeline.transferring);
    await engine.resume(1);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('completed'));

    expect(pipeline.download).toHaveBeenCalledTimes(2);
    expect(pipeline.resume).toHaveBeenCalledTimes(3);
    expect(pipeline.complete).toHaveBeenCalledOnce();
  });

  it.each([308, 200])(
    'uploads a local source to Google Drive with resumable offsets using HTTP %i',
    async (status) => {
      const job = moveJob({ target_provider: 'google_drive', target_external_storage_id: 55 });
      const states = jobStates(job);
      vi.spyOn(driveApi, 'startStorageMove').mockResolvedValue(states.job);
      vi.spyOn(driveApi, 'getStorageMove').mockResolvedValue(states.job);
      vi.spyOn(driveApi, 'resumeStorageMove').mockResolvedValue(states.transferring);
      const session = vi.spyOn(driveApi, 'createStorageMoveGoogleSession').mockResolvedValue({
        session_uri:
          'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=move-session',
        access_token: 'gt',
      });
      vi.spyOn(driveApi, 'downloadStorageMoveSourceRange').mockImplementation(
        async (_moveId, _itemId, start, end) => new Blob([new Uint8Array(end - start + 1)]),
      );
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          status,
          headers: new Headers({
            Range: 'bytes=0-1',
            ...(status === 200 ? { 'X-HTTP-Status-Code-Override': '308' } : {}),
          }),
        })
        .mockResolvedValueOnce({
          status: 200,
          headers: { get: () => null },
          json: async () => ({ id: 'external-file' }),
        });
      vi.stubGlobal('fetch', fetchMock);
      vi.spyOn(driveApi, 'reportStorageMoveProgress').mockImplementation(
        async (_moveId, _itemId, transferredBytes) => ({
          ...states.transferring,
          transferred_bytes: transferredBytes,
        }),
      );
      const mark = vi
        .spyOn(driveApi, 'markStorageMoveTargetUploaded')
        .mockResolvedValue(states.acknowledged);
      vi.spyOn(driveApi, 'completeStorageMove').mockResolvedValue(states.completed);
      const engine = createStorageMoveEngine();

      await engine.start(file, googleTarget);
      await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('completed'));

      expect(session).toHaveBeenCalledWith(1, 10);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=move-session',
      );
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
        method: 'PUT',
        headers: {
          Authorization: 'Bearer gt',
          'Content-Type': 'application/octet-stream',
          'Content-Range': 'bytes 0-3/4',
        },
      });
      expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
        headers: { 'Content-Range': 'bytes 2-3/4' },
      });
      expect(mark).toHaveBeenCalledWith(1, 10, 'external-file');
    },
  );

  it('reads Google Drive sources with the external token', async () => {
    const job = moveJob({
      source_provider: 'google_drive',
      source_external_storage_id: 55,
    });
    const pipeline = mockLocalPipeline(job);
    const source = vi.spyOn(driveApi, 'getStorageMoveSource').mockResolvedValue({
      provider: 'google_drive',
      external_file_id: 'file id',
      external_storage_id: 55,
      access_token: 'source-token',
      size_bytes: 4,
    });
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 206,
      blob: async () => new Blob([new Uint8Array(4)]),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('completed'));

    expect(source).toHaveBeenCalledWith(1, 10);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://www.googleapis.com/drive/v3/files/file%20id?alt=media',
      expect.objectContaining({
        headers: {
          Authorization: 'Bearer source-token',
          Range: 'bytes=0-3',
        },
      }),
    );
    expect(pipeline.upload).toHaveBeenCalledOnce();
  });

  it('fails a Google target upload rejected with 4xx', async () => {
    const job = moveJob({ target_provider: 'google_drive', target_external_storage_id: 55 });
    const states = jobStates(job);
    vi.spyOn(driveApi, 'startStorageMove').mockResolvedValue(states.job);
    vi.spyOn(driveApi, 'getStorageMove').mockResolvedValue(states.job);
    vi.spyOn(driveApi, 'resumeStorageMove').mockResolvedValue(states.transferring);
    vi.spyOn(driveApi, 'createStorageMoveGoogleSession').mockResolvedValue({
      session_uri:
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=move-session',
      access_token: 'gt',
    });
    vi.spyOn(driveApi, 'downloadStorageMoveSourceRange').mockResolvedValue(
      new Blob([new Uint8Array(4)]),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ status: 403 })),
    );
    const failed = moveJob({ status: 'failed', is_retryable: true });
    const report = vi.spyOn(driveApi, 'reportStorageMoveFailure').mockResolvedValue(failed);
    const engine = createStorageMoveEngine();

    await engine.start(file, googleTarget);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('failed'));

    expect(report).toHaveBeenCalledWith(1, 'STORAGE_MOVE_FAILED', 'target_write', true, []);
  });

  it('fails a Google target upload that never advances', async () => {
    const job = moveJob({ target_provider: 'google_drive', target_external_storage_id: 55 });
    const states = jobStates(job);
    vi.spyOn(driveApi, 'startStorageMove').mockResolvedValue(states.job);
    vi.spyOn(driveApi, 'getStorageMove').mockResolvedValue(states.job);
    vi.spyOn(driveApi, 'resumeStorageMove').mockResolvedValue(states.transferring);
    vi.spyOn(driveApi, 'createStorageMoveGoogleSession').mockResolvedValue({
      session_uri:
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=move-session',
      access_token: 'gt',
    });
    vi.spyOn(driveApi, 'downloadStorageMoveSourceRange').mockResolvedValue(
      new Blob([new Uint8Array(4)]),
    );
    const fetchMock = vi.fn(async () => ({
      status: 308,
      headers: { get: () => 'bytes=0-1' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(driveApi, 'reportStorageMoveProgress').mockImplementation(
      async (_moveId, _itemId, transferredBytes) => ({
        ...states.transferring,
        transferred_bytes: transferredBytes,
      }),
    );
    const failed = moveJob({ status: 'failed', is_retryable: true });
    vi.spyOn(driveApi, 'reportStorageMoveFailure').mockResolvedValue(failed);
    const engine = createStorageMoveEngine();

    await engine.start(file, googleTarget);
    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('failed'));

    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('propagates start API rejections without listing a job', async () => {
    const start = vi
      .spyOn(driveApi, 'startStorageMove')
      .mockRejectedValue(new Error('start denied'));
    const engine = createStorageMoveEngine();

    await expect(engine.start(file, target)).rejects.toThrow('start denied');
    expect(start).toHaveBeenCalledOnce();
    expect(engine.jobs.value).toHaveLength(0);
  });

  it('does not report a failure when the transfer is aborted', async () => {
    const pipeline = mockLocalPipeline();
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    pipeline.download.mockImplementation(
      (_moveId, _itemId, _start, _end, signal) =>
        new Promise<Blob>((_resolve, reject) => {
          notifyStarted();
          signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
        }),
    );
    const report = vi.spyOn(driveApi, 'reportStorageMoveFailure');
    const paused = moveJob({ status: 'paused' });
    vi.spyOn(driveApi, 'pauseStorageMove').mockResolvedValue(paused);
    const engine = createStorageMoveEngine();

    await engine.start(file, target);
    await started;
    await engine.pause(1);
    await Promise.resolve();

    expect(report).not.toHaveBeenCalled();
  });

  it('isolates targetFileIds across concurrent jobs and refreshes expired Google source tokens', async () => {
    const srcJob1 = moveJob({
      id: 11,
      file_id: 91,
      source_provider: 'google_drive',
      source_external_storage_id: 55,
      target_provider: 'google_drive',
      target_external_storage_id: 56,
      items: [
        {
          id: 101,
          file_id: 91,
          role: 'original',
          total_bytes: 4,
          transferred_bytes: 0,
          status: 'pending',
        },
      ],
    });
    const srcJob2 = moveJob({
      id: 12,
      file_id: 92,
      source_provider: 'local',
      target_provider: 'google_drive',
      target_external_storage_id: 56,
      items: [
        {
          id: 102,
          file_id: 92,
          role: 'original',
          total_bytes: 4,
          transferred_bytes: 0,
          status: 'pending',
        },
      ],
    });

    vi.spyOn(driveApi, 'startStorageMove')
      .mockResolvedValueOnce(srcJob1)
      .mockResolvedValueOnce(srcJob2);
    vi.spyOn(driveApi, 'getStorageMove').mockImplementation(async (moveId) =>
      moveId === 11
        ? { ...srcJob1, status: 'transferring' }
        : { ...srcJob2, status: 'transferring' },
    );
    vi.spyOn(driveApi, 'resumeStorageMove').mockImplementation(async (moveId) =>
      moveId === 11
        ? { ...srcJob1, status: 'transferring' }
        : { ...srcJob2, status: 'transferring' },
    );
    vi.spyOn(driveApi, 'createStorageMoveGoogleSession').mockResolvedValue({
      session_uri:
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=s',
      access_token: 'gt',
    });
    const getSource = vi
      .spyOn(driveApi, 'getStorageMoveSource')
      .mockResolvedValueOnce({
        provider: 'google_drive',
        external_file_id: 'src-1',
        external_storage_id: 55,
        access_token: 'expired-tok',
        size_bytes: 4,
      })
      .mockResolvedValueOnce({
        provider: 'google_drive',
        external_file_id: 'src-1',
        external_storage_id: 55,
        access_token: 'fresh-tok',
        size_bytes: 4,
      });
    vi.spyOn(driveApi, 'downloadStorageMoveSourceRange').mockResolvedValue(
      new Blob([new Uint8Array(4)]),
    );
    let releaseJob2!: () => void;
    const job2Gate = new Promise<void>((resolve) => {
      releaseJob2 = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('src-1')) {
          const auth = (init?.headers as Record<string, string>)?.Authorization;
          if (auth === 'Bearer expired-tok') {
            return { status: 401, ok: false };
          }
          return { status: 200, ok: true, blob: async () => new Blob([new Uint8Array(4)]) };
        }
        const headers = (init?.headers as Record<string, string>) ?? {};
        if (headers.Authorization === 'Bearer gt') {
          if (srcCalls++ === 0) {
            return { status: 200, json: async () => ({ id: 'ext-101' }) };
          }
          await job2Gate;
          return { status: 500 };
        }
        return { status: 500 };
      }),
    );
    let srcCalls = 0;
    vi.spyOn(driveApi, 'reportStorageMoveProgress').mockResolvedValue({
      ...srcJob1,
      status: 'transferring',
    });
    vi.spyOn(driveApi, 'markStorageMoveTargetUploaded').mockResolvedValue({
      ...srcJob1,
      status: 'target_uploaded',
    });
    vi.spyOn(driveApi, 'completeStorageMove').mockResolvedValue({
      ...srcJob1,
      status: 'completed',
    });

    const cancel = vi.spyOn(driveApi, 'cancelStorageMove').mockResolvedValue({
      ...srcJob2,
      status: 'cancelled',
    });

    const engine = createStorageMoveEngine();
    await engine.start({ ...file, id: 91, storageProvider: 'google_drive' }, googleTarget);
    await engine.start({ ...file, id: 92, storageProvider: 'local' }, googleTarget);

    await vi.waitFor(() => expect(engine.jobs.value[0]?.status).toBe('completed'));
    expect(getSource).toHaveBeenCalledTimes(2);
    releaseJob2();
    await engine.cancel(12);
    expect(cancel).toHaveBeenCalledWith(12, []);
  });
});
