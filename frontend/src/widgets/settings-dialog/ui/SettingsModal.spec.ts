import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import SettingsModal from './SettingsModal.vue';
import { appConfig } from '@/shared/config/app-config';
import type { LinkedGoogleAccount } from '@/entities/storage/model/google-drive';

const { getSessionsMock, revokeSessionMock } = vi.hoisted(() => ({
  getSessionsMock: vi.fn(),
  revokeSessionMock: vi.fn(),
}));

vi.mock('@/entities/session/api/auth-session', () => ({
  authSession: {
    getSessions: getSessionsMock,
    revokeSession: revokeSessionMock,
  },
}));

interface SettingsProps {
  oldPhrase?: string;
  newPhrase?: string;
  confirmNewPhrase?: string;
  isChangingPhrase?: boolean;
  changePhraseError?: string | null;
  changePhraseSuccess?: string | null;
  changePhraseWarning?: string | null;
  vaultUnlocked?: boolean;
  trashRetentionDays?: number;
  storageProvider?: 'local' | 'google_drive';
  linkedAccounts?: LinkedGoogleAccount[];
}

const mounted: VueWrapper[] = [];

function mountModal(props: SettingsProps = {}) {
  const wrapper = mount(SettingsModal, {
    attachTo: document.body,
    props: {
      oldPhrase: '',
      newPhrase: '',
      confirmNewPhrase: '',
      isChangingPhrase: false,
      changePhraseError: null,
      changePhraseSuccess: null,
      changePhraseWarning: null,
      vaultUnlocked: true,
      trashRetentionDays: 30,
      storageProvider: 'local',
      linkedAccounts: [],
      ...props,
    },
  });
  mounted.push(wrapper);
  return wrapper;
}

describe('SettingsModal.vue', () => {
  beforeEach(() => {
    appConfig.videoConversionSettingsEnabled = false;
    localStorage.clear();
    getSessionsMock.mockReset();
    revokeSessionMock.mockReset();
    getSessionsMock.mockResolvedValue([
      { id: 'sess-1', created_at: '2026-11-18T00:00:00Z', current: true },
      {
        id: 'sess-2',
        created_at: '2026-11-17T12:00:00Z',
        current: false,
        device_label: 'Firefox · Linux',
      },
    ]);
    revokeSessionMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    appConfig.videoConversionSettingsEnabled = false;
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
    document.querySelectorAll('.dialog-backdrop').forEach((node) => node.remove());
    vi.restoreAllMocks();
  });

  it('hides video conversion settings section when disabled by default', async () => {
    const wrapper = mountModal();
    await flushPromises();

    expect(wrapper.find('.toggle-switch').exists()).toBe(false);
    expect(wrapper.find('.conversion-modes').exists()).toBe(false);
  });

  it('persists video conversion toggles to localStorage', async () => {
    appConfig.videoConversionSettingsEnabled = true;
    const wrapper = mountModal();
    await flushPromises();

    const compressedBtn = wrapper
      .findAll('.conversion-modes .switch-option')
      .find((btn) => btn.text().includes('Comprimida'));
    expect(compressedBtn).toBeDefined();
    await compressedBtn!.trigger('click');
    await flushPromises();
    expect(localStorage.getItem('preferred_incompatible_mode')).toBe('compressed');

    const checkbox = wrapper.find<HTMLInputElement>('.toggle-switch input[type="checkbox"]');
    await checkbox.setValue(false);
    await flushPromises();
    expect(localStorage.getItem('preferred_convert_incompatible')).toBe('false');
    expect(wrapper.find('.conversion-modes').exists()).toBe(false);
  });

  it('tolerates throwing localStorage during initialization and preference writes', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });

    appConfig.videoConversionSettingsEnabled = true;
    const wrapper = mountModal();
    await flushPromises();

    const checkbox = wrapper.find<HTMLInputElement>('.toggle-switch input[type="checkbox"]');
    expect(checkbox.element.checked).toBe(true);
    await checkbox.setValue(false);
    await flushPromises();
    expect(wrapper.find('.conversion-modes').exists()).toBe(false);
  });

  it('shows failure to link the first Google account', async () => {
    const wrapper = mountModal({ storageProvider: 'google_drive' });
    await wrapper.setProps({
      googleReauthError: 'O OAuth do Google está indisponível nesta instância.',
    });
    expect(wrapper.get('.google-reauth-error').text()).toBe(
      'O OAuth do Google está indisponível nesta instância.',
    );
  });

  it('emits provider selection, google linking and unlinking, and sanitizes avatar URLs', async () => {
    const accounts: LinkedGoogleAccount[] = [
      {
        id: 1,
        accountEmail: 'safe@example.com',
        accountPicture: 'https://lh3.googleusercontent.com/avatar.png',
        status: 'ready',
      },
      {
        id: 2,
        accountEmail: 'unsafe@example.com',
        accountPicture: 'http://insecure.example.com/avatar.png',
        status: 'ready',
      },
    ];
    const wrapper = mountModal({ storageProvider: 'google_drive', linkedAccounts: accounts });
    await flushPromises();

    const imgs = wrapper.findAll('img.account-avatar-icon');
    expect(imgs).toHaveLength(1);
    expect(imgs[0]!.attributes('src')).toBe('https://lh3.googleusercontent.com/avatar.png');

    // Breaking the loaded image falls back to the generic icon
    await imgs[0]!.trigger('error');
    expect(wrapper.findAll('img.account-avatar-icon')).toHaveLength(0);

    await wrapper.findAll('.storage-switch-container .switch-option')[0]!.trigger('click');
    expect(wrapper.emitted('set-provider')).toEqual([['local']]);

    await wrapper.find('.google-link-btn').trigger('click');
    expect(wrapper.emitted('link-google')).toHaveLength(1);

    await wrapper.findAll('.reauthorize-btn-item')[0]!.trigger('click');
    expect(wrapper.emitted('reauthorize-google')).toEqual([[accounts[0]]]);

    await wrapper.findAll('.unlink-btn-item')[1]!.trigger('click');
    expect(wrapper.emitted('unlink-google')).toEqual([[2]]);
  });

  it('shows warning box and emits link-google when no Google accounts are linked', async () => {
    const wrapper = mountModal({ storageProvider: 'google_drive', linkedAccounts: [] });
    await flushPromises();

    expect(wrapper.find('.warning-box').text()).toContain('Nenhuma conta vinculada');
    await wrapper.find('.google-link-btn').trigger('click');
    expect(wrapper.emitted('link-google')).toHaveLength(1);
  });

  it('emits phrase updates, form submit, recovery actions, trash retention and global logout', async () => {
    const wrapper = mountModal({
      changePhraseWarning: 'Baixe o kit novamente.',
    });
    await flushPromises();

    await wrapper.find('#old-phrase').setValue('old-secret');
    await wrapper.find('#new-phrase').setValue('new-secret-8');
    await wrapper.find('#confirm-new-phrase').setValue('new-secret-8');
    expect(wrapper.emitted('update:oldPhrase')).toEqual([['old-secret']]);
    expect(wrapper.emitted('update:newPhrase')).toEqual([['new-secret-8']]);
    expect(wrapper.emitted('update:confirmNewPhrase')).toEqual([['new-secret-8']]);

    await wrapper.find('form.phrase-form').trigger('submit');
    expect(wrapper.emitted('change-phrase')).toHaveLength(1);

    await wrapper.find('#retry-recovery-btn').trigger('click');
    expect(wrapper.emitted('retry-recovery')).toHaveLength(1);

    await wrapper.find('#continue-without-recovery-btn').trigger('click');
    expect(wrapper.emitted('continue-without-recovery')).toHaveLength(1);

    // Close button and backdrop are locked while changePhraseWarning is active
    await wrapper.find('.close-btn').trigger('click');
    await wrapper.find('.modal-backdrop').trigger('click');
    expect(wrapper.emitted('close')).toBeFalsy();

    await wrapper.find('.trash-retention-select').setValue('90');
    expect(wrapper.emitted('set-trash-retention')).toEqual([[90]]);

    await wrapper.find('.logout-global-btn').trigger('click');
    expect(wrapper.emitted('logout-global')).toBeUndefined();
    await wrapper
      .get('[aria-label="Confirmar saída de todos os dispositivos"] .logout-global-btn')
      .trigger('click');
    expect(wrapper.emitted('logout-global')).toHaveLength(1);
  });

  it('loads and revokes sessions and surfaces load/revoke errors', async () => {
    const wrapper = mountModal();
    await flushPromises();

    const items = wrapper.findAll('.session-item');
    expect(items).toHaveLength(2);
    expect(items[0]!.text()).toContain('Sessão atual');
    expect(items[1]!.text()).toContain('Firefox · Linux');

    await wrapper.find('.session-revoke').trigger('click');
    await flushPromises();
    expect(revokeSessionMock).toHaveBeenCalledWith('sess-2');
    expect(wrapper.findAll('.session-item')).toHaveLength(1);

    getSessionsMock.mockRejectedValueOnce(new Error('network'));
    const failing = mountModal();
    await flushPromises();
    expect(failing.find('.session-error').text()).toContain('Não foi possível carregar');
  });

  it('handles Escape cleanly when dialog-backdrop is absent or present and uses drag-safe backdrop close', async () => {
    const wrapper = mountModal();
    await flushPromises();

    // Inner dialog-backdrop open -> Escape does not close settings modal
    const innerDialog = document.createElement('div');
    innerDialog.className = 'dialog-backdrop';
    document.body.appendChild(innerDialog);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(wrapper.emitted('close')).toBeFalsy();

    innerDialog.remove();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(wrapper.emitted('close')).toHaveLength(1);

    // Mousedown inside dialog followed by mouseup/click on backdrop does not emit close
    await wrapper.find('.settings-modal').trigger('mousedown');
    await wrapper.find('.modal-backdrop').trigger('click');
    expect(wrapper.emitted('close')).toHaveLength(1);

    // Clean mousedown + click directly on backdrop emits close
    await wrapper.find('.modal-backdrop').trigger('mousedown');
    await wrapper.find('.modal-backdrop').trigger('click');
    expect(wrapper.emitted('close')).toHaveLength(2);
  });

  it('names revoke controls distinctly for sessions started in the same minute', async () => {
    const created_at = '2026-11-17T12:00:00Z';
    getSessionsMock.mockResolvedValue([
      { id: 'first-session', created_at, current: false },
      { id: 'second-session', created_at, current: false },
      { id: 'current-session', created_at, current: true },
    ]);
    const wrapper = mountModal();
    await flushPromises();

    const names = wrapper
      .findAll('.session-revoke')
      .map((button) => button.attributes('aria-label'));
    expect(names).toEqual([
      expect.stringMatching(/^Revogar sessão 1, iniciada em /),
      expect.stringMatching(/^Revogar sessão 2, iniciada em /),
    ]);
  });

  it('allows selecting a Papirus folder color in settings and persists the choice', async () => {
    const wrapper = mountModal();
    await flushPromises();

    const swatches = wrapper.findAll('.folder-color-swatch');
    expect(swatches).toHaveLength(17);

    const violetBtn = wrapper.get('[data-folder-color="violet"]');
    await violetBtn.trigger('click');
    expect(violetBtn.attributes('aria-pressed')).toBe('true');
    expect(localStorage.getItem('nanika.folderColor')).toBeNull();
    await violetBtn.trigger('keydown', { key: 'Escape' });
    expect(localStorage.getItem('nanika.folderColor')).toBeNull();
    expect(violetBtn.attributes('aria-pressed')).toBe('false');
    await violetBtn.trigger('click');
    await wrapper.get('.modal-footer .btn-primary').trigger('click');
    expect(localStorage.getItem('nanika.folderColor')).toBe('violet');
  });
});
