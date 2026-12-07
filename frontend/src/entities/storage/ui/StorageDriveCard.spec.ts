import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import StorageDriveCard from './StorageDriveCard.vue';
import type { StorageTarget } from '@/entities/drive-entry/model/drive-state';

function target(overrides: Partial<StorageTarget> = {}): StorageTarget {
  return {
    key: 'local',
    provider: 'local',
    label: 'Disco local',
    externalStorageId: null,
    usedBytes: 25,
    maxBytes: 100,
    availableBytes: 75,
    nanikaUsedBytes: 25,
    status: 'ready',
    ...overrides,
  };
}

function usageWidth(wrapper: ReturnType<typeof mount>): string | undefined {
  const bar = wrapper.find('.capacity > span');
  return (bar.element as HTMLElement).style.width;
}

describe('StorageDriveCard.vue', () => {
  it('renders a local drive with capacity, usage and the local icon', () => {
    const wrapper = mount(StorageDriveCard, { props: { target: target() } });

    expect(wrapper.text()).toContain('Disco local');
    expect(wrapper.text()).toContain('75 B livre(s) de 100 B');
    expect(usageWidth(wrapper)).toBe('25%');
    expect(wrapper.find('.drive-icon').text()).toBe('hard_drive');
    expect(wrapper.find('.nanika-usage').exists()).toBe(false);
    expect(wrapper.find('.unavailable').exists()).toBe(false);
    expect(wrapper.find('button').attributes('disabled')).toBeUndefined();
  });

  it('renders a Google drive with the cloud icon and Nanika usage', () => {
    const wrapper = mount(StorageDriveCard, {
      props: {
        target: target({
          key: 'google:7',
          provider: 'google_drive',
          label: 'user@example.com',
          externalStorageId: 7,
          nanikaUsedBytes: 1536,
        }),
      },
    });

    expect(wrapper.text()).toContain('user@example.com');
    expect(wrapper.text()).toContain('Nanika: 1.5 KB');
    expect(wrapper.find('.drive-icon').text()).toBe('cloud');
  });

  it('prefers the account picture and falls back after an image error', async () => {
    const wrapper = mount(StorageDriveCard, {
      props: {
        target: target({
          key: 'google:7',
          provider: 'google_drive',
          label: 'user@example.com',
          accountPicture: 'https://example.test/old.png',
        }),
      },
    });

    expect(wrapper.find('img').attributes('src')).toBe('https://example.test/old.png');
    expect(wrapper.find('img').attributes('referrerpolicy')).toBe('no-referrer');

    await wrapper.find('img').trigger('error');
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.find('.drive-icon').text()).toBe('cloud');

    await wrapper.setProps({
      target: target({
        key: 'google:7',
        provider: 'google_drive',
        label: 'user@example.com',
        accountPicture: 'https://example.test/new.png',
      }),
    });
    expect(wrapper.find('img').attributes('src')).toBe('https://example.test/new.png');
  });

  it('clamps the usage bar and reports unknown capacity', () => {
    const overQuota = mount(StorageDriveCard, {
      props: {
        target: target({ usedBytes: 150, maxBytes: 100, availableBytes: 0 }),
      },
    });
    expect(usageWidth(overQuota)).toBe('100%');

    const unknown = mount(StorageDriveCard, {
      props: {
        target: target({ usedBytes: null, maxBytes: null, availableBytes: null }),
      },
    });
    expect(usageWidth(unknown)).toBe('0%');
    expect(unknown.text()).toContain('Espaço disponível desconhecido');
  });

  it('disables unavailable and unlinking accounts and labels their status', () => {
    const unavailable = mount(StorageDriveCard, {
      props: {
        target: target({
          key: 'google:1',
          provider: 'google_drive',
          label: 'Conta',
          status: 'unavailable',
        }),
      },
    });
    expect(unavailable.find('button').attributes('disabled')).toBeDefined();
    expect(unavailable.find('.unavailable').text()).toBe('Indisponível');

    const unlinking = mount(StorageDriveCard, {
      props: {
        target: target({
          key: 'google:2',
          provider: 'google_drive',
          label: 'Conta',
          status: 'unlinking',
        }),
      },
    });
    expect(unlinking.find('button').attributes('disabled')).toBeDefined();
    expect(unlinking.find('.unavailable').text()).toBe('Desvinculando');
  });

  it('emits the target when a ready drive is opened', async () => {
    const ready = target();
    const wrapper = mount(StorageDriveCard, { props: { target: ready } });

    await wrapper.find('button').trigger('click');

    expect(wrapper.emitted('opened')).toEqual([[ready]]);
  });
});
