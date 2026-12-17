import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import StorageTargetPicker from './StorageTargetPicker.vue';
import type { DriveEntry, StorageTarget } from '@/entities/drive-entry/model/drive-state';

function target(
  overrides: Partial<StorageTarget> & Pick<StorageTarget, 'key' | 'label'>,
): StorageTarget {
  return {
    provider: 'google_drive',
    externalStorageId: 1,
    usedBytes: 0,
    maxBytes: 8192,
    availableBytes: 8192,
    nanikaUsedBytes: 0,
    status: 'ready',
    ...overrides,
  };
}

const file: DriveEntry = {
  id: 1,
  kind: 'file',
  encryptedName: 'enc-file',
  decryptedName: 'video.mp4',
  parentId: null,
  sizeBytes: 800,
  storageProvider: 'local',
  externalStorageId: null,
};

const localTarget = target({
  key: 'local',
  label: 'Local',
  provider: 'local',
  externalStorageId: null,
  availableBytes: 4096,
});

const googleTarget = target({
  key: 'google:1',
  label: 'Conta Google',
  externalStorageId: 1,
  availableBytes: 4096,
});

const smallTarget = target({
  key: 'google:2',
  label: 'Sem espaço',
  externalStorageId: 2,
  availableBytes: 100,
});

const unavailableTarget = target({
  key: 'google:3',
  label: 'Indisponível',
  externalStorageId: 3,
  status: 'unavailable',
});

const unlinkingTarget = target({
  key: 'google:4',
  label: 'Desvinculando',
  externalStorageId: 4,
  status: 'unlinking',
});

const unknownSpaceTarget = target({
  key: 'google:5',
  label: 'Espaço desconhecido',
  externalStorageId: 5,
  availableBytes: null,
});

function mountPicker(
  overrides: {
    targets?: StorageTarget[];
    busy?: boolean;
    loadingTargets?: boolean;
    error?: string | null;
    file?: DriveEntry;
  } = {},
) {
  return mount(StorageTargetPicker, {
    props: {
      file: overrides.file ?? file,
      targets: overrides.targets ?? [
        localTarget,
        googleTarget,
        smallTarget,
        unavailableTarget,
        unlinkingTarget,
        unknownSpaceTarget,
      ],
      busy: overrides.busy,
      loadingTargets: overrides.loadingTargets,
      error: overrides.error,
    },
  });
}

describe('StorageTargetPicker.vue', () => {
  it('renders the file summary, route and every target with provider icons', () => {
    const wrapper = mountPicker();

    expect(wrapper.find('h2').text()).toBe('Mover para...');
    expect(wrapper.find('p').text()).toContain('video.mp4');
    expect(wrapper.find('p').text()).toContain('800 B');
    expect(wrapper.find('.route').text()).toBe('Local → Escolha um destino');

    const buttons = wrapper.findAll('[role="radio"]');
    expect(buttons.map((button) => button.find('span:nth-child(2)').text())).toEqual([
      'Local',
      'Conta Google',
      'Sem espaço',
      'Indisponível',
      'Desvinculando',
      'Espaço desconhecido',
    ]);
    expect(buttons[0]!.find('.material-symbols-outlined').text()).toBe('hard_drive');
    expect(buttons[1]!.find('.material-symbols-outlined').text()).toBe('cloud');
  });

  it('falls back to the encrypted name and resolves the Google source label', () => {
    const wrapper = mountPicker({
      file: {
        ...file,
        decryptedName: null,
        encryptedName: 'enc-fallback.mp4',
        storageProvider: 'google_drive',
        externalStorageId: 1,
      },
      targets: [googleTarget],
    });

    expect(wrapper.find('p').text()).toContain('enc-fallback.mp4');
    expect(wrapper.find('.route').text()).toBe('Conta Google → Escolha um destino');
  });

  it('blocks the current storage, unavailable/unlinking targets and targets without enough space', () => {
    const wrapper = mountPicker();
    const buttons = wrapper.findAll('[role="radio"]');

    expect(buttons[0]!.attributes('disabled')).toBeDefined();
    expect(buttons[0]!.text()).toContain('Armazenamento atual');
    expect(buttons[1]!.attributes('disabled')).toBeUndefined();
    expect(buttons[1]!.text()).toContain('4 KB disponíveis');
    expect(buttons[2]!.attributes('disabled')).toBeDefined();
    expect(buttons[2]!.text()).toContain('Espaço insuficiente');
    expect(buttons[3]!.attributes('disabled')).toBeDefined();
    expect(buttons[3]!.text()).toContain('Indisponível');
    expect(buttons[4]!.attributes('disabled')).toBeDefined();
    expect(buttons[4]!.text()).toContain('Desvinculando');
    expect(buttons[5]!.attributes('disabled')).toBeUndefined();
    expect(buttons[5]!.text()).toContain('Espaço disponível desconhecido');
  });

  it('selects a destination and confirms it', async () => {
    const wrapper = mountPicker();
    const google = wrapper.findAll('[role="radio"]')[1]!;

    await google.trigger('click');
    expect(google.attributes('aria-checked')).toBe('true');
    expect(google.classes()).toContain('selected');
    expect(wrapper.find('.route').text()).toBe('Local → Conta Google');

    const primary = wrapper.find('.storage-move-primary');
    expect(primary.attributes('disabled')).toBeUndefined();
    await primary.trigger('click');

    expect(wrapper.emitted('confirmed')).toEqual([[googleTarget]]);
  });

  it('disables confirmation until a destination is selected', async () => {
    const wrapper = mountPicker();
    const primary = wrapper.find('.storage-move-primary');

    expect(primary.attributes('disabled')).toBeDefined();
    await primary.trigger('click');
    expect(wrapper.emitted('confirmed')).toBeUndefined();
  });

  it('shows the busy state and blocks selection changes', async () => {
    const wrapper = mountPicker();
    await wrapper.findAll('[role="radio"]')[1]!.trigger('click');
    await wrapper.setProps({ busy: true });

    expect(wrapper.find('.storage-move-primary').text()).toBe('Movendo...');
    expect(wrapper.find('.storage-move-primary').attributes('disabled')).toBeDefined();
    expect(wrapper.findAll('footer button')[0]!.attributes('disabled')).toBeDefined();
    expect(
      wrapper
        .findAll('[role="radio"]')
        .every((button) => button.attributes('disabled') !== undefined),
    ).toBe(true);
  });

  it('shows the loading and error states', () => {
    const loading = mountPicker({ loadingTargets: true });
    expect(loading.text()).toContain('Atualizando destinos...');
    expect(loading.find('.storage-move-primary').attributes('disabled')).toBeDefined();
    expect(
      loading
        .findAll('[role="radio"]')
        .every((button) => button.attributes('disabled') !== undefined),
    ).toBe(true);

    const error = mountPicker({ error: 'Falha ao carregar destinos' });
    expect(error.find('[role="alert"]').text()).toBe('Falha ao carregar destinos');
  });

  it('cancels from the button and the backdrop', async () => {
    const wrapper = mountPicker();

    await wrapper.findAll('footer button')[0]!.trigger('click');
    await wrapper.find('.backdrop').trigger('click');

    expect(wrapper.emitted('cancelled')).toHaveLength(2);
  });

  it('never confirms a disabled destination even if a click reaches its handler', async () => {
    const wrapper = mountPicker();
    const current = wrapper.findAll('[role="radio"]')[0]!;
    await current.trigger('click');

    expect(wrapper.find('.storage-move-primary').attributes('disabled')).toBeDefined();
    await wrapper.find('.storage-move-primary').trigger('click');
    expect(wrapper.emitted('confirmed')).toBeUndefined();
  });
});
