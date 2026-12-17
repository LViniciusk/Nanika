import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { computed, nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import DriveShell from './DriveShell.vue';
import { authState } from '@/entities/session/model/auth-state';
import { authSession } from '@/entities/session/api/auth-session';
import {
  clearDraggedDriveEntries,
  setDraggedDriveEntries,
} from '@/features/file-operations/model/drive-drag';
import { createDriveStateMock } from '@/test-utils/drive-state';
import { appConfig } from '@/shared/config/app-config';

const mounted: VueWrapper[] = [];

function mountShell(
  options: {
    locked?: boolean;
    attachTo?: HTMLElement;
    publicMode?: boolean;
    settingsAvailable?: boolean;
    pubshareActive?: boolean;
    pubshareState?: ReturnType<typeof createDriveStateMock>['state'] | null;
    kasumiActive?: boolean;
    kasumiState?: ReturnType<typeof createDriveStateMock>['state'] | null;
    kasumiUnlocked?: boolean;
    kasumiBrowsing?: boolean;
    computerActive?: boolean;
    computerCanGoBack?: boolean;
    computerCanGoForward?: boolean;
    computerCanGoUp?: boolean;
    computerHasTarget?: boolean;
    computerPath?: Array<{ id: number | string | null; name: string; current: boolean }>;
    currentPath?: ReturnType<typeof createDriveStateMock>['state']['currentPath'];
  } = {},
) {
  const mock = createDriveStateMock(
    options.currentPath ? { currentPath: options.currentPath } : {},
  );
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { path: '/login', component: { template: '<div />' } },
      { path: '/pubshare', component: { template: '<div />' } },
    ],
  });
  const wrapper = mount(DriveShell, {
    attachTo: options.attachTo,
    global: { plugins: [router] },
    props: {
      state: mock.state,
      locked: options.locked ?? false,
      publicMode: options.publicMode ?? false,
      settingsAvailable: options.settingsAvailable ?? false,
      pubshareActive: options.pubshareActive ?? false,
      pubshareState: options.pubshareState ?? null,
      kasumiActive: options.kasumiActive ?? false,
      kasumiState: options.kasumiState ?? null,
      kasumiUnlocked: options.kasumiUnlocked ?? false,
      kasumiBrowsing: options.kasumiBrowsing ?? false,
      computerActive: options.computerActive ?? false,
      computerCanGoBack: options.computerCanGoBack ?? false,
      computerCanGoForward: options.computerCanGoForward ?? false,
      computerCanGoUp: options.computerCanGoUp ?? false,
      computerHasTarget: options.computerHasTarget ?? false,
      computerPath: options.computerPath ?? [],
    },
    slots: { default: '<div class="shell-slot">conteúdo</div>' },
  });
  mounted.push(wrapper);
  return { wrapper, mock };
}

beforeEach(() => {
  appConfig.pubshareEnabled = true;
  authState.setUnauthenticated();
  authState.setAuthenticated({ email: 'alice@example.test', name: 'Alice', picture: '' }, true);
  vi.restoreAllMocks();
  vi.spyOn(window, 'alert').mockImplementation(() => undefined);
});

afterEach(() => {
  while (mounted.length) mounted.pop()!.unmount();
  clearDraggedDriveEntries();
});

describe('DriveShell', () => {
  it.each([
    ['Computer', { computerActive: true }],
    ['Kasumi', { kasumiActive: true }],
  ])(
    'draws a selection rectangle on the %s workspace without changing selection',
    async (_, options) => {
      const { wrapper, mock } = mountShell(options);
      mock.state.selectedKeys.value = new Set(['file-20']);

      await wrapper
        .find('.shell-slot')
        .trigger('mousedown', { button: 0, clientX: 10, clientY: 20 });
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 55, clientY: 80 }));
      await wrapper.vm.$nextTick();

      const box = wrapper.get('.selection-box');
      expect(box.attributes('style')).toContain('width: 45px');
      expect(box.attributes('style')).toContain('height: 60px');
      expect(box.attributes('aria-hidden')).toBe('true');
      expect(mock.state.selectedKeys.value).toEqual(new Set(['file-20']));

      window.dispatchEvent(new MouseEvent('mouseup'));
      await wrapper.vm.$nextTick();
      expect(wrapper.find('.selection-box').exists()).toBe(false);
    },
  );

  it('leaves workspace controls and file-list gestures to their own handlers', async () => {
    const { wrapper } = mountShell();
    const workspace = wrapper.get('.shell-slot').element;
    const button = document.createElement('button');
    const fileList = document.createElement('div');
    fileList.className = 'file-list-container';
    workspace.append(button, fileList);

    for (const element of [button, fileList]) {
      element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      await wrapper.vm.$nextTick();
      expect(wrapper.find('.selection-box').exists()).toBe(false);
    }
  });

  it('renders the slot and toolbar navigation with disabled states', async () => {
    const { wrapper, mock } = mountShell();
    expect(wrapper.find('.shell-slot').text()).toBe('conteúdo');
    expect(wrapper.find('[aria-label="Voltar"]').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[aria-label="Avançar"]').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[aria-label="Subir"]').attributes('disabled')).toBeDefined();

    mock.currentFolderId.value = 10;
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[aria-label="Voltar"]').attributes('disabled')).toBeUndefined();
    expect(wrapper.find('[aria-label="Subir"]').attributes('disabled')).toBeUndefined();

    await wrapper.find('[aria-label="Voltar"]').trigger('click');
    await wrapper.find('[aria-label="Subir"]').trigger('click');
    expect(mock.state.goBack).toHaveBeenCalledOnce();
    expect(mock.state.navigateUp).toHaveBeenCalledOnce();
  });

  it('emits computer navigation actions when computer mode is active', async () => {
    const { wrapper } = mountShell({
      computerActive: true,
      computerCanGoBack: true,
      computerCanGoForward: true,
      computerCanGoUp: true,
    });

    await wrapper.find('[aria-label="Voltar"]').trigger('click');
    await wrapper.find('[aria-label="Avançar"]').trigger('click');
    await wrapper.find('[aria-label="Subir"]').trigger('click');
    expect(wrapper.emitted('computer-back')).toHaveLength(1);
    expect(wrapper.emitted('computer-forward')).toHaveLength(1);
    expect(wrapper.emitted('computer-up')).toHaveLength(1);
  });

  it('navigates through address segments and root', async () => {
    const { wrapper, mock } = mountShell();
    mock.currentFolderId.value = 10;
    await wrapper.vm.$nextTick();

    const segments = wrapper.findAll('.address-segment');
    expect(segments.map((segment) => segment.text())).toEqual([
      'Nanika',
      'Meu Drive',
      'Documentos',
    ]);
    expect(segments[2]!.attributes('disabled')).toBeDefined();

    await segments[1]!.trigger('click');
    expect(mock.state.navigateTo).toHaveBeenCalledWith(null);

    await wrapper.find('.address-root').trigger('click');
    expect(mock.state.navigateTo).toHaveBeenCalledWith(null);
  });

  it('emits computer address segments in computer mode', async () => {
    const { wrapper } = mountShell({
      computerActive: true,
      computerHasTarget: true,
      computerPath: [
        { id: 'computer', name: 'Este Computador', current: false },
        { id: 'local', name: 'Local', current: true },
      ],
    });

    await wrapper.findAll('.address-segment:not(.address-root)')[0]!.trigger('click');
    expect(wrapper.emitted('computer-address')?.[0]).toEqual(['computer']);
  });

  it('updates and clears the explorer search', async () => {
    const { wrapper, mock } = mountShell();
    const input = wrapper.find('[data-explorer-search]');

    await input.setValue('foto');
    expect(mock.state.setSearchQuery).toHaveBeenLastCalledWith('foto');

    mock.state.searchQuery.value = 'foto';
    await wrapper.vm.$nextTick();
    await wrapper.find('[aria-label="Limpar pesquisa"]').trigger('click');
    expect(mock.state.setSearchQuery).toHaveBeenLastCalledWith('');
  });

  it('renders public mode settings/login and hides private actions', async () => {
    const { wrapper } = mountShell({ publicMode: true, settingsAvailable: true });

    expect(wrapper.find('.avatar-container').exists()).toBe(false);
    expect(wrapper.find('.toolbar-action[href="/login"]').exists()).toBe(true);
    await wrapper.find('[aria-label="Configurações do Pubshare"]').trigger('click');
    expect(wrapper.emitted('settings')).toHaveLength(1);
  });

  it('toggles lock/unlock actions', async () => {
    const locked = mountShell({ locked: true }).wrapper;
    expect(locked.find('[aria-label="Desbloquear"]').exists()).toBe(true);
    await locked.find('[aria-label="Desbloquear"]').trigger('click');
    expect(locked.emitted('unlock')).toHaveLength(1);

    const unlocked = mountShell().wrapper;
    await unlocked.find('[aria-label="Trancar Drive"]').trigger('click');
    expect(unlocked.emitted('lock')).toHaveLength(1);
  });

  it('opens the profile menu and emits profile actions', async () => {
    const { wrapper } = mountShell();
    await wrapper.find('.avatar-btn').trigger('click');
    expect(wrapper.find('.profile-dropdown').exists()).toBe(true);
    expect(wrapper.find('.profile-email-header').text()).toBe('alice@example.test');

    await wrapper.find('.edit-name-btn').trigger('click');
    expect(wrapper.emitted('edit-name')).toHaveLength(1);

    await wrapper.find('.profile-manage-account-btn').trigger('click');
    expect(wrapper.emitted('manage-account')).toHaveLength(1);
    expect(wrapper.find('.profile-dropdown').exists()).toBe(false);

    await wrapper.find('.avatar-btn').trigger('click');
    await wrapper.find('.profile-logout-btn').trigger('click');
    expect(wrapper.emitted('logout')).toHaveLength(1);
  });

  it('closes the profile on outside pointerdown', async () => {
    const { wrapper } = mountShell();
    await wrapper.find('.avatar-btn').trigger('click');
    wrapper
      .find('.avatar-container')
      .element.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(wrapper.find('.profile-dropdown').exists()).toBe(true);

    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.profile-dropdown').exists()).toBe(false);
  });

  it('uploads a profile picture and handles failures', async () => {
    const { wrapper } = mountShell();
    const upload = vi
      .spyOn(authSession, 'uploadProfilePic')
      .mockResolvedValue({ avatar_url: 'https://img.test/avatar.png' });
    const update = vi.spyOn(authState, 'updateUserProfile');
    const input = wrapper.find('.profile-pic-input');

    Object.defineProperty(input.element, 'files', {
      value: [new File(['avatar'], 'avatar.png', { type: 'image/png' })],
      configurable: true,
    });
    await input.trigger('change');
    await vi.waitFor(() => expect(upload).toHaveBeenCalled());
    expect(update).toHaveBeenCalledWith({ picture: 'https://img.test/avatar.png' });

    vi.mocked(authSession.uploadProfilePic).mockRejectedValueOnce({ data: { error: 'Falhou' } });
    Object.defineProperty(input.element, 'files', {
      value: [new File(['avatar'], 'avatar.png', { type: 'image/png' })],
      configurable: true,
    });
    await input.trigger('change');
    await vi.waitFor(() => expect(window.alert).toHaveBeenCalledWith('Falhou'));
  });

  it('shows the commandbar actions and details toggle', async () => {
    const { wrapper, mock } = mountShell();
    await wrapper.find('.command-btn.primary').trigger('click');
    expect(wrapper.emitted('create-folder')).toHaveLength(1);

    await wrapper.find('.command-btn:not(.primary)').trigger('click');
    expect(mock.state.toggleDetailsPane).toHaveBeenCalledOnce();
  });

  it('keeps the commandbar visible across computer views with unavailable actions disabled', () => {
    const emptyComputer = mountShell({ computerActive: true, computerHasTarget: false }).wrapper;
    expect(emptyComputer.find('.explorer-commandbar').exists()).toBe(true);
    expect(emptyComputer.find('.command-btn.primary').attributes('disabled')).toBeDefined();
    expect(emptyComputer.find('.details-toggle-btn').attributes('disabled')).toBeDefined();

    const readyComputer = mountShell({ computerActive: true, computerHasTarget: true }).wrapper;
    expect(readyComputer.find('.explorer-commandbar').exists()).toBe(true);
    expect(readyComputer.find('.command-btn.primary').attributes('disabled')).toBeDefined();
    expect(readyComputer.find('.details-toggle-btn').attributes('disabled')).toBeUndefined();
  });

  it('selects drive/trash/computer from the sidebar', async () => {
    const { wrapper, mock } = mountShell();
    const nav = wrapper.findAll('.explorer-nav');
    const drive = nav.find((item) => item.text().includes('Meu Drive'))!;
    const computer = nav.find((item) => item.text().includes('Este Computador'))!;
    const trash = nav.find((item) => item.text().includes('Lixeira'))!;

    await drive.trigger('click');
    await computer.trigger('click');
    await trash.trigger('click');

    expect(wrapper.emitted('view-change')?.map((event) => event[0])).toEqual([
      'drive',
      'computer',
      'trash',
    ]);
    expect(mock.state.setViewMode).toHaveBeenCalledWith('trash');
  });

  it('renders pinned folders, loading and errors, and navigates to available folders', async () => {
    const { wrapper, mock } = mountShell();
    expect(wrapper.findAll('.pinned-item')).toHaveLength(1);
    expect(wrapper.find('.pinned-item').classes()).not.toContain('active');
    await wrapper.find('.pinned-item').trigger('click');
    expect(mock.state.navigateTo).toHaveBeenCalledWith(10);

    mock.state.pinnedFoldersLoading.value = true;
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.pinned-loading').text()).toContain('Carregando');

    mock.state.pinnedFoldersLoading.value = false;
    mock.state.pinnedFoldersError.value = 'Falha ao carregar';
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.pinned-error').text()).toBe('Falha ao carregar');
  });

  it('marks unavailable pinned folders as disabled and does not navigate when locked', async () => {
    const { wrapper, mock } = mountShell();
    mock.state.pinnedFolderIds.value = [999];
    await wrapper.vm.$nextTick();
    const item = wrapper.find('.pinned-item');
    expect(item.attributes('disabled')).toBeDefined();
    expect(item.attributes('aria-label')).toContain('indisponível');

    const locked = mountShell({ locked: true }).wrapper;
    const lockedItem = locked.find('.pinned-item');
    expect(lockedItem.text()).toContain('Pasta protegida');
    await lockedItem.trigger('click');
    expect(lockedItem.attributes('disabled')).toBeDefined();
  });

  it('shows one quota summary per provider when storage is expanded', async () => {
    const { wrapper, mock } = mountShell();
    mock.state.storageTargets.value = [
      {
        key: 'local',
        provider: 'local',
        label: 'Local',
        externalStorageId: null,
        usedBytes: 10,
        maxBytes: 100,
        availableBytes: 90,
        nanikaUsedBytes: 10,
        status: 'ready',
      },
      {
        key: 'google',
        provider: 'google_drive',
        label: 'Google',
        externalStorageId: 1,
        accountEmail: 'a@b.test',
        usedBytes: 50,
        maxBytes: 200,
        availableBytes: 150,
        nanikaUsedBytes: 25,
        status: 'ready',
      },
    ];
    await wrapper.vm.$nextTick();
    await wrapper.find('.storage-summary-toggle').trigger('click');

    expect(wrapper.findAll('.storage-provider')).toHaveLength(2);
    expect(wrapper.findAll('.storage-provider small').map((summary) => summary.text())).toEqual([
      '10 B de 100 B',
      '50 B de 200 B',
    ]);
    await wrapper.find('.avatar-btn').trigger('click');
    expect(wrapper.find('.quota-card-text').text()).toContain('Você usou 20% de 300 B (60 B)');
  });

  it('opens and closes the shortcuts dialog', async () => {
    const { wrapper } = mountShell();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.shortcuts-dialog').exists()).toBe(true);

    await wrapper.find('[aria-label="Fechar atalhos"]').trigger('click');
    expect(wrapper.find('.shortcuts-dialog').exists()).toBe(false);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true }));
    await wrapper.vm.$nextTick();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.shortcuts-dialog').exists()).toBe(false);
  });

  it('toggles the command palette with Ctrl+K', async () => {
    const { wrapper } = mountShell();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.palette-backdrop').exists()).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.palette-backdrop').exists()).toBe(false);
  });

  it('locks the active Kasumi vault from the command palette', async () => {
    const { wrapper } = mountShell({ kasumiActive: true, kasumiUnlocked: true });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
    await nextTick();
    await wrapper.get('.palette-search input').setValue('trancar');
    const commands = wrapper.findAll('.palette-item');
    expect(commands.some((command) => command.text().includes('Trancar Drive'))).toBe(false);
    const lock = commands.find((command) => command.text().includes('Trancar cofre Kasumi'))!;
    await lock.trigger('click');
    expect(wrapper.emitted('kasumi-lock')).toHaveLength(1);
  });

  it('moves dragged entries to root and reports errors', async () => {
    const { wrapper, mock } = mountShell();
    setDraggedDriveEntries([mock.state.entries.value[1]!]);
    const root = wrapper
      .findAll('.explorer-nav')
      .find((item) => item.text().includes('Meu Drive'))!;

    const dragOver = new Event('dragover', { cancelable: true, bubbles: true });
    root.element.dispatchEvent(dragOver);
    expect(dragOver.defaultPrevented).toBe(true);
    root.element.dispatchEvent(new Event('drop', { cancelable: true, bubbles: true }));
    await vi.waitFor(() => expect(mock.state.moveEntries).toHaveBeenCalled());
    expect(mock.state.clearSelection).toHaveBeenCalled();

    vi.mocked(mock.state.moveEntries).mockRejectedValueOnce(new Error('sem permissão'));
    setDraggedDriveEntries([mock.state.entries.value[1]!]);
    root.element.dispatchEvent(new Event('drop', { cancelable: true, bubbles: true }));
    await vi.waitFor(() =>
      expect(wrapper.get('.drive-operation-message').text()).toContain('sem permissão'),
    );
  });

  it('accepts a nested folder dropped on the Meu Drive breadcrumb', async () => {
    const { wrapper, mock } = mountShell();
    const folder = { ...mock.state.entries.value[0]!, parentId: 81 };
    mock.state.currentFolderId.value = 81;
    await nextTick();
    setDraggedDriveEntries([folder]);
    const root = wrapper
      .get('.address-bar')
      .findAll('button')
      .find((button) => button.text() === 'Meu Drive')!;

    const event = new Event('dragover', { cancelable: true, bubbles: true });
    root.element.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await root.trigger('drop');
    await flushPromises();
    expect(mock.state.moveEntries).toHaveBeenCalledWith([folder], null);
  });

  it('shows a path overflow control and accepts a drop on the immediate ancestor', async () => {
    const currentPath = computed(() => [
      { id: null, name: 'Meu Drive' },
      ...Array.from({ length: 10 }, (_, index) => ({ id: index + 1, name: `Nível ${index + 1}` })),
    ]);
    const { wrapper, mock } = mountShell({ currentPath });
    expect(wrapper.find('summary[aria-label="Mostrar níveis do caminho"]').exists()).toBe(true);
    expect(wrapper.get('.address-overflow-list').text()).toContain('Nível 5');
    const file = { ...mock.state.entries.value[1]!, parentId: 10 };
    setDraggedDriveEntries([file]);
    const ancestor = wrapper
      .findAll('.address-segment')
      .find((button) => button.text() === 'Nível 9')!;
    await ancestor.trigger('drop');
    await flushPromises();
    expect(mock.state.moveEntries).toHaveBeenCalledWith([file], 9);
  });

  it('cycles focus in the account menu and restores focus on Escape', async () => {
    const { wrapper } = mountShell({ attachTo: document.body });
    const avatar = wrapper.get<HTMLButtonElement>('.avatar-btn');
    expect(avatar.attributes('aria-label')).toBe('Menu da conta');
    expect(avatar.attributes('aria-expanded')).toBe('false');
    avatar.element.focus();
    await avatar.trigger('click');
    await flushPromises();

    const panel = wrapper.get('[role="dialog"][aria-label="Conta"]');
    expect(avatar.attributes('aria-controls')).toBe(panel.attributes('id'));
    expect(avatar.attributes('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(panel.get('.profile-close-btn').element);

    const first = panel.get('.profile-close-btn');
    const last = panel.findAll('button').at(-1)!;
    await first.trigger('keydown', { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last.element);
    await last.trigger('keydown', { key: 'Tab' });
    expect(document.activeElement).toBe(first.element);

    await first.trigger('keydown', { key: 'Escape' });
    await nextTick();
    expect(avatar.attributes('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(avatar.element);
  });

  it('measures the account menu top and exposes linked accounts as keyboard actions', async () => {
    const { wrapper } = mountShell({ attachTo: document.body });
    vi.spyOn(wrapper.get('.avatar-container').element, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(725, 75, 30, 30),
    );
    await wrapper.get('.avatar-btn').trigger('click');
    const menu = wrapper.get<HTMLElement>('.profile-dropdown');
    expect(menu.element.style.getPropertyValue('--profile-menu-top')).toBe('109px');

    const toggle = menu.get<HTMLButtonElement>('.profile-accounts-toggle');
    expect(toggle.attributes('aria-expanded')).toBe('false');
    await toggle.trigger('click');
    expect(toggle.attributes('aria-expanded')).toBe('true');
    expect(menu.get(`#${toggle.attributes('aria-controls')}`).text()).toContain(
      'alice@example.test',
    );
    await toggle.trigger('keydown', { key: 'ArrowDown' });
    expect(document.activeElement).toBe(menu.get('button.action-row').element);
  });

  it('removes the closed mobile sidebar from the focus order', async () => {
    const width = Object.getOwnPropertyDescriptor(window, 'innerWidth')!;
    Object.defineProperty(window, 'innerWidth', { value: 312, configurable: true });
    try {
      const { wrapper } = mountShell();
      await nextTick();
      expect(wrapper.get('.explorer-sidebar').attributes()).toHaveProperty('inert');
      expect(wrapper.get('.explorer-sidebar').attributes('aria-hidden')).toBe('true');
      await wrapper.get('.mobile-nav-toggle').trigger('click');
      expect(wrapper.get('.explorer-sidebar').attributes()).not.toHaveProperty('inert');
    } finally {
      Object.defineProperty(window, 'innerWidth', width);
    }
  });

  it('opens Nova pasta with Ctrl+Shift+N from the search field', async () => {
    const { wrapper } = mountShell({ attachTo: document.body });
    await wrapper.get('[data-explorer-search]').trigger('keydown', {
      key: 'N',
      ctrlKey: true,
      shiftKey: true,
    });
    expect(wrapper.emitted('create-folder')).toHaveLength(1);
  });

  it('toggles mobile navigation drawer and emits mobile commandbar upload actions', async () => {
    const { wrapper } = mountShell();
    expect(wrapper.find('.explorer-sidebar').classes()).not.toContain('mobile-open');

    await wrapper.find('.mobile-nav-toggle').trigger('click');
    expect(wrapper.find('.explorer-sidebar').classes()).toContain('mobile-open');
    expect(wrapper.find('.mobile-sidebar-backdrop').exists()).toBe(true);

    await wrapper.find('.mobile-sidebar-backdrop').trigger('click');
    expect(wrapper.find('.explorer-sidebar').classes()).not.toContain('mobile-open');

    await wrapper.find('.mobile-nav-toggle').trigger('click');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.explorer-sidebar').classes()).not.toContain('mobile-open');

    const mobileCmds = wrapper.findAll('.mobile-only-cmd');
    expect(mobileCmds).toHaveLength(2);
    await mobileCmds[0]!.trigger('click');
    await mobileCmds[1]!.trigger('click');
    expect(wrapper.emitted('upload-files')).toHaveLength(1);
    expect(wrapper.emitted('upload-folder')).toHaveLength(1);
  });

  it('moves keyboard focus into the mobile drawer and restores it to the burger', async () => {
    vi.stubGlobal('innerWidth', 382);
    try {
      const { wrapper } = mountShell({ attachTo: document.body });
      const toggle = wrapper.get<HTMLButtonElement>('.mobile-nav-toggle');
      toggle.element.focus();
      await toggle.trigger('click');
      const drawer = wrapper.get('.explorer-sidebar[role="dialog"]');
      const close = drawer.get('[aria-label="Fechar navegação"]');
      expect(document.activeElement).toBe(close.element);
      wrapper.get<HTMLInputElement>('[data-explorer-search]').element.focus();
      expect(document.activeElement).toBe(close.element);
      await close.trigger('keydown', { key: 'Escape' });
      expect(toggle.attributes('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(toggle.element);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('emits pubshare view-change and binds breadcrumbs/search to pubshareState when active', async () => {
    const pubshareMock = createDriveStateMock();
    pubshareMock.currentFolderId.value = 10;
    const { wrapper } = mountShell({
      pubshareActive: true,
      pubshareState: pubshareMock.state,
      settingsAvailable: true,
    });

    const pubshareNav = wrapper
      .findAll('.explorer-nav')
      .find((item) => item.text().includes('Pubshare'))!;
    expect(pubshareNav.classes()).toContain('active');
    await pubshareNav.trigger('click');
    expect(wrapper.emitted('view-change')?.[0]).toEqual(['pubshare']);

    expect(wrapper.find('.address-bar').text()).toContain('Documentos');
    await wrapper.find('[data-explorer-search]').setValue('iso');
    expect(pubshareMock.state.setSearchQuery).toHaveBeenCalledWith('iso');

    const settingsCmd = wrapper
      .findAll('.explorer-commandbar .command-btn')
      .find((item) => item.text().includes('Configurações'))!;
    await settingsCmd.trigger('click');
    expect(wrapper.emitted('settings')).toHaveLength(1);
  });

  it('emits kasumi view-change, binds breadcrumbs/search to kasumiState, and exposes vault actions', async () => {
    if (!appConfig.capabilities.kasumiVaultViewer) return;
    const kasumiMock = createDriveStateMock();
    kasumiMock.currentFolderId.value = 10;
    const { wrapper } = mountShell({
      kasumiActive: true,
      kasumiState: kasumiMock.state,
      kasumiUnlocked: true,
      kasumiBrowsing: true,
    });

    const kasumiNav = wrapper
      .findAll('.explorer-nav')
      .find((item) => item.text().includes('Kasumi'))!;
    expect(kasumiNav.classes()).toContain('active');
    expect(kasumiNav.get('.material-symbols-outlined').text()).toBe('sync');
    expect(kasumiNav.get('.material-symbols-outlined').attributes('aria-hidden')).toBe('true');
    await kasumiNav.trigger('click');
    expect(wrapper.emitted('view-change')?.[0]).toEqual(['kasumi']);

    const addressText = wrapper.find('.address-bar').text();
    expect(addressText).toContain('Kasumi');
    expect(addressText).toContain('Documentos');
    const kasumiCrumb = wrapper
      .findAll('.address-bar .address-segment')
      .find((btn) => btn.text() === 'Kasumi')!;
    await kasumiCrumb.trigger('click');
    expect(wrapper.emitted('kasumi-vaults')).toHaveLength(1);

    await wrapper.find('[data-explorer-search]').setValue('video');
    expect(kasumiMock.state.setSearchQuery).toHaveBeenCalledWith('video');

    const commandTexts = wrapper
      .findAll('.explorer-commandbar .command-btn')
      .map((item) => item.text());
    expect(commandTexts.some((t) => t.includes('Nova pasta'))).toBe(false);
    expect(commandTexts.some((t) => t.includes('Trancar cofre'))).toBe(false);
    expect(wrapper.find('.details-toggle-btn').attributes('disabled')).toBeUndefined();

    const lockedKasumi = mountShell({
      kasumiActive: true,
      kasumiState: kasumiMock.state,
      kasumiUnlocked: false,
      kasumiBrowsing: false,
    }).wrapper;
    expect(lockedKasumi.find('.details-toggle-btn').attributes('disabled')).toBeDefined();
    expect(
      lockedKasumi.find('[aria-label="Cofre Kasumi trancado"]').attributes('disabled'),
    ).toBeDefined();

    const linkBtn = wrapper
      .findAll('.explorer-commandbar .command-btn')
      .find((item) => item.text().includes('Vincular cofre'))!;
    await linkBtn.trigger('click');
    expect(wrapper.emitted('kasumi-link')).toHaveLength(1);

    const toolbarLockBtn = wrapper.find('[aria-label="Trancar cofre Kasumi"]');
    await toolbarLockBtn.trigger('click');
    expect(wrapper.emitted('kasumi-lock')).toHaveLength(1);
  });

  it('hides Pubshare navigation from sidebar and command palette when pubshareEnabled is false', async () => {
    const previous = appConfig.pubshareEnabled;
    appConfig.pubshareEnabled = false;
    try {
      const { wrapper } = mountShell();
      expect(
        wrapper.findAll('.explorer-nav').some((item) => item.text().includes('Pubshare')),
      ).toBe(false);

      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }),
      );
      await wrapper.vm.$nextTick();
      expect(wrapper.find('.palette-backdrop').exists()).toBe(true);
      expect(wrapper.text()).not.toContain('Ir para Pubshare');
    } finally {
      appConfig.pubshareEnabled = previous;
    }
  });
});
