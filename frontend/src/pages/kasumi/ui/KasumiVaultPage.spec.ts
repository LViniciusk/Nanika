import { computed, nextTick, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { describe, expect, it, vi } from 'vitest';
import { PAPIRUS_FOLDER_PALETTES } from '@/shared/lib/papirus';
import { driveState } from '@/entities/drive-entry/model/drive-state';
import { CommitOriginOperation } from '@/entities/kasumi/model/types';
import type { KasumiConfigResponse, KasumiVaultRecord } from '@/entities/kasumi/api/kasumi-api';
import type {
  KasumiBreadcrumb,
  KasumiTransferProgress,
  KasumiTreeEntry,
  KasumiVaultSession,
} from '@/entities/kasumi/model/kasumi-vault-state';
import KasumiVaultPage from './KasumiVaultPage.vue';

const PHRASE = 'frase de teste do cofre';
const SALT = 'salt de teste do cofre';

function createMockSession(extraVideos = 0): KasumiVaultSession {
  const config = ref<KasumiConfigResponse | null>({
    enabled: true,
    configured: true,
    service_account_email: 'nanika-kasumi-reader@test.iam.gserviceaccount.com',
  });
  const vaults = ref<KasumiVaultRecord[]>([
    {
      id: 1,
      name: 'Desktop Vault',
      root_folder_id: '1AbCDefGhIjkLmNoPqRsTuVwXyZ123456',
      created_at: '2026-11-24T00:00:00Z',
    },
  ]);
  const activeVault = ref<KasumiVaultRecord | null>(null);
  const unlocked = ref(false);
  const loading = ref(false);
  const unlocking = ref(false);
  const error = ref<string | null>(null);
  const activeCommit = ref<{
    height: bigint;
    createdAtSec: bigint;
    parents: string[];
    tree: { rows: [] };
    storage: { packedBlobs: []; chunkedFiles: [] };
    authorship: {
      operation: CommitOriginOperation;
      machineId: Uint8Array;
      machineName: string;
    };
  } | null>(null);
  const currentPath = ref('');
  const searchQuery = ref('');
  const transferProgress = ref<KasumiTransferProgress | null>(null);

  const sampleEntries: KasumiTreeEntry[] = [
    {
      name: 'videos',
      path: 'videos',
      sizeBytes: 0,
      mtimeMs: 0,
      isDirectory: true,
      storageKind: 'dir',
      row: {
        path: 'videos',
        hash: new Uint8Array(32).fill(3),
        hashHex: '03'.repeat(32),
        size: 0n,
        mtimeNs: 0n,
        isDirectory: true,
      },
    },
    {
      name: 'clip.mp4',
      path: 'videos/clip.mp4',
      sizeBytes: 1024,
      mtimeMs: 0,
      isDirectory: false,
      storageKind: 'packed',
      row: {
        path: 'videos/clip.mp4',
        hash: new Uint8Array(32).fill(4),
        hashHex: '04'.repeat(32),
        size: 1024n,
        mtimeNs: 0n,
        isDirectory: false,
      },
    },
    {
      name: 'notes.txt',
      path: 'notes.txt',
      sizeBytes: 12,
      mtimeMs: 0,
      isDirectory: false,
      storageKind: 'packed',
      row: {
        path: 'notes.txt',
        hash: new Uint8Array(32).fill(1),
        hashHex: '01'.repeat(32),
        size: 12n,
        mtimeNs: 0n,
        isDirectory: false,
      },
    },
    {
      name: 'backup.iso',
      path: 'backup.iso',
      sizeBytes: 1024 * 1024 * 12,
      mtimeMs: 0,
      isDirectory: false,
      storageKind: 'chunked',
      row: {
        path: 'backup.iso',
        hash: new Uint8Array(32).fill(2),
        hashHex: '02'.repeat(32),
        size: BigInt(1024 * 1024 * 12),
        mtimeNs: 0n,
        isDirectory: false,
      },
    },
  ];

  const video = sampleEntries[1]!;
  for (let index = 0; index < extraVideos; index += 1) {
    const name = `video-${index}.mp4`;
    const path = `videos/${name}`;
    const hash = new Uint8Array(32).fill(index + 16);
    const hashHex = (index + 16).toString(16).repeat(32);
    sampleEntries.push({
      ...video,
      name,
      path,
      storageKind: 'loose',
      row: { ...video.row, path, hash, hashHex },
    });
  }

  if (extraVideos > 0) {
    const folder = sampleEntries[0]!;
    sampleEntries.push(
      {
        ...folder,
        name: 'nested',
        path: 'videos/nested',
        row: { ...folder.row, path: 'videos/nested' },
      },
      {
        ...video,
        name: 'deep.mp4',
        path: 'videos/nested/deep.mp4',
        storageKind: 'loose',
        row: { ...video.row, path: 'videos/nested/deep.mp4', hashHex: 'ab'.repeat(32) },
      },
      {
        ...video,
        name: 'featured.mp4',
        path: 'featured.mp4',
        storageKind: 'loose',
        row: { ...video.row, path: 'featured.mp4', hashHex: 'ef'.repeat(32) },
      },
    );
  }

  function getFolderEntries(path: string) {
    const prefix = path ? `${path}/` : '';
    return sampleEntries.filter((e) => {
      if (!e.path.startsWith(prefix)) return false;
      const rest = e.path.slice(prefix.length);
      return rest.length > 0 && !rest.includes('/');
    });
  }

  const allEntries = computed(() => sampleEntries);

  const currentEntries = computed(() => {
    const q = searchQuery.value.trim().toLowerCase();
    if (q) {
      return sampleEntries.filter((e) => e.name.toLowerCase().includes(q));
    }
    return getFolderEntries(currentPath.value);
  });

  const breadcrumbs = computed<KasumiBreadcrumb[]>(() => {
    const segments = currentPath.value.split('/').filter(Boolean);
    return [
      { name: activeVault.value?.name || 'Kasumi Vault', path: '' },
      ...segments.map((name, index) => ({ name, path: segments.slice(0, index + 1).join('/') })),
    ];
  });

  return {
    config,
    vaults,
    activeVault,
    unlocked,
    loading,
    unlocking,
    error,
    activeCommit,
    currentPath,
    searchQuery,
    transferProgress,
    currentEntries,
    allEntries,
    breadcrumbs,
    loadConfig: vi.fn(async () => config.value!),
    loadVaults: vi.fn(async () => vaults.value),
    linkVault: vi.fn(async (folder: string, name?: string, iconColor?: string) => {
      const created: KasumiVaultRecord = {
        id: 2,
        name: name || 'Novo Cofre',
        root_folder_id: folder,
        created_at: '2026-11-24T00:00:00Z',
        icon_color: iconColor,
      };
      vaults.value = [...vaults.value, created];
      return created;
    }),
    deleteVault: vi.fn(async (id: number) => {
      vaults.value = vaults.value.filter((v) => v.id !== id);
    }),
    unlockWithPassword: vi.fn(async (vault: KasumiVaultRecord) => {
      activeVault.value = vault;
      activeCommit.value = {
        height: 4n,
        createdAtSec: 100n,
        parents: [],
        tree: { rows: [] },
        storage: { packedBlobs: [], chunkedFiles: [] },
        authorship: {
          operation: CommitOriginOperation.Sync,
          machineId: new Uint8Array(16),
          machineName: 'dev-pc',
        },
      };
      unlocked.value = true;
    }),
    lock: vi.fn(() => {
      unlocked.value = false;
      activeVault.value = null;
      activeCommit.value = null;
    }),
    navigateTo: vi.fn((path: string) => {
      currentPath.value = path;
    }),
    navigateUp: vi.fn(),
    setSearchQuery: vi.fn((q: string) => {
      searchQuery.value = q;
    }),
    getFolderEntries,
    warmWindow: vi.fn(),
    saveChunkedFile: vi.fn(),
    readFileBytes: vi.fn(async () => new TextEncoder().encode('hello kasumi')),
    readFileBlob: vi.fn(async () => new Blob(['hello kasumi'])),
    getChunkedFileEntry: vi.fn(() => null),
    readCachedThumbnail: vi.fn(async () => null),
    cacheThumbnail: vi.fn(async () => {}),
    readVideoPrefix: vi.fn(async () => new Uint8Array()),
    readVideoThumbnailChunk: vi.fn(async () => new Uint8Array()),
    readFastCdcChunk: vi.fn(async () => new Uint8Array()),
  };
}

async function mountKasumiPage(
  session: KasumiVaultSession,
  options: { embedded?: boolean; path?: string; attachTo?: HTMLElement } = {},
) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/drive/home', component: { template: '<div />' } },
      { path: '/kasumi/:vaultId?', component: KasumiVaultPage },
    ],
  });
  await router.push(options.path ?? '/kasumi');
  await router.isReady();
  const wrapper = mount(KasumiVaultPage, {
    attachTo: options.attachTo,
    props: { session, embedded: options.embedded ?? false },
    global: { plugins: [router] },
  });
  await flushPromises();
  return wrapper;
}

describe('KasumiVaultPage', () => {
  it.each([
    { trigger: '.command-btn[title="Vincular cofre Kasumi"]', event: 'click', label: 'Vincular' },
    { trigger: '.vault-card', event: 'dblclick', label: 'Desbloquear' },
  ])(
    'traps focus in the $label dialog and restores it on Escape',
    async ({ trigger, event, label }) => {
      const session = createMockSession();
      const wrapper = await mountKasumiPage(session, { attachTo: document.body });
      try {
        const opener = wrapper.get(trigger);
        await opener.trigger(event);
        const selector = `[role="dialog"][aria-label="${label} cofre Kasumi"]`;
        const dialog = wrapper.get(selector);
        const first = dialog.get('.close-btn');
        const last = dialog.get('button[type="submit"]');
        expect(document.activeElement).toBe(dialog.get('input').element);
        (first.element as HTMLElement).focus();
        await first.trigger('keydown', { key: 'Tab', shiftKey: true });
        expect(document.activeElement).toBe(last.element);
        await last.trigger('keydown', { key: 'Tab' });
        expect(document.activeElement).toBe(first.element);
        await first.trigger('keydown', { key: 'Escape' });
        expect(wrapper.find(selector).exists()).toBe(false);
        expect(document.activeElement).toBe(opener.element);
        expect(session.linkVault).not.toHaveBeenCalled();
        expect(session.unlockWithPassword).not.toHaveBeenCalled();
      } finally {
        wrapper.unmount();
      }
    },
  );

  it.each(['Vincular', 'Desbloquear', 'Remover'])(
    'dismisses the %s dialog only after a complete backdrop gesture',
    async (action) => {
      const wrapper = await mountKasumiPage(createMockSession(), { embedded: true });
      try {
        if (action === 'Desbloquear') {
          await wrapper.get('.vault-card').trigger('dblclick');
        } else {
          const target = action === 'Vincular' ? '.kasumi-vaults-view' : '.vault-card';
          await wrapper.get(target).trigger('contextmenu', { clientX: 120, clientY: 140 });
          const item = wrapper
            .findAll('.kasumi-context-item')
            .find((button) => button.text().includes(action));
          expect(item).toBeDefined();
          await item!.trigger('click');
        }

        const backdrop = wrapper.get('.dialog-backdrop');
        const dialog = backdrop.get('[role="dialog"]');
        const pointer = { button: 0, isPrimary: true, pointerId: 1, pointerType: 'mouse' };
        async function clickBackdrop(): Promise<void> {
          backdrop.element.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
          await nextTick();
        }
        await dialog.trigger('pointerdown', pointer);
        await backdrop.trigger('pointerup', pointer);
        await clickBackdrop();
        expect(wrapper.find('.dialog-backdrop').exists()).toBe(true);

        await backdrop.trigger('pointerdown', pointer);
        await dialog.trigger('pointerup', pointer);
        await clickBackdrop();
        expect(wrapper.find('.dialog-backdrop').exists()).toBe(true);

        await backdrop.trigger('pointerdown', pointer);
        await backdrop.trigger('pointercancel', pointer);
        await clickBackdrop();
        expect(wrapper.find('.dialog-backdrop').exists()).toBe(true);

        await backdrop.trigger('pointerdown', pointer);
        await backdrop.trigger('pointerup', pointer);
        await clickBackdrop();
        expect(wrapper.find('.dialog-backdrop').exists()).toBe(false);
      } finally {
        wrapper.unmount();
      }
    },
  );

  it('prefetches folder covers and direct child thumbnails before opening the folder', async () => {
    const session = createMockSession(8);
    const thumbnail = 'data:image/webp;base64,AA==';
    vi.mocked(session.readCachedThumbnail).mockResolvedValue(thumbnail);
    const wrapper = await mountKasumiPage(session, { embedded: true });
    try {
      await session.unlockWithPassword(session.vaults.value[0]!, PHRASE, SALT);
      await flushPromises();

      expect(session.currentPath.value).toBe('');
      expect(wrapper.find('.folder-thumbnail-image').exists()).toBe(false);
      expect(wrapper.find('.folder-papirus-icon').attributes('data-icon-name')).toBe('folder');
      expect(wrapper.get('.video-card .file-thumbnail-image').attributes('src')).toBe(thumbnail);
      const hashesRead = vi.mocked(session.readCachedThumbnail).mock.calls.map(([hash]) => hash);
      expect(hashesRead).toHaveLength(9);
      expect(hashesRead).toContain('17'.repeat(32));
      expect(hashesRead).toContain('ef'.repeat(32));
      expect(hashesRead).not.toContain('ab'.repeat(32));
      expect(session.readVideoPrefix).not.toHaveBeenCalled();

      session.navigateTo('videos');
      await flushPromises();
      expect(wrapper.find('.folder-papirus-icon').attributes('data-icon-name')).toBe('folder');
      expect(wrapper.findAll('.video-card')).toHaveLength(9);
      expect(
        vi
          .mocked(session.readCachedThumbnail)
          .mock.calls.slice(9)
          .map(([hash]) => hash),
      ).toEqual(['ab'.repeat(32)]);
    } finally {
      wrapper.unmount();
    }
  });

  it('limits preview work in a folder of 10,000 videos and follows scroll jumps', async () => {
    const session = createMockSession(10000);
    const cache = vi
      .mocked(session.readCachedThumbnail)
      .mockResolvedValue('data:image/webp;base64,AA==');
    const wrapper = await mountKasumiPage(session, { embedded: true });
    try {
      session.navigateTo('videos');
      await session.unlockWithPassword(session.vaults.value[0]!, PHRASE, SALT);
      await flushPromises();
      const initial = cache.mock.calls.length;
      const hints = vi.mocked(session.warmWindow);
      const first = hints.mock.calls.at(-1)?.[0][0]?.path;
      expect(first).toBeTruthy();
      expect(initial).toBeGreaterThan(0);
      expect(initial).toBeLessThan(100);
      const grid = wrapper.get('.grid-layout');
      grid.element.scrollTop = 220000;
      await grid.trigger('scroll');
      await flushPromises();
      expect(cache.mock.calls.length).toBeGreaterThan(initial);
      expect(hints.mock.calls.at(-1)?.[0][0]?.path).not.toBe(first);
      expect(cache.mock.calls.length).toBeLessThan(200);
      expect(session.readVideoPrefix).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it('limits background prefix requests to the background budget and pauses them for playback', async () => {
    const session = createMockSession(8);
    const requests: { signal: AbortSignal; resolve: (bytes: Uint8Array) => void }[] = [];
    vi.mocked(session.readCachedThumbnail).mockImplementation(async (hash) =>
      hash === 'ab'.repeat(32) || hash === '17'.repeat(32) ? 'data:image/webp;base64,AA==' : null,
    );
    vi.mocked(session.readVideoPrefix).mockImplementation(
      (_row, signal) =>
        new Promise((resolve) => {
          requests.push({ signal, resolve });
          signal.addEventListener('abort', () => resolve(new Uint8Array()), { once: true });
        }),
    );
    const wrapper = await mountKasumiPage(session, { embedded: true });
    try {
      session.navigateTo('videos');
      await session.unlockWithPassword(session.vaults.value[0]!, PHRASE, SALT);
      await flushPromises();

      const cards = wrapper.findAll('.file-list-container .video-card');
      expect(cards).toHaveLength(9);
      expect(cards.some((card) => card.find('.thumbnail-icon').exists())).toBe(true);
      expect(requests).toHaveLength(4);
      requests[0]!.resolve(new Uint8Array());
      await flushPromises();
      expect(requests).toHaveLength(5);

      await cards[1]!.trigger('dblclick');
      expect(requests.slice(1).every(({ signal }) => signal.aborted)).toBe(true);
      await flushPromises();
      expect(requests).toHaveLength(5);
    } finally {
      wrapper.unmount();
    }
  });

  it('omits standalone Service Account banner, displays it inside link modal, and links a new vault', async () => {
    const session = createMockSession();
    const wrapper = await mountKasumiPage(session);

    expect(wrapper.text()).toContain('Desktop Vault');

    const linkBtn = wrapper
      .findAll('.explorer-commandbar .command-btn')
      .find((btn) => btn.text().includes('Vincular cofre'))!;
    await linkBtn.trigger('click');
    const modal = wrapper.find('[aria-label="Vincular cofre Kasumi"]');
    expect(modal.exists()).toBe(true);
    expect(modal.text()).toContain('nanika-kasumi-reader@test.iam.gserviceaccount.com');

    const inputs = modal.findAll('input');
    await inputs[0]!.setValue('1XYZFolderId0123456789');
    await inputs[1]!.setValue('Trabalho');
    await modal.find('form').trigger('submit');
    await flushPromises();

    expect(session.linkVault).toHaveBeenCalledWith('1XYZFolderId0123456789', 'Trabalho');
  });

  it('unlocks vault with a phrase and salt, renders DriveFileList/MediaViewer, filters search, and locks cleanly', async () => {
    const session = createMockSession();
    const wrapper = await mountKasumiPage(session);

    const tile = wrapper.get('.vault-card');
    expect(tile.get('.vault-name').text()).toBe(session.vaults.value[0]!.name);
    expect(tile.find('.vault-sync-icon').attributes('data-icon-name')).toBe('folder-sync');
    expect(tile.find('.vault-lock-badge').exists()).toBe(true);
    await tile.trigger('dblclick');
    const modal = wrapper.find('[aria-label="Desbloquear cofre Kasumi"]');
    expect(modal.exists()).toBe(true);

    expect(modal.findAll('input').map((input) => input.attributes('name'))).toEqual([
      'phrase',
      'salt',
    ]);
    await modal.get('[name="phrase"]').setValue(PHRASE);
    await modal.get('[name="salt"]').setValue(SALT);
    await modal.find('form').trigger('submit');
    await flushPromises();

    expect(session.unlockWithPassword).toHaveBeenCalledWith(
      session.vaults.value[0],
      PHRASE,
      SALT,
      expect.any(AbortSignal),
    );
    expect(wrapper.find('.file-list-container').exists()).toBe(true);
    expect(wrapper.text()).toContain('notes.txt');
    expect(wrapper.text()).toContain('backup.iso');

    // Folders render uniformly with clean Papirus icons (no folder content cover badges)
    const videosFolderCard = wrapper
      .findAll('.file-list-container .selectable-item')
      .find((el) => el.text().includes('videos'))!;
    expect(videosFolderCard.find('.folder-thumbnail-generic').exists()).toBe(false);
    expect(videosFolderCard.find('.folder-papirus-icon').attributes('data-icon-name')).toBe(
      'folder',
    );

    const notesItem = wrapper
      .findAll('.file-list-container .selectable-item')
      .find((el) => el.text().includes('notes.txt'))!;
    await notesItem.trigger('dblclick');
    expect(wrapper.find('.player-backdrop').exists()).toBe(false);

    await videosFolderCard.trigger('dblclick');
    await flushPromises();
    const clip = wrapper
      .findAll('.file-list-container .selectable-item')
      .find((el) => el.text().includes('clip.mp4'))!;
    await clip.trigger('dblclick');
    await vi.waitFor(() => expect(wrapper.find('.player-backdrop').exists()).toBe(true), {
      timeout: 4_000,
    });
    await wrapper.get('[aria-label="Fechar player"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('.player-backdrop').exists()).toBe(false);
    await wrapper
      .findAll('.address-bar .address-segment')
      .find((btn) => btn.text() === session.vaults.value[0]!.name)!
      .trigger('click');
    await flushPromises();

    // Filter search through DriveShell address/search bar bound to kasumiDriveState
    await wrapper.find('[data-explorer-search]').setValue('backup');
    expect(session.setSearchQuery).toHaveBeenCalledWith('backup');
    expect(wrapper.findAll('.file-list-container .selectable-item')).toHaveLength(1);

    // Click Kasumi breadcrumb to return to vault list without locking
    const kasumiCrumb = wrapper
      .findAll('.address-bar .address-segment')
      .find((btn) => btn.text() === 'Kasumi')!;
    await kasumiCrumb.trigger('click');
    await flushPromises();
    expect(session.lock).not.toHaveBeenCalled();
    expect(wrapper.find('.vault-card .vault-lock-badge').exists()).toBe(false);

    // Re-open unlocked vault without password prompt
    await wrapper.get('.vault-card').trigger('dblclick');
    await flushPromises();
    expect(wrapper.find('[aria-label="Desbloquear cofre Kasumi"]').exists()).toBe(false);
    expect(wrapper.find('.file-list-container').exists()).toBe(true);

    // Lock vault from topbar lock button next to profile avatar
    await wrapper.find('[aria-label="Trancar cofre Kasumi"]').trigger('click');
    expect(session.lock).toHaveBeenCalled();
  });

  it('shows progress while an unlock is pending and prevents duplicate submissions', async () => {
    const session = createMockSession();
    let finishUnlock!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishUnlock = resolve;
    });
    vi.mocked(session.unlockWithPassword).mockImplementationOnce(async () => {
      session.unlocking.value = true;
      try {
        await pending;
      } finally {
        session.unlocking.value = false;
      }
    });
    const wrapper = await mountKasumiPage(session, { embedded: true });

    await wrapper.get('.vault-card').trigger('dblclick');
    const modal = wrapper.get('[aria-label="Desbloquear cofre Kasumi"]');
    await modal.get('input[name="phrase"]').setValue(PHRASE);
    await modal.get('input[name="salt"]').setValue(SALT);
    await modal.get('form').trigger('submit');

    expect(modal.find('.spinner-small').exists()).toBe(true);
    const submit = modal.get('button[type="submit"]');
    expect(submit.text()).toBe('');
    expect(submit.attributes('aria-label')).toBe('Descriptografando…');
    expect(submit.attributes('disabled')).toBeDefined();
    await modal.get('form').trigger('submit');
    expect(session.unlockWithPassword).toHaveBeenCalledTimes(1);

    await modal.get('.close-btn').trigger('click');
    const signal = vi.mocked(session.unlockWithPassword).mock.calls[0]![3]!;
    expect(signal.aborted).toBe(true);
    finishUnlock();
    await flushPromises();
    expect(wrapper.find('[aria-label="Desbloquear cofre Kasumi"]').exists()).toBe(false);
    expect(wrapper.find('.file-list-container').exists()).toBe(false);
  });

  it('hides lock badge when unlocked and locks vault from context menu', async () => {
    const session = createMockSession();
    const wrapper = await mountKasumiPage(session, { embedded: true });
    try {
      expect(wrapper.find('.vault-card .vault-lock-badge').exists()).toBe(true);
      await session.unlockWithPassword(session.vaults.value[0]!, PHRASE, SALT);
      wrapper.vm.showVaultList();
      await flushPromises();
      expect(wrapper.find('.vault-card .vault-lock-badge').exists()).toBe(false);

      await wrapper.get('.vault-card').trigger('contextmenu', { clientX: 200, clientY: 220 });
      const lockItem = wrapper
        .findAll('.kasumi-context-menu .kasumi-context-item')
        .find((el) => el.text().includes('Trancar cofre'))!;
      await lockItem.trigger('click');
      expect(session.lock).toHaveBeenCalledOnce();
      expect(wrapper.find('.vault-card .vault-lock-badge').exists()).toBe(true);
    } finally {
      wrapper.unmount();
    }
  });

  it('replaces an unknown vault URL after loading the list', async () => {
    const wrapper = await mountKasumiPage(createMockSession(), { path: '/kasumi/999999' });
    expect(wrapper.vm.$route.path).toBe('/kasumi');
    expect(wrapper.find('[aria-label="Desbloquear cofre Kasumi"]').exists()).toBe(false);
  });

  it('uses the account storage summary in the standalone sidebar', async () => {
    const originalQuota = driveState.quota.value;
    const loadQuota = vi.spyOn(driveState, 'loadQuota').mockImplementation(async () => {
      driveState.quota.value = {
        ...originalQuota,
        gdriveUsedBytes: 10 * 1024 ** 3,
        gdriveMaxBytes: 400 * 1024 ** 3,
      };
    });
    const loadTargets = vi.spyOn(driveState, 'loadStorageTargets').mockResolvedValue();
    try {
      const wrapper = await mountKasumiPage(createMockSession());
      expect(wrapper.text()).toContain('10 GB de 400 GB');
      wrapper.unmount();
    } finally {
      driveState.quota.value = originalQuota;
      loadQuota.mockRestore();
      loadTargets.mockRestore();
    }
  });

  it('supports embedded mode without DriveShell and emits drive-state and unlocked-change', async () => {
    const session = createMockSession();
    const wrapper = await mountKasumiPage(session, { embedded: true });

    expect(wrapper.find('.kasumi-page.embedded').exists()).toBe(true);
    expect(wrapper.find('.explorer-shell').exists()).toBe(false);
    expect(wrapper.emitted('drive-state')?.length).toBeGreaterThanOrEqual(1);
    expect(wrapper.emitted('unlocked-change')?.[0]).toEqual([false]);

    await wrapper.get('.vault-card').trigger('dblclick');
    const modal = wrapper.find('[aria-label="Desbloquear cofre Kasumi"]');
    expect(modal.findAll('input').map((input) => input.attributes('name'))).toEqual([
      'phrase',
      'salt',
    ]);
    await modal.get('[name="phrase"]').setValue(PHRASE);
    await modal.get('[name="salt"]').setValue(SALT);
    await modal.find('form').trigger('submit');
    await flushPromises();

    expect(wrapper.emitted('unlocked-change')?.at(-1)).toEqual([true]);
    expect(wrapper.emitted('url-change')?.at(-1)).toEqual(['/kasumi/1', false]);
    expect(wrapper.find('.file-list-container').exists()).toBe(true);

    const videosFolder = wrapper
      .findAll('.file-list-container .selectable-item')
      .find((el) => el.text().includes('videos'))!;
    await videosFolder.trigger('contextmenu', { clientX: 200, clientY: 220 });
    const folderMenu = wrapper.get('[aria-label="Ações de videos"]');
    expect(folderMenu.findAll('button')).toHaveLength(1);
    const openFolder = folderMenu.get('button');
    expect(openFolder.text()).toContain('Abrir');
    await openFolder.trigger('click');
    await flushPromises();
    expect(wrapper.find('[aria-label="Ações de videos"]').exists()).toBe(false);
    expect(session.navigateTo).toHaveBeenCalledWith('videos');
    expect(wrapper.emitted('url-change')?.at(-1)).toEqual(['/kasumi/1/videos', false]);
  });

  it('opens right-click context menu for background (Vincular cofre) and vault cards (Desbloquear / Remover)', async () => {
    const session = createMockSession();
    const wrapper = await mountKasumiPage(session, { embedded: true });

    await wrapper.get('.kasumi-vaults-view').trigger('contextmenu', { clientX: 120, clientY: 140 });
    const bgMenu = wrapper.get('.kasumi-context-menu');
    const bgItems = bgMenu.findAll('.kasumi-context-item').map((el) => el.text());
    expect(bgItems.some((label) => label.includes('Vincular cofre'))).toBe(true);
    expect(bgItems.some((label) => label.includes('Desbloquear'))).toBe(false);
    await bgMenu.get('.kasumi-context-item').trigger('click');
    expect(wrapper.find('[aria-label="Vincular cofre Kasumi"]').exists()).toBe(true);
    await wrapper.get('[aria-label="Vincular cofre Kasumi"] .close-btn').trigger('click');

    await wrapper.get('.vault-card').trigger('contextmenu', { clientX: 200, clientY: 220 });
    const vaultMenu = wrapper.get('.kasumi-context-menu');
    const vaultItems = vaultMenu.findAll('.kasumi-context-item');
    expect(vaultItems.map((el) => el.text()).join(' | ')).toContain('Desbloquear');
    expect(vaultItems.map((el) => el.text()).join(' | ')).toContain('Remover');
    await vaultItems.find((el) => el.text().includes('Desbloquear'))!.trigger('click');
    expect(wrapper.find('[aria-label="Desbloquear cofre Kasumi"]').exists()).toBe(true);
    await wrapper.get('[aria-label="Desbloquear cofre Kasumi"] .close-btn').trigger('click');

    await wrapper.get('.vault-card').trigger('contextmenu', { clientX: 200, clientY: 220 });
    await wrapper
      .findAll('.kasumi-context-menu .kasumi-context-item')
      .find((el) => el.text().includes('Remover'))!
      .trigger('click');
    expect(session.deleteVault).not.toHaveBeenCalled();

    const confirmDialog = wrapper.find('[aria-label="Remover cofre Kasumi"]');
    expect(confirmDialog.exists()).toBe(true);
    await confirmDialog.find('.kasumi-btn.danger').trigger('click');
    await flushPromises();
    expect(session.deleteVault).toHaveBeenCalledWith(1);
  });

  it('navigates to the parent from the .. entry and hides it at the vault root and in search', async () => {
    const session = createMockSession(1);
    const wrapper = await mountKasumiPage(session, { embedded: true });
    const parent = '[data-item-key="folder--9999"]';
    try {
      await session.unlockWithPassword(session.vaults.value[0]!, PHRASE, SALT);
      await flushPromises();
      expect(wrapper.find(parent).exists()).toBe(false);

      session.navigateTo('videos/nested');
      await flushPromises();
      expect(wrapper.get('.file-list-container .selectable-item').attributes('data-item-key')).toBe(
        'folder--9999',
      );
      expect(wrapper.get(parent).attributes('aria-label')).toBe('..');

      session.setSearchQuery('deep');
      await flushPromises();
      expect(wrapper.find(parent).exists()).toBe(false);
      session.setSearchQuery('');
      await flushPromises();

      await wrapper.get(parent).trigger('dblclick');
      expect(session.currentPath.value).toBe('videos');
      expect(wrapper.emitted('url-change')?.at(-1)).toEqual(['/kasumi/1/videos', false]);

      await wrapper.get(parent).trigger('dblclick');
      expect(session.currentPath.value).toBe('');
      expect(wrapper.emitted('url-change')?.at(-1)).toEqual(['/kasumi/1', false]);
      expect(wrapper.find(parent).exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it('matches Drive grid layout without Kasumi headers and uses single-click selection / double-click open', async () => {
    const session = createMockSession();
    session.vaults.value.push(
      {
        id: 2,
        name: 'Legacy Teal',
        root_folder_id: '2AbCDefGhIjkLmNoPqRsTuVwXyZ123456',
        created_at: '2026-11-25T00:00:00Z',
        icon_color: 'teal',
      },
      {
        id: 3,
        name: 'Code Violet',
        root_folder_id: '3AbCDefGhIjkLmNoPqRsTuVwXyZ123456',
        created_at: '2026-11-26T00:00:00Z',
        icon_color: 'folder-code:violet',
      },
    );
    const wrapper = await mountKasumiPage(session, { embedded: true });
    try {
      const sortBtn = wrapper.get('.grid-sort-header .sort-dropdown-btn');
      expect(sortBtn.text()).toContain('Nome');
      expect(sortBtn.get('.sort-icon-small').text()).toBe('arrow_upward');

      const cards = wrapper.findAll('.vault-card');
      expect(cards).toHaveLength(3);
      expect(cards.map((card) => card.get('.vault-name').text())).toEqual([
        'Code Violet',
        'Desktop Vault',
        'Legacy Teal',
      ]);
      expect(cards[0]!.find('.vault-sync-icon').attributes('data-icon-name')).toBe('folder-code');
      expect(
        decodeURIComponent(cards[0]!.find('.vault-sync-icon img').attributes('src') ?? ''),
      ).toContain(PAPIRUS_FOLDER_PALETTES.violet!.front);
      expect(cards[1]!.find('.vault-sync-icon').attributes('data-icon-name')).toBe('folder-sync');
      expect(cards[2]!.find('.vault-sync-icon').attributes('data-icon-name')).toBe('folder-sync');
      expect(
        decodeURIComponent(cards[2]!.find('.vault-sync-icon img').attributes('src') ?? ''),
      ).toContain(PAPIRUS_FOLDER_PALETTES.teal!.front);

      await sortBtn.trigger('click');
      expect(sortBtn.get('.sort-icon-small').text()).toBe('arrow_downward');
      expect(wrapper.findAll('.vault-card').map((card) => card.get('.vault-name').text())).toEqual([
        'Legacy Teal',
        'Desktop Vault',
        'Code Violet',
      ]);

      await sortBtn.trigger('click');
      const sortedAscCards = wrapper.findAll('.vault-card');
      await sortedAscCards[0]!.trigger('click');
      expect(sortedAscCards[0]!.classes()).toContain('selected');
      expect(sortedAscCards[0]!.attributes('aria-selected')).toBe('true');
      expect(wrapper.find('[aria-label="Desbloquear cofre Kasumi"]').exists()).toBe(false);

      await wrapper.get('.kasumi-vaults-view').trigger('click');
      expect(sortedAscCards[0]!.classes()).not.toContain('selected');

      await sortedAscCards[0]!.trigger('click');
      expect(sortedAscCards[0]!.classes()).toContain('selected');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await flushPromises();
      expect(sortedAscCards[0]!.classes()).not.toContain('selected');

      await sortedAscCards[0]!.trigger('click');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await flushPromises();
      expect(wrapper.find('[aria-label="Desbloquear cofre Kasumi"]').exists()).toBe(true);
    } finally {
      wrapper.unmount();
    }
  });

  it('lets users pick any folder icon style and color when linking a new Kasumi vault', async () => {
    const session = createMockSession();
    const wrapper = await mountKasumiPage(session, { embedded: true });

    await wrapper.get('.kasumi-vaults-view').trigger('contextmenu', { clientX: 120, clientY: 140 });
    await wrapper.get('.kasumi-context-menu .kasumi-context-item').trigger('click');

    const dialog = wrapper.get('[aria-label="Vincular cofre Kasumi"]');
    await dialog.get('input[placeholder*="drive.google.com"]').setValue('folder-color-test');
    await dialog.get('input[placeholder*="Backup Desktop"]').setValue('Cofre Teal');

    const codeStyleBtn = dialog
      .findAll('.picker-icon-tile')
      .find((btn) => btn.text().includes('Código'))!;
    await codeStyleBtn.trigger('click');
    await dialog.get('[aria-label="teal"]').trigger('click');
    expect(dialog.get('.picker-preview-name').text()).toBe('Código · Teal');

    await dialog.get('form').trigger('submit');
    await flushPromises();
    expect(session.linkVault).toHaveBeenCalledWith(
      'folder-color-test',
      'Cofre Teal',
      'folder-code:teal',
    );
    const card = wrapper.get('.vault-card[aria-label="Cofre Teal (bloqueado)"]');
    const icon = card.get('.vault-sync-icon');
    expect(icon.attributes('data-icon-name')).toBe('folder-code');
    expect(decodeURIComponent(icon.get('img').attributes('src') ?? '')).toContain(
      PAPIRUS_FOLDER_PALETTES.teal!.front,
    );
  });
});
