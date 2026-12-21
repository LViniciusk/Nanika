import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import VaultSetupPage from './VaultSetupPage.vue';
import { authState } from '@/entities/session/model/auth-state';
import { vaultSession } from '@/entities/vault/model/vault-session';
import * as recoveryFileModule from '@/shared/crypto/recovery-file';

describe('VaultSetupPage.vue', () => {
  let router: ReturnType<typeof createRouter>;

  beforeEach(() => {
    authState.setUnauthenticated();
    authState.setAuthenticated({ email: 'bob@nanika.test', name: 'Bob', picture: '' }, false);
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/drive/setup', component: VaultSetupPage },
        { path: '/drive/home', component: { template: '<div>Home</div>' } },
      ],
    });
  });

  it('renders form inputs and disables submit button when phrases are incomplete or do not match', async () => {
    router.push('/drive/setup');
    await router.isReady();

    const wrapper = mount(VaultSetupPage, {
      global: { plugins: [router] },
    });

    expect(wrapper.text()).toContain('Configurar Drive');
    expect(wrapper.text()).toContain('Zero-Knowledge');

    const submitBtn = wrapper.find('#setup-submit-btn');
    expect(submitBtn.attributes('disabled')).toBeDefined();

    const phraseInput = wrapper.find('#phrase');
    const confirmInput = wrapper.find('#confirmPhrase');

    await phraseInput.setValue('short');
    await confirmInput.setValue('short');
    expect(submitBtn.attributes('disabled')).toBeDefined();

    await phraseInput.setValue('LongPassphrase123!');
    await confirmInput.setValue('MismatchPassphrase!');
    expect(submitBtn.attributes('disabled')).toBeDefined();

    await confirmInput.setValue('LongPassphrase123!');
    expect(submitBtn.attributes('disabled')).toBeUndefined();
  });

  it('sets validation error if phrases do not match or are shorter than 8 characters on submit', async () => {
    const initSpy = vi.spyOn(vaultSession, 'initializeVault');
    router.push('/drive/setup');
    await router.isReady();

    const wrapper = mount(VaultSetupPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('#phrase').setValue('12345678');
    await wrapper.find('#confirmPhrase').setValue('87654321');
    await wrapper.find('form').trigger('submit');
    expect(wrapper.find('.error-msg').text()).toBe('As frases não coincidem.');
    expect(initSpy).not.toHaveBeenCalled();

    await wrapper.find('#phrase').setValue('1234567');
    await wrapper.find('#confirmPhrase').setValue('1234567');
    await wrapper.find('form').trigger('submit');
    expect(wrapper.find('.error-msg').text()).toBe('A frase deve ter pelo menos 8 caracteres.');
    expect(initSpy).not.toHaveBeenCalled();
  });

  it('displays error message when initializeVault fails', async () => {
    vi.spyOn(vaultSession, 'initializeVault').mockRejectedValueOnce(new Error('Init failed'));
    router.push('/drive/setup');
    await router.isReady();

    const wrapper = mount(VaultSetupPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('#phrase').setValue('CorrectHorseBatteryStaple123!');
    await wrapper.find('#confirmPhrase').setValue('CorrectHorseBatteryStaple123!');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(wrapper.find('.error-msg').text()).toBe('Erro ao inicializar o drive.');
    expect(router.currentRoute.value.path).toBe('/drive/setup');
  });

  it('retries recovery download after initial failure without re-initializing vault', async () => {
    const initSpy = vi.spyOn(vaultSession, 'initializeVault').mockResolvedValue();
    const downloadSpy = vi
      .spyOn(recoveryFileModule, 'downloadSecurityPhraseRecoveryFile')
      .mockImplementationOnce(() => {
        throw new Error('Download blocked');
      })
      .mockImplementationOnce(() => {});

    router.push('/drive/setup');
    await router.isReady();

    const wrapper = mount(VaultSetupPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('#phrase').setValue('CorrectHorseBatteryStaple123!');
    await wrapper.find('#confirmPhrase').setValue('CorrectHorseBatteryStaple123!');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(initSpy).toHaveBeenCalledOnce();
    expect(downloadSpy).toHaveBeenCalledOnce();
    expect(router.currentRoute.value.path).toBe('/drive/setup');

    const retryBtn = wrapper
      .findAll('button.secondary-btn')
      .find((b) => b.text().includes('Tentar baixar novamente'));
    await retryBtn?.trigger('click');
    await flushPromises();

    expect(initSpy).toHaveBeenCalledOnce();
    expect(downloadSpy).toHaveBeenCalledTimes(2);
    expect(router.currentRoute.value.path).toBe('/drive/home');
  });

  it('submits valid phrase, calls initializeVault, downloads recovery file, and navigates to /drive/home', async () => {
    const initSpy = vi.spyOn(vaultSession, 'initializeVault').mockResolvedValue();
    const downloadSpy = vi
      .spyOn(recoveryFileModule, 'downloadSecurityPhraseRecoveryFile')
      .mockImplementation(() => {});

    router.push('/drive/setup');
    await router.isReady();

    const wrapper = mount(VaultSetupPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('#phrase').setValue('CorrectHorseBatteryStaple123!');
    await wrapper.find('#confirmPhrase').setValue('CorrectHorseBatteryStaple123!');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(initSpy).toHaveBeenCalledWith('CorrectHorseBatteryStaple123!');
    expect(downloadSpy).toHaveBeenCalledWith(
      'CorrectHorseBatteryStaple123!',
      expect.objectContaining({
        email: 'bob@nanika.test',
      }),
    );
    expect(router.currentRoute.value.path).toBe('/drive/home');
  });

  it('handles recovery download failure without re-creating vault, offering retry and continue options', async () => {
    const initSpy = vi.spyOn(vaultSession, 'initializeVault').mockResolvedValue();
    const downloadSpy = vi
      .spyOn(recoveryFileModule, 'downloadSecurityPhraseRecoveryFile')
      .mockImplementationOnce(() => {
        throw new Error('Download blocked by browser sandbox');
      });

    router.push('/drive/setup');
    await router.isReady();

    const wrapper = mount(VaultSetupPage, {
      global: { plugins: [router] },
    });

    await wrapper.find('#phrase').setValue('CorrectHorseBatteryStaple123!');
    await wrapper.find('#confirmPhrase').setValue('CorrectHorseBatteryStaple123!');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(initSpy).toHaveBeenCalledOnce();
    expect(downloadSpy).toHaveBeenCalledOnce();

    // Still on /drive/setup showing recovery warning
    expect(router.currentRoute.value.path).toBe('/drive/setup');
    expect(wrapper.text()).toContain('Não foi possível baixar o arquivo de recuperação');

    // Clicking "Continuar mesmo assim" proceeds without calling initializeVault again
    const continueBtn = wrapper
      .findAll('button.secondary-btn')
      .find((b) => b.text().includes('Continuar mesmo assim'));
    expect(continueBtn?.exists()).toBe(true);

    await continueBtn?.trigger('click');
    await flushPromises();

    expect(initSpy).toHaveBeenCalledOnce(); // NOT called again!
    expect(router.currentRoute.value.path).toBe('/drive/home');
  });
});
