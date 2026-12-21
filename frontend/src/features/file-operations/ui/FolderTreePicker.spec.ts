import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import FolderTreePicker from './FolderTreePicker.vue';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';

function folder(id: number, name: string, parentId: number | null): DriveEntry {
  return {
    id,
    kind: 'folder',
    encryptedName: `enc-${id}`,
    decryptedName: name,
    parentId,
    sizeBytes: 0,
  };
}

const folders: DriveEntry[] = [
  folder(10, 'Documentos', null),
  folder(20, 'Projetos', 10),
  folder(30, 'Fotos', null),
];

describe('FolderTreePicker.vue', () => {
  it('renders the root and sorted folders, blocking excluded descendants', () => {
    const wrapper = mount(FolderTreePicker, {
      props: {
        folders,
        excludedIds: new Set([10]),
      },
    });

    const rows = wrapper.findAll('.tree-row');
    expect(rows.map((row) => row.find('.tree-label').text())).toEqual([
      'Meu Drive',
      'Documentos',
      'Projetos',
      'Fotos',
    ]);
    expect(rows[1]?.classes()).toContain('disabled');
    expect(rows[2]?.classes()).toContain('disabled');
    expect(rows[3]?.classes()).not.toContain('disabled');
  });

  it('selects the root and confirms null', async () => {
    const wrapper = mount(FolderTreePicker, { props: { folders } });

    await wrapper.findAll('.tree-row')[0]!.trigger('click');
    expect(wrapper.findAll('.tree-row')[0]!.classes()).toContain('selected');

    await wrapper.find('.picker-btn.primary').trigger('click');
    expect(wrapper.emitted('confirmed')).toEqual([[null]]);
  });

  it('selects a folder and confirms its id', async () => {
    const wrapper = mount(FolderTreePicker, { props: { folders } });

    const photos = wrapper.findAll('.tree-row').find((row) => row.text().includes('Fotos'))!;
    await photos.trigger('click');
    await wrapper.find('.picker-btn.primary').trigger('click');

    expect(wrapper.emitted('confirmed')).toEqual([[30]]);
  });

  it('emits cancelled from the close button and backdrop', async () => {
    const wrapper = mount(FolderTreePicker, { props: { folders } });

    await wrapper.find('.picker-close').trigger('click');
    await wrapper.find('.picker-backdrop').trigger('click');

    expect(wrapper.emitted('cancelled')).toHaveLength(2);
  });

  it('ignores hidden and sentinel folders and falls back to encrypted names', () => {
    const wrapper = mount(FolderTreePicker, {
      props: {
        folders: [
          folder(1, '', null),
          { ...folder(2, 'Oculta', null), isHidden: true },
          { ...folder(3, 'Sentinela', null), id: -9999 },
          folder(4, 'Raiz', null),
        ],
      },
    });

    const labels = wrapper.findAll('.tree-label').map((node) => node.text());
    expect(labels).toEqual(['Meu Drive', 'enc-1', 'Raiz']);
  });

  it('collapses and expands a folder with children', async () => {
    const wrapper = mount(FolderTreePicker, { props: { folders } });
    const documents = wrapper
      .findAll('.tree-row')
      .find((row) => row.text().includes('Documentos'))!;
    const chevron = documents.find('.tree-chevron');
    expect(chevron.text()).toBe('expand_more');

    await chevron.trigger('click');
    expect(wrapper.findAll('.tree-label').map((node) => node.text())).toEqual([
      'Meu Drive',
      'Documentos',
      'Fotos',
    ]);
    expect(documents.find('.tree-chevron').text()).toBe('chevron_right');

    await documents.find('.tree-chevron').trigger('click');
    expect(wrapper.findAll('.tree-label').map((node) => node.text())).toContain('Projetos');
  });

  it('ignores clicks on disabled folders and the initially disabled confirm button', async () => {
    const wrapper = mount(FolderTreePicker, {
      props: { folders, excludedIds: new Set([10]) },
    });
    const confirm = wrapper.find('.picker-btn.primary');
    expect(confirm.attributes('disabled')).toBeDefined();
    await confirm.trigger('click');
    expect(wrapper.emitted('confirmed')).toBeUndefined();

    const disabled = wrapper.findAll('.tree-row').find((row) => row.text().includes('Documentos'))!;
    await disabled.trigger('click');
    expect(disabled.classes()).not.toContain('selected');
  });

  it('supports a custom root label', () => {
    const wrapper = mount(FolderTreePicker, {
      props: { folders, rootLabel: 'Pubshare' },
    });
    expect(wrapper.find('.tree-label').text()).toBe('Pubshare');
  });
});
