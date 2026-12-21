import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref, shallowRef } from 'vue';
import { createTransferQueue } from '@/features/file-transfer/model/transfer-queue';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';
import { usePendingUploads } from './pending-uploads';

const { get, decrypt } = vi.hoisted(() => ({ get: vi.fn(), decrypt: vi.fn() }));
vi.mock('@/entities/session/api/auth-session', () => ({
  authSession: { getApiClient: () => ({ get }) },
}));
vi.mock('@/entities/vault/model/vault-session', () => ({
  vaultSession: { decryptMetadataName: decrypt },
}));

function fixture() {
  const queue = createTransferQueue();
  const entries = shallowRef<DriveEntry[]>([]);
  const unlocked = ref(true);
  return { ...usePendingUploads(queue, entries, unlocked), queue, entries, unlocked };
}
const page = {
  pending_uploads: [{ id: 42, encrypted_name: 'test', total_chunks: 4, uploaded_chunks_count: 1 }],
  has_more: false,
};
describe('Drive pending transfer discovery', () => {
  beforeEach(() => {
    get.mockReset().mockResolvedValue(page);
    decrypt.mockReset().mockResolvedValue('example');
  });

  it('coalesces concurrent refreshes and skips already discovered uploads', async () => {
    const { loadPendingUploads, queue } = fixture();
    await Promise.all([loadPendingUploads(), loadPendingUploads()]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(decrypt).toHaveBeenCalledTimes(1);
    await loadPendingUploads();
    expect(queue.transfers.value).toHaveLength(1);
    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(queue.transfers.value[0]).toMatchObject({
      name: 'example',
      progress: 25,
      status: 'paused',
      isRecovery: true,
    });
  });

  it('stops pagination on lock even if the first request ignores cancellation', async () => {
    const { loadPendingUploads, cancelDiscovery, unlocked, queue } = fixture();
    get.mockResolvedValueOnce({ ...page, has_more: true });
    const request = loadPendingUploads();
    unlocked.value = false;
    cancelDiscovery();
    await request;
    expect(get.mock.calls[0]?.[1].signal.aborted).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
    expect(decrypt).not.toHaveBeenCalled();
    expect(queue.transfers.value).toHaveLength(0);
  });

  it('discards late names after switching sessions without clearing the newer request', async () => {
    const { loadPendingUploads, cancelDiscovery, queue } = fixture();
    let release!: (value: string) => void;
    decrypt.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        release = resolve;
      }),
    );
    const first = loadPendingUploads();
    await vi.waitFor(() => expect(decrypt).toHaveBeenCalledOnce());
    cancelDiscovery();
    await loadPendingUploads();
    release('stale');
    await first;
    expect(queue.transfers.value.map((item) => item.name)).toEqual(['example']);
  });

  it('does not recreate uploads that finished while the name was decrypted', async () => {
    const { loadPendingUploads, entries, queue } = fixture();
    decrypt.mockImplementationOnce(() => {
      entries.value = [{ id: 42, kind: 'file' } as DriveEntry];
      return 'finished';
    });
    await loadPendingUploads();
    expect(queue.transfers.value).toEqual([]);
  });
});
