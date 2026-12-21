import { computed, reactive, ref } from 'vue';
import { createPool, policy } from '@/features/file-transfer/model/transfer-scheduler';
import type { PubshareState } from '@/entities/pubshare/model/pubshare-state';
import * as pubshareApi from '@/entities/pubshare/api/pubshare-api';
import {
  buildFolderUploadTree,
  parseDirectorySources,
  type FolderUploadSourceFile,
} from '@/features/file-transfer/model/folder-upload-tree';
import { createUploadTask, type UploadState } from './upload-task';

export function usePubshareUploads(
  state: PubshareState,
  signal: AbortSignal,
  scheduleTimeout: (callback: () => void, delay: number) => void,
) {
  const transcodeSlot = createPool(1);
  const fileSlots = createPool(policy.concurrency);

  async function uploadBatch<T>(items: readonly T[], send: (item: T) => Promise<void>) {
    let next = 0;
    async function worker() {
      while (!signal.aborted && next < items.length) {
        const item = items[next++]!;
        await fileSlots.run(async () => {
          if (!signal.aborted) await send(item);
        });
      }
    }
    const results = await Promise.allSettled(
      Array.from({ length: Math.min(items.length, policy.concurrency) }, worker),
    );
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
  const uploads = ref<UploadState[]>([]);
  const uploadBatches = ref(0);
  const uploading = computed(() => uploadBatches.value > 0);
  const active = new Map<number, ReturnType<typeof createUploadTask>>();
  let nextId = 1;
  let nextGroupId = 1;
  const activeUploads = computed(() =>
    uploads.value.filter((item) => item.status === 'uploading' || item.status === 'paused'),
  );
  const expandedUploadGroups = ref<Set<number>>(new Set());
  signal.addEventListener(
    'abort',
    () => {
      for (const job of active.values()) void job.cancel();
    },
    { once: true },
  );

  function clearUploads() {
    uploads.value = activeUploads.value;
    expandedUploadGroups.value.clear();
  }

  function toggleUploadPause(upload: UploadState) {
    active.get(upload.id)?.togglePause();
  }

  function cancelUpload(upload: UploadState) {
    return active.get(upload.id)?.cancel();
  }
  function uploadGroupStatusLabel(items: UploadState[], done: number): string {
    if (items.some((upload) => upload.status === 'error')) return 'Falhou';
    if (items.length > 0 && done === items.length) return 'Concluído';
    if (items.every((upload) => upload.status === 'canceled')) return 'Cancelado';
    if (items.some((upload) => upload.status === 'uploading')) return 'Enviando';
    if (items.some((upload) => upload.status === 'paused')) return 'Pausado';
    if (items.some((upload) => upload.status === 'canceled')) return 'Cancelado';
    return 'Pendente';
  }

  const uploadGroups = computed(() => {
    const groups = new Map<number, { id: number; label: string; uploads: UploadState[] }>();
    for (const upload of uploads.value) {
      if (upload.groupId === undefined) continue;
      let group = groups.get(upload.groupId);
      if (!group) {
        group = {
          id: upload.groupId,
          label: upload.groupLabel ?? 'Pasta',
          uploads: [],
        };
        groups.set(upload.groupId, group);
      }
      group.uploads.push(upload);
    }
    return [...groups.values()].map((group) => {
      const total = group.uploads.length;
      const done = group.uploads.filter((upload) => upload.status === 'done').length;
      const totalBytes = group.uploads.reduce(
        (sum, upload) => sum + Math.max(0, upload.sizeBytes),
        0,
      );
      const loadedBytes = group.uploads.reduce(
        (sum, upload) => sum + Math.max(0, upload.sizeBytes) * (upload.progress / 100),
        0,
      );
      const progress =
        totalBytes > 0
          ? Math.round((loadedBytes / totalBytes) * 100)
          : Math.round(
              group.uploads.reduce((sum, upload) => sum + upload.progress, 0) / Math.max(1, total),
            );
      return {
        ...group,
        total,
        done,
        progress,
        statusLabel: uploadGroupStatusLabel(group.uploads, done),
      };
    });
  });

  const ungroupedUploads = computed(() =>
    uploads.value.filter((upload) => upload.groupId === undefined),
  );

  function toggleUploadGroup(groupId: number): void {
    const next = new Set(expandedUploadGroups.value);
    if (next.has(groupId)) next.delete(groupId);
    else next.add(groupId);
    expandedUploadGroups.value = next;
  }

  function isUploadActive(upload: UploadState): boolean {
    return !upload.finishing && (upload.status === 'uploading' || upload.status === 'paused');
  }

  function uploadStatusLabel(upload: UploadState): string {
    if (upload.status === 'done') return 'Concluído';
    if (upload.status === 'error') return upload.message || 'Falhou';
    if (upload.status === 'paused') return 'Pausado';
    if (upload.status === 'canceled') return 'Cancelado';
    if (upload.message) return upload.message;
    return `${upload.progress}%`;
  }

  async function finishBatch() {
    uploadBatches.value--;
    if (signal.aborted || uploading.value) return;
    const finished = new Set(
      uploads.value
        .filter((item) => item.status === 'done' || item.status === 'canceled')
        .map((item) => item.id),
    );
    await state.reload();
    if (signal.aborted || !finished.size) return;
    scheduleTimeout(() => {
      uploads.value = uploads.value.filter((item) => !finished.has(item.id));
      const groups = new Set(uploads.value.map((item) => item.groupId));
      for (const id of expandedUploadGroups.value) {
        if (!groups.has(id)) expandedUploadGroups.value.delete(id);
      }
    }, 4000);
  }

  async function uploadFiles(files: File[]): Promise<void> {
    if (files.length === 0) return;
    uploadBatches.value++;
    try {
      const parent = state.currentFolderId.value;
      await uploadBatch(files, (file) => uploadFile(file, parent));
    } finally {
      await finishBatch();
    }
  }

  async function uploadFolderSources(sources: FolderUploadSourceFile[]): Promise<void> {
    if (sources.length === 0) return;
    let tree;
    try {
      tree = buildFolderUploadTree(parseDirectorySources(sources));
    } catch (cause) {
      state.error.value = cause instanceof Error ? cause.message : 'A seleção de pasta é inválida.';
      return;
    }
    uploadBatches.value++;
    const rootParentId = state.currentFolderId.value;
    const rootName = (sources[0]?.relativePath ?? '').split('/').filter(Boolean)[0] ?? 'Pasta';
    const group = {
      id: nextGroupId++,
      label: `Pasta ${rootName}`,
    };
    try {
      const folderIds = new Map<string, number>();
      for (const node of tree.nodes) {
        if (signal.aborted) return;
        const parentId = node.parentClientRef
          ? (folderIds.get(node.parentClientRef) ?? rootParentId)
          : rootParentId;
        const folder = await pubshareApi.createFolder(node.name, parentId);
        folderIds.set(node.clientRef, folder.id);
      }
      await uploadBatch(tree.files, async (entry) => {
        const parentId = entry.folderClientRef
          ? (folderIds.get(entry.folderClientRef) ?? rootParentId)
          : rootParentId;
        await uploadFile(entry.file, parentId, group);
      });
    } catch {
      state.error.value = 'Não foi possível importar a pasta.';
    } finally {
      await finishBatch();
    }
  }

  async function uploadFile(
    file: File,
    parentId: number | null,
    group?: { id: number; label: string },
  ) {
    if (signal.aborted) return;
    const upload = reactive<UploadState>({
      id: nextId++,
      name: file.name,
      sizeBytes: file.size,
      status: 'uploading',
      progress: 0,
      groupId: group?.id,
      groupLabel: group?.label,
    });
    uploads.value.push(upload);
    const job = createUploadTask(upload, transcodeSlot, state);
    active.set(upload.id, job);
    try {
      await job.run(file, parentId);
    } finally {
      active.delete(upload.id);
    }
  }

  return {
    uploads,
    uploading,
    activeUploads,
    uploadGroups,
    expandedUploadGroups,
    ungroupedUploads,
    toggleUploadGroup,
    isUploadActive,
    uploadStatusLabel,
    toggleUploadPause,
    cancelUpload,
    uploadFiles,
    uploadFolderSources,
    clearUploads,
  };
}
