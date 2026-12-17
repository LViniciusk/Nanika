import { ref } from 'vue';
import { expect, it, vi } from 'vitest';
import { createDriveState } from '../src/entities/drive-entry/model/drive-state';
import { createUploadPublisher } from '../src/features/file-transfer/model/upload-publisher';

it('measures sibling checks, publication and reconciliation of 10000 completed uploads', async () => {
  const files = Array.from({ length: 10000 }, (_, i) => ({
    id: i + 1,
    folder_id: 5,
    encrypted_name: 'enc' + i,
    size_bytes: 100,
    encrypted_fdk: 'fdk',
    is_hidden: false,
    storage_provider: 'local',
    external_storage_id: null,
  }));
  const fetchTree = vi.fn(
    async ({ fileLimit, afterId }: { fileLimit: number; afterId: number }) => ({
      folders: [],
      files: files.slice(afterId, afterId + fileLimit),
      has_more: afterId + fileLimit < files.length,
    }),
  );
  const state = createDriveState({
    driveApi: { fetchTree },
    vaultSession: { isUnlocked: ref(true) },
    authSession: {
      onSessionInvalidated: vi.fn(),
      getSessionIdentity: () => ({ userId: 'bench', jti: 'bench' }),
    },
  } as unknown as Parameters<typeof createDriveState>[0]);
  state.entries.value = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1,
    kind: 'file',
    parentId: null,
    encryptedName: 'n' + i,
    decryptedName: 'file-' + i,
    sizeBytes: 1,
  }));
  for (const checks of [100, 1000, 10000]) {
    const start = performance.now();
    for (let i = 0; i < checks; i++) await state.assertNameAvailable('upload-' + i, null);
    console.log(JSON.stringify({ checks, elapsedMs: performance.now() - start }));
  }
  state.entries.value = [];
  const publisher = createUploadPublisher(state.publishUploadedFiles);
  const start = performance.now();
  const cpu = process.cpuUsage();
  for (const file of files)
    publisher.add({
      id: file.id,
      kind: 'file',
      parentId: file.folder_id,
      encryptedName: file.encrypted_name,
      decryptedName: 'entry' + file.id,
      sizeBytes: file.size_bytes,
    });
  publisher.flush();
  expect(state.entries.value).toHaveLength(files.length);
  await state.loadTree();
  const usage = process.cpuUsage(cpu);
  console.log(
    JSON.stringify({
      entries: files.length,
      requests: fetchTree.mock.calls.length,
      elapsedMs: performance.now() - start,
      cpuMs: (usage.user + usage.system) / 1000,
    }),
  );
  expect(state.error.value).toBeNull();
  expect(state.entries.value).toHaveLength(files.length);
  expect(fetchTree).toHaveBeenCalledTimes(20);
});
