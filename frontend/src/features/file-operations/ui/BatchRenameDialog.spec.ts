import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import BatchRenameDialog from './BatchRenameDialog.vue';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';

function entry(id: number, name: string | null, kind: 'file' | 'folder' = 'file'): DriveEntry {
  return {
    id,
    kind,
    encryptedName: `enc-${id}`,
    decryptedName: name,
    parentId: null,
    sizeBytes: 0,
  };
}

const files: DriveEntry[] = [entry(1, 'a.txt'), entry(2, 'Pasta', 'folder')];

describe('BatchRenameDialog.vue', () => {
  it('initializes one editable name per item and labels the selection', () => {
    const wrapper = mount(BatchRenameDialog, { props: { files } });

    const inputs = wrapper.findAll('.rename-row input');
    expect(inputs).toHaveLength(2);
    expect((inputs[0]!.element as HTMLInputElement).value).toBe('a.txt');
    expect((inputs[1]!.element as HTMLInputElement).value).toBe('Pasta');
    expect(inputs[1]!.attributes('aria-label')).toBe('Novo nome para Pasta');
    expect(wrapper.find('.rename-header p').text()).toContain('2 itens');
    expect(
      wrapper.findAll('.rename-row .material-symbols-outlined').map((icon) => icon.text()),
    ).toEqual(['description', 'folder']);
  });

  it('falls back to the encrypted name and uses the singular label', () => {
    const wrapper = mount(BatchRenameDialog, {
      props: { files: [entry(5, null)] },
    });

    const input = wrapper.find('.rename-row input');
    expect((input.element as HTMLInputElement).value).toBe('enc-5');
    expect(wrapper.find('.rename-original').text()).toBe('enc-5');
    expect(wrapper.find('.rename-header p').text()).toContain('1 item');
  });

  it('updates only the edited row and trims names on confirmation', async () => {
    const wrapper = mount(BatchRenameDialog, { props: { files } });
    const inputs = wrapper.findAll('.rename-row input');

    await inputs[0]!.setValue('  novo.txt  ');
    expect((inputs[0]!.element as HTMLInputElement).value).toBe('  novo.txt  ');
    expect((inputs[1]!.element as HTMLInputElement).value).toBe('Pasta');

    await wrapper.find('.rename-btn.primary').trigger('click');

    expect(wrapper.emitted('confirmed')).toEqual([
      [
        [
          { entry: files[0], name: 'novo.txt' },
          { entry: files[1], name: 'Pasta' },
        ],
      ],
    ]);
  });

  it('blocks confirmation while any name is empty and does not emit', async () => {
    const wrapper = mount(BatchRenameDialog, { props: { files } });
    const inputs = wrapper.findAll('.rename-row input');

    await inputs[1]!.setValue('   ');

    const primary = wrapper.find('.rename-btn.primary');
    expect(primary.attributes('disabled')).toBeDefined();
    await primary.trigger('click');
    expect(wrapper.emitted('confirmed')).toBeUndefined();
  });

  it('re-enables confirmation after filling a previously empty name', async () => {
    const wrapper = mount(BatchRenameDialog, { props: { files } });
    const inputs = wrapper.findAll('.rename-row input');

    await inputs[0]!.setValue('');
    expect(wrapper.find('.rename-btn.primary').attributes('disabled')).toBeDefined();

    await inputs[0]!.setValue('restaurado.txt');
    expect(wrapper.find('.rename-btn.primary').attributes('disabled')).toBeUndefined();
  });

  it('rejects slashes and duplicate names before emitting', async () => {
    const wrapper = mount(BatchRenameDialog, { props: { files } });
    const inputs = wrapper.findAll('.rename-row input');
    const primary = wrapper.find('.rename-btn.primary');

    await inputs[0]!.setValue('pasta/a.txt');
    expect(primary.attributes('disabled')).toBeDefined();
    expect(wrapper.find('.rename-error').text()).toContain('não podem conter');
    await primary.trigger('click');
    expect(wrapper.emitted('confirmed')).toBeUndefined();

    await inputs[0]!.setValue('igual.txt');
    await inputs[1]!.setValue('IGUAL.txt');
    expect(primary.attributes('disabled')).toBeDefined();
    expect(wrapper.find('.rename-error').text()).toContain('duplicados');
    await primary.trigger('click');
    expect(wrapper.emitted('confirmed')).toBeUndefined();

    await inputs[1]!.setValue('diferente.txt');
    expect(primary.attributes('disabled')).toBeUndefined();
    await primary.trigger('click');
    expect(wrapper.emitted('confirmed')?.[0]).toEqual([
      [
        { entry: files[0], name: 'igual.txt' },
        { entry: files[1], name: 'diferente.txt' },
      ],
    ]);
  });

  it('cancels from the close button and the cancel button', async () => {
    const wrapper = mount(BatchRenameDialog, { props: { files } });

    await wrapper.find('.rename-close').trigger('click');
    await wrapper.findAll('.rename-btn')[0]!.trigger('click');

    expect(wrapper.emitted('cancelled')).toHaveLength(2);
  });

  it('cancels only on a complete backdrop click', async () => {
    const wrapper = mount(BatchRenameDialog, { props: { files } });

    await wrapper.find('.rename-dialog').trigger('mousedown');
    await wrapper.find('.rename-backdrop').trigger('click');
    expect(wrapper.emitted('cancelled')).toBeUndefined();

    await wrapper.find('.rename-backdrop').trigger('mousedown');
    await wrapper.find('.rename-backdrop').trigger('click');
    expect(wrapper.emitted('cancelled')).toHaveLength(1);
  });
});
