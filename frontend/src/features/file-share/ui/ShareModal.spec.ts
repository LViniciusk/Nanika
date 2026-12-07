import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils';
import ShareModal from './ShareModal.vue';
import { ApiError } from '@/shared/api/api-client';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';

const { clientMock, decryptMetadataMock, encryptNameMock } = vi.hoisted(() => ({
  clientMock: {
    request: vi.fn(),
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
  decryptMetadataMock: vi.fn(),
  encryptNameMock: vi.fn(),
}));

vi.mock('@/entities/session/api/auth-session', () => ({
  authSession: { getApiClient: () => clientMock },
}));
vi.mock('@/entities/vault/model/vault-session', () => ({
  vaultSession: { decryptMetadataName: decryptMetadataMock },
}));
vi.mock('@/shared/crypto/kasumi-crypto', () => ({ encryptName: encryptNameMock }));

const fdkBase64 = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const entry: DriveEntry = {
  id: 7,
  kind: 'file',
  encryptedName: 'enc',
  decryptedName: 'relatorio.txt',
  parentId: null,
  sizeBytes: 20,
  encryptedFdk: 'wrapped',
};

enableAutoUnmount(afterEach);

describe('ShareModal', () => {
  beforeEach(() => {
    clientMock.get.mockReset().mockResolvedValue([]);
    clientMock.post.mockReset().mockResolvedValue({ share_uuid: 'share-1' });
    clientMock.delete.mockReset().mockResolvedValue(undefined);
    decryptMetadataMock.mockReset().mockResolvedValue(`${fdkBase64}.${fdkBase64}`);
    encryptNameMock.mockReset().mockResolvedValue('encrypted-name');
  });

  it('generates a public link with the FDK in the fragment', async () => {
    const wrapper = mount(ShareModal, { props: { entry } });
    await flushPromises();

    await wrapper.find('.generate-btn').trigger('click');
    await flushPromises();

    const link = wrapper.find<HTMLInputElement>('#share-url').element.value;
    expect(link).toContain('/share/share-1#');
    expect(clientMock.post).toHaveBeenCalledWith(
      '/files/7/share',
      expect.objectContaining({ encrypted_name_fdk: 'encrypted-name' }),
      expect.objectContaining({ withCredentials: true }),
    );
  });

  it('revokes an active share only after confirming and updates the file status', async () => {
    clientMock.get.mockResolvedValueOnce([
      {
        id: 1,
        share_id: 'share-9',
        created_at: '2026-11-16 22:00:00',
        expires_at: null,
        password_protected: false,
        max_downloads: null,
        download_count: 0,
        access_count: 0,
      },
    ]);
    const wrapper = mount(ShareModal, { props: { entry } });
    await flushPromises();
    expect(wrapper.emitted('share-status')).toEqual([[7, true]]);

    await wrapper.find('.revoke-btn').trigger('click');
    expect(clientMock.delete).not.toHaveBeenCalled();
    expect(wrapper.get('[role="alertdialog"]').text()).toContain('perderá o acesso');
    await wrapper.get('.revoke-cancel-btn').trigger('click');
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false);
    expect(clientMock.delete).not.toHaveBeenCalled();
    await wrapper.find('.revoke-btn').trigger('click');
    await wrapper.get('.revoke-confirm-btn').trigger('click');
    await flushPromises();

    expect(clientMock.delete).toHaveBeenCalledWith('/shares/share-9', {
      withCredentials: true,
    });
    expect(wrapper.emitted('share-status')).toEqual([
      [7, true],
      [7, false],
    ]);
  });

  it('shows the unavailable state for folders and allows sharing Google Drive files', async () => {
    const folder = mount(ShareModal, {
      props: { entry: { ...entry, kind: 'folder' } },
    });
    await flushPromises();
    expect(folder.text()).toContain('Pastas não podem ser compartilhadas publicamente.');
    expect(folder.find('.generate-btn').exists()).toBe(false);

    const google = mount(ShareModal, {
      props: { entry: { ...entry, storageProvider: 'google_drive' } },
    });
    await flushPromises();
    expect(google.find('.generate-btn').exists()).toBe(true);
    expect(clientMock.get).toHaveBeenCalledWith('/files/7/shares', { withCredentials: true });
  });

  it('reports a load error when active shares cannot be fetched', async () => {
    clientMock.get.mockRejectedValueOnce(new Error('offline'));
    const wrapper = mount(ShareModal, { props: { entry } });
    await flushPromises();

    expect(wrapper.find('.error-msg').text()).toContain('Não foi possível carregar');
  });

  it('generates a link with expiration, password and download limit options', async () => {
    const wrapper = mount(ShareModal, { props: { entry } });
    await flushPromises();

    await wrapper.find('select').setValue('24');
    await wrapper.find('input[type="password"]').setValue('segredo-123');
    await wrapper.find('input[inputmode="numeric"]').setValue('5');
    await wrapper.find('.generate-btn').trigger('click');
    await flushPromises();

    expect(clientMock.post).toHaveBeenCalledWith(
      '/files/7/share',
      expect.objectContaining({
        expires_in_hours: 24,
        password: 'segredo-123',
        max_downloads: 5,
      }),
      expect.objectContaining({ withCredentials: true }),
    );
    expect(wrapper.find('#share-url').exists()).toBe(true);
  });

  it('preserves intentional password whitespace and refuses to overwrite a link created in another tab', async () => {
    const wrapper = mount(ShareModal, { props: { entry } });
    await flushPromises();
    clientMock.post.mockRejectedValueOnce(
      new ApiError(409, {
        code: 'SHARE_ALREADY_EXISTS',
        error: 'Já existe um link para este arquivo.',
      }),
    );
    clientMock.get.mockResolvedValueOnce([
      {
        id: 2,
        share_id: 'existing',
        created_at: '',
        expires_at: null,
        password_protected: true,
        max_downloads: null,
        download_count: 3,
        access_count: 3,
      },
    ]);
    await wrapper.get('input[type="password"]').setValue(' segredo-123 ');
    await wrapper.get('.generate-btn').trigger('click');
    await flushPromises();
    expect(clientMock.post).toHaveBeenCalledWith(
      '/files/7/share',
      expect.objectContaining({
        create_only: true,
        password: ' segredo-123 ',
      }),
      expect.anything(),
    );
    expect(wrapper.get<HTMLInputElement>('#share-url').element.value).toContain('/share/existing#');
    expect(wrapper.get('.error-msg').text()).toContain('Já existe um link');

    clientMock.post.mockClear();
    await wrapper.get('input[inputmode="numeric"]').setValue('2');
    await wrapper.get('.update-options-btn').trigger('click');
    expect(wrapper.get('.error-msg').text()).toContain('já realizados');
    expect(clientMock.post).not.toHaveBeenCalled();
  });

  it('edits the active link without sending untouched protections and rejects negative limits', async () => {
    const share = {
      id: 1,
      share_id: 'share-1',
      created_at: '2026-11-16 22:00:00',
      expires_at: null,
      password_protected: true,
      max_downloads: 5,
      download_count: 1,
      access_count: 1,
    };
    clientMock.get.mockResolvedValue([share]);
    const wrapper = mount(ShareModal, { props: { entry } });
    await flushPromises();
    const originalUrl = wrapper.get<HTMLInputElement>('#share-url').element.value;
    expect(wrapper.get<HTMLInputElement>('input[inputmode="numeric"]').element.value).toBe('5');
    await wrapper.get('select').setValue('24');
    await wrapper.get('.update-options-btn').trigger('click');
    await flushPromises();
    expect(clientMock.post).toHaveBeenCalledWith(
      '/files/7/share',
      { update_share_id: 'share-1', expires_in_hours: 24 },
      { withCredentials: true },
    );
    expect(wrapper.get<HTMLInputElement>('#share-url').element.value).toBe(originalUrl);
    expect(wrapper.text()).toContain('Com senha');

    await wrapper.get('input[inputmode="numeric"]').setValue('-5');
    expect(wrapper.get<HTMLInputElement>('input[inputmode="numeric"]').element.value).toBe('-5');
    await wrapper.get('.update-options-btn').trigger('click');
    expect(wrapper.get('.error-msg').text()).toContain('inteiro entre 1 e 100.000');
    expect(clientMock.post).toHaveBeenCalledTimes(1);
  });

  it.each(['0', '1.5', '1e2', '+5', '100001'])('rejects download limit %s', async (value) => {
    const wrapper = mount(ShareModal, { props: { entry } });
    await flushPromises();

    await wrapper.get('input[inputmode="numeric"]').setValue(value);
    await wrapper.get('.generate-btn').trigger('click');

    expect(wrapper.get('.error-msg').text()).toContain('inteiro entre 1 e 100.000');
    expect(clientMock.post).not.toHaveBeenCalled();
  });

  it.each(['a', '    ', 'ab😀'])(
    'rejects the short or blank password %j before generating a link',
    async (password) => {
      const wrapper = mount(ShareModal, { props: { entry } });
      await flushPromises();
      await wrapper.get('input[type="password"]').setValue(password);
      await wrapper.get('.generate-btn').trigger('click');

      expect(wrapper.text()).toContain('Use pelo menos 8 caracteres');
      expect(clientMock.post).not.toHaveBeenCalled();
    },
  );

  it('shows accessible success feedback after copying an existing link', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const wrapper = mount(ShareModal, { props: { entry }, attachTo: document.body });
    try {
      await flushPromises();
      await wrapper.get('.generate-btn').trigger('click');
      await flushPromises();
      const input = wrapper.get<HTMLInputElement>('#share-url').element;
      await wrapper.get('.link-input-group button').trigger('click');
      await flushPromises();

      expect(writeText).toHaveBeenCalledWith(input.value);
      expect(wrapper.get('.link-input-group button').text()).toBe('Copiado!');
      expect(wrapper.get('[role="status"]').text()).toContain('Link copiado');

      writeText.mockRejectedValueOnce(new DOMException('Blocked', 'NotAllowedError'));
      await wrapper.get('.link-input-group button').trigger('click');
      await flushPromises();
      expect(wrapper.get('[role="status"]').text()).toContain('copie o link manualmente');
      expect(input.selectionEnd).toBe(input.value.length);
    } finally {
      wrapper.unmount();
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('cycles focus in both directions and returns it to the opener', async () => {
    const background = document.createElement('div');
    background.innerHTML = '<button>Compartilhar</button><button>Reproduzir</button>';
    document.body.append(background);
    const [opener, player] = background.querySelectorAll('button');
    opener!.focus();
    const wrapper = mount(ShareModal, { props: { entry }, attachTo: document.body });
    try {
      await flushPromises();
      const first = wrapper.get('button.close-btn').element;
      const last = wrapper.get('button.cancel-btn').element;
      const pressTab = (shiftKey = false) =>
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Tab',
            shiftKey,
            bubbles: true,
            cancelable: true,
          }),
        );

      expect(document.activeElement).toBe(first);
      expect(pressTab(true)).toBe(false);
      expect(document.activeElement).toBe(last);
      expect(pressTab()).toBe(false);
      expect(document.activeElement).toBe(first);
      player!.focus();
      expect(document.activeElement).toBe(first);

      await wrapper.get('button.close-btn').trigger('click');
      expect(wrapper.emitted('close')).toHaveLength(1);
      wrapper.unmount();
      expect(document.activeElement).toBe(opener);
    } finally {
      background.remove();
    }
  });

  it('surfaces FDK and generation failures', async () => {
    decryptMetadataMock.mockRejectedValueOnce(new Error('A chave falhou'));
    const wrapper = mount(ShareModal, { props: { entry } });
    await flushPromises();

    await wrapper.find('.generate-btn').trigger('click');
    await flushPromises();
    expect(wrapper.find('.error-msg').text()).toBe('A chave falhou');

    decryptMetadataMock.mockResolvedValueOnce('not-base64');
    await wrapper.find('.generate-btn').trigger('click');
    await flushPromises();
    expect(wrapper.find('.error-msg').text()).toContain('inválida');
  });

  it('reports revoke errors and keeps the share visible', async () => {
    clientMock.get.mockResolvedValueOnce([
      {
        id: 1,
        share_id: 'share-9',
        created_at: '2026-11-16 22:00:00',
        expires_at: null,
        password_protected: false,
        max_downloads: null,
        download_count: 0,
        access_count: 0,
      },
    ]);
    clientMock.delete.mockRejectedValueOnce(new Error('offline'));
    const wrapper = mount(ShareModal, { props: { entry } });
    await flushPromises();

    await wrapper.find('.revoke-btn').trigger('click');
    await wrapper.get('.revoke-confirm-btn').trigger('click');
    await flushPromises();

    expect(wrapper.find('.error-msg').text()).toContain('Não foi possível revogar');
    expect(wrapper.find('.revoke-btn').exists()).toBe(true);
  });

  it('loads access logs and tolerates failures', async () => {
    clientMock.get
      .mockResolvedValueOnce([
        {
          id: 1,
          share_id: 'share-9',
          created_at: '2026-11-16 22:00:00',
          expires_at: null,
          password_protected: false,
          max_downloads: null,
          download_count: 0,
          access_count: 0,
        },
      ])
      .mockResolvedValueOnce({
        accesses: [{ event: 'view', created_at: '2026-11-16 22:01:00', ip_prefix: '1.2.3.4' }],
        share: { share_id: 'share-9', download_count: 2, access_count: 3 },
      })
      .mockResolvedValueOnce({ accesses: [] });
    const wrapper = mount(ShareModal, { props: { entry } });
    await flushPromises();

    await wrapper.find('.access-btn').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('1.2.3.4');
    expect(wrapper.get('.share-item').text()).toContain('2 downloads · 3 acessos');

    await wrapper.find('.access-btn').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('Nenhum acesso registrado.');

    clientMock.get.mockRejectedValueOnce(new Error('offline'));
    await wrapper.find('.access-btn').trigger('click');
    await flushPromises();
    expect(wrapper.get('.access-log').text()).toContain('Não foi possível carregar os acessos.');
  });

  it('copies the link and closes from the backdrop', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const wrapper = mount(ShareModal, { props: { entry }, attachTo: document.body });
    await flushPromises();
    await wrapper.find('.generate-btn').trigger('click');
    await flushPromises();

    await wrapper.find('.action-btn-primary').trigger('click');
    expect(writeText).toHaveBeenCalled();
    expect(wrapper.text()).toContain('Link copiado para a área de transferência.');

    await wrapper.find('.modal-backdrop').trigger('click');
    expect(wrapper.emitted('close')).toHaveLength(1);
  });
});
