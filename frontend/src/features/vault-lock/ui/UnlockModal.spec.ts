import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import UnlockModal from './UnlockModal.vue';
import { vaultSession } from '@/entities/vault/model/vault-session';

function mountModal() {
  return mount(UnlockModal);
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('UnlockModal', () => {
  it('does not submit an empty phrase', async () => {
    const unlock = vi.spyOn(vaultSession, 'unlockVault');
    const wrapper = mountModal();

    await wrapper.find('form').trigger('submit');
    expect(unlock).not.toHaveBeenCalled();
    expect(wrapper.find('.error-msg').exists()).toBe(false);
  });

  it('unlocks with the phrase and emits unlocked + closed', async () => {
    const unlock = vi.spyOn(vaultSession, 'unlockVault').mockResolvedValue();
    const wrapper = mountModal();

    await wrapper.find('#phrase').setValue('frase correta');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(unlock).toHaveBeenCalledWith('frase correta');
    expect(wrapper.emitted('unlocked')).toHaveLength(1);
    expect(wrapper.emitted('closed')).toHaveLength(1);
    expect(wrapper.find<HTMLInputElement>('#phrase').element.value).toBe('');
  });

  it('holds the same modal until the unlocked drive is prepared', async () => {
    vi.spyOn(vaultSession, 'unlockVault').mockResolvedValue();
    let finishPreparation!: () => void;
    const prepareDrive = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishPreparation = resolve;
        }),
    );
    const wrapper = mount(UnlockModal, { props: { prepareDrive } });

    await wrapper.find('#phrase').setValue('frase correta');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(prepareDrive).toHaveBeenCalledOnce();
    const pendingInputValue = wrapper.find<HTMLInputElement>('#phrase').element.value;
    expect(pendingInputValue).toHaveLength('frase correta'.length);
    expect(pendingInputValue).not.toBe('frase correta');
    expect(wrapper.find('.unlock-btn .spinner-small').isVisible()).toBe(true);
    expect(wrapper.emitted('closed')).toBeUndefined();
    await wrapper.find('.close-btn').trigger('click');
    expect(wrapper.emitted('closed')).toBeUndefined();
    finishPreparation();
    await flushPromises();
    expect(wrapper.emitted('closed')).toHaveLength(1);
    expect(wrapper.find<HTMLInputElement>('#phrase').element.value).toBe('');
  });

  it('shows a specific message for a wrong passphrase', async () => {
    vi.spyOn(vaultSession, 'unlockVault').mockRejectedValue(new Error('WRONG_PASSPHRASE'));
    const wrapper = mountModal();

    await wrapper.find('#phrase').setValue('errada');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(wrapper.find('.error-msg').text()).toBe('Frase de segurança incorreta.');
    expect(wrapper.emitted('unlocked')).toBeUndefined();
  });

  it('shows a generic error for other failures', async () => {
    vi.spyOn(vaultSession, 'unlockVault').mockRejectedValue(new Error('network'));
    const wrapper = mountModal();

    await wrapper.find('#phrase').setValue('frase');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(wrapper.find('.error-msg').text()).toContain('Falha ao desbloquear');
  });

  it('shows a spinner and disables the button while unlocking', async () => {
    let resolveUnlock!: () => void;
    vi.spyOn(vaultSession, 'unlockVault').mockReturnValue(
      new Promise<void>((resolve) => {
        resolveUnlock = resolve;
      }),
    );
    const wrapper = mountModal();

    await wrapper.find('#phrase').setValue('frase');
    await wrapper.find('form').trigger('submit');
    expect(wrapper.find('.spinner-small').exists()).toBe(true);
    expect(wrapper.find('.unlock-btn').attributes('disabled')).toBeDefined();

    resolveUnlock();
    await flushPromises();
    expect(wrapper.emitted('unlocked')).toHaveLength(1);
  });

  it('closes from the close button, cancel button and backdrop', async () => {
    const wrapper = mountModal();
    await wrapper.find('.close-btn').trigger('click');
    expect(wrapper.emitted('closed')).toHaveLength(1);

    await wrapper.find('.unlock-cancel-btn').trigger('click');
    expect(wrapper.emitted('closed')).toHaveLength(2);

    await wrapper.find('.modal-backdrop').trigger('mousedown');
    await wrapper.find('.modal-backdrop').trigger('click');
    expect(wrapper.emitted('closed')).toHaveLength(3);
  });

  it('does not close when the mousedown starts inside the modal', async () => {
    const wrapper = mountModal();
    await wrapper.find('.modal-content').trigger('mousedown');
    await wrapper.find('.modal-backdrop').trigger('click');
    expect(wrapper.emitted('closed')).toBeUndefined();
  });
});
