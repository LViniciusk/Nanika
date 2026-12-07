import { afterEach, describe, expect, it } from 'vitest';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import CommandPalette, { type PaletteCommand } from './CommandPalette.vue';

enableAutoUnmount(afterEach);

const commands: PaletteCommand[] = [
  {
    id: 'new-folder',
    label: 'Nova pasta',
    icon: 'create_new_folder',
    hint: 'Ctrl+Shift+N',
    keywords: 'criar',
  },
  { id: 'upload', label: 'Enviar arquivo', icon: 'upload', keywords: 'upload file' },
  { id: 'trash', label: 'Abrir lixeira', icon: 'delete', hint: 'Lixeira' },
];

function mountPalette(overrides: { open?: boolean; commands?: PaletteCommand[] } = {}) {
  return mount(CommandPalette, {
    attachTo: document.body,
    props: {
      open: overrides.open ?? true,
      commands: overrides.commands ?? commands,
    },
  });
}

describe('CommandPalette.vue', () => {
  it('renders nothing while closed', () => {
    const wrapper = mountPalette({ open: false });

    expect(wrapper.find('.palette').exists()).toBe(false);
    expect(wrapper.text()).toBe('');
  });

  it('opens with all commands, hints, icons and the first row active', () => {
    const wrapper = mountPalette();

    expect(wrapper.find('[role="dialog"]').attributes('aria-label')).toBe('Command palette');
    const items = wrapper.findAll('.palette-item');
    expect(items.map((item) => item.find('.palette-label').text())).toEqual([
      'Nova pasta',
      'Enviar arquivo',
      'Abrir lixeira',
    ]);
    expect(items.map((item) => item.find('.palette-icon').text())).toEqual([
      'create_new_folder',
      'upload',
      'delete',
    ]);
    expect(items[0]!.find('.palette-hint').text()).toBe('Ctrl+Shift+N');
    expect(items[0]!.classes()).toContain('active');
    expect(items[0]!.attributes('aria-selected')).toBe('true');
    expect(items[1]!.attributes('aria-selected')).toBe('false');
    expect(wrapper.find('.palette-footer').text()).toContain('Setas para navegar');
    expect(wrapper.find('.palette-footer').text()).toContain('Enter');
  });

  it('filters by label, hint and keywords with case-insensitive matching', async () => {
    const wrapper = mountPalette();
    const input = wrapper.find('.palette-search input');

    await input.setValue('CRIAR');
    expect(
      wrapper.findAll('.palette-item').map((item) => item.find('.palette-label').text()),
    ).toEqual(['Nova pasta']);

    await input.setValue('lixeira');
    expect(
      wrapper.findAll('.palette-item').map((item) => item.find('.palette-label').text()),
    ).toEqual(['Abrir lixeira']);

    await input.setValue('upload file');
    expect(
      wrapper.findAll('.palette-item').map((item) => item.find('.palette-label').text()),
    ).toEqual(['Enviar arquivo']);
  });

  it('shows the empty state when no command matches', async () => {
    const wrapper = mountPalette();

    await wrapper.find('.palette-search input').setValue('nao-existe');

    expect(wrapper.find('.palette-item').exists()).toBe(false);
    expect(wrapper.find('.palette-empty').text()).toBe('Nenhum comando encontrado.');
  });

  it('navigates with arrows, wraps around and selects the active command with Enter', async () => {
    const wrapper = mountPalette();
    const input = wrapper.find('.palette-search input');

    await input.trigger('keydown', { key: 'ArrowDown' });
    expect(wrapper.findAll('.palette-item')[1]!.classes()).toContain('active');
    await input.trigger('keydown', { key: 'ArrowDown' });
    await input.trigger('keydown', { key: 'ArrowDown' });
    expect(wrapper.findAll('.palette-item')[0]!.classes()).toContain('active');
    await input.trigger('keydown', { key: 'ArrowUp' });
    expect(wrapper.findAll('.palette-item')[2]!.classes()).toContain('active');

    await input.trigger('keydown', { key: 'Enter' });

    expect(wrapper.emitted('selected')).toEqual([['trash']]);
    expect(wrapper.emitted('update:open')).toEqual([[false]]);
    expect(wrapper.find('.palette').exists()).toBe(false);
  });

  it('resets the active row to the first match when the query changes', async () => {
    const wrapper = mountPalette();
    const input = wrapper.find('.palette-search input');

    await input.trigger('keydown', { key: 'ArrowUp' });
    expect(wrapper.findAll('.palette-item')[2]!.classes()).toContain('active');

    await input.setValue('upload file');
    expect(wrapper.find('.palette-item').classes()).toContain('active');
    expect(wrapper.find('.palette-item').attributes('aria-selected')).toBe('true');
  });

  it('closes with Escape without selecting', async () => {
    const wrapper = mountPalette();
    await nextTick();

    await wrapper.find('.palette-search input').trigger('keydown', { key: 'Escape' });

    expect(wrapper.emitted('selected')).toBeUndefined();
    expect(wrapper.emitted('update:open')).toEqual([[false]]);
    expect(wrapper.find('.palette').exists()).toBe(false);
  });

  it('wraps focus in both directions and restores the opener on a global Escape', async () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    try {
      opener.focus();
      const wrapper = mountPalette();
      await nextTick();
      const search = wrapper.get('input');
      const last = wrapper.findAll('.palette-item').at(-1)!;
      expect(document.activeElement).toBe(search.element);
      expect(opener.hasAttribute('inert')).toBe(true);

      await search.trigger('keydown', { key: 'Tab', shiftKey: true });
      expect(document.activeElement).toBe(last.element);
      await last.trigger('keydown', { key: 'Tab' });
      expect(document.activeElement).toBe(search.element);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
      await nextTick();

      expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
      expect(opener.hasAttribute('inert')).toBe(false);
      expect(document.activeElement).toBe(opener);
    } finally {
      opener.remove();
    }
  });

  it('ignores navigation and Enter when there are no commands and still closes with Escape', async () => {
    const wrapper = mountPalette({ commands: [] });
    const input = wrapper.find('.palette-search input');

    expect(wrapper.find('.palette-empty').exists()).toBe(true);
    await input.trigger('keydown', { key: 'ArrowDown' });
    await input.trigger('keydown', { key: 'ArrowUp' });
    await input.trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('selected')).toBeUndefined();

    await input.trigger('keydown', { key: 'Escape' });
    expect(wrapper.emitted('update:open')).toEqual([[false]]);
  });

  it('selects with a click and highlights rows on mouse enter', async () => {
    const wrapper = mountPalette();
    const items = wrapper.findAll('.palette-item');

    await items[1]!.trigger('mouseenter');
    expect(items[1]!.classes()).toContain('active');
    expect(items[1]!.attributes('aria-selected')).toBe('true');
    expect(items[0]!.classes()).not.toContain('active');

    await items[1]!.trigger('click');
    expect(wrapper.emitted('selected')).toEqual([['upload']]);
    expect(wrapper.emitted('update:open')).toEqual([[false]]);
    expect(wrapper.find('.palette').exists()).toBe(false);
  });

  it('resets the query and focuses the search input when reopened', async () => {
    const wrapper = mount(CommandPalette, {
      props: { open: false, commands },
      attachTo: document.body,
    });

    await wrapper.setProps({ open: true });
    await nextTick();
    await nextTick();

    const input = wrapper.find('.palette-search input').element as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('');

    await input.dispatchEvent(new Event('input'));
    await wrapper.find('.palette-search input').setValue('pasta');
    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true });
    await nextTick();

    expect((wrapper.find('.palette-search input').element as HTMLInputElement).value).toBe('');
    expect(wrapper.findAll('.palette-item')).toHaveLength(3);
    expect(wrapper.findAll('.palette-item')[0]!.classes()).toContain('active');
  });

  it('closes only on a complete backdrop click', async () => {
    const wrapper = mountPalette();

    await wrapper.find('.palette').trigger('mousedown');
    await wrapper.find('.palette-backdrop').trigger('click');
    expect(wrapper.emitted('update:open')).toBeUndefined();

    await wrapper.find('.palette-backdrop').trigger('mousedown');
    await wrapper.find('.palette-backdrop').trigger('click');
    expect(wrapper.emitted('update:open')).toEqual([[false]]);
  });
});
