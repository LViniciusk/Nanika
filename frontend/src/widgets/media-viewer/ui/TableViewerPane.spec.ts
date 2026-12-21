import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import TableViewerPane from './TableViewerPane.vue';
import { MAX_TABLE_PREVIEW_BYTES, TABLE_ROW_WINDOW_STEP } from '../lib/csv-parser';

function csvBlob(content: string, type = 'text/csv'): Blob {
  const bytes = new TextEncoder().encode(content);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return {
    size: copy.byteLength,
    type,
    arrayBuffer: async () => copy.buffer,
  } as unknown as Blob;
}

describe('TableViewerPane', () => {
  it('renders CSV rows, sorts columns, filters rows, and windows large tables', async () => {
    const lines = ['nome,pontos'];
    for (let i = 1; i <= TABLE_ROW_WINDOW_STEP + 5; i++) {
      lines.push(`Usuario ${i},${i}`);
    }
    const wrapper = mount(TableViewerPane, {
      props: {
        fileName: 'ranking.csv',
        sizeBytes: 2048,
        blob: csvBlob(lines.join('\n')),
      },
    });
    await flushPromises();

    expect(wrapper.findAll('tbody tr')).toHaveLength(TABLE_ROW_WINDOW_STEP);
    expect(wrapper.find('.table-more-btn').exists()).toBe(true);

    await wrapper.find('.table-more-btn').trigger('click');
    expect(wrapper.findAll('tbody tr')).toHaveLength(TABLE_ROW_WINDOW_STEP + 5);

    const sortButtons = wrapper.findAll('.sort-header-btn');
    await sortButtons[1]!.trigger('click');
    await sortButtons[1]!.trigger('click');
    expect(wrapper.findAll('tbody tr')[0]!.text()).toContain(String(TABLE_ROW_WINDOW_STEP + 5));

    await wrapper.get('.table-filter-input').setValue('Usuario 205');
    expect(wrapper.findAll('tbody tr')).toHaveLength(1);
    expect(wrapper.get('tbody tr').text()).toContain('Usuario 205');
  });

  it('rejects oversized tables (>10 MiB) with download fallback', async () => {
    const huge = {
      size: MAX_TABLE_PREVIEW_BYTES + 1,
      type: 'text/csv',
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as Blob;

    const wrapper = mount(TableViewerPane, {
      props: {
        fileName: 'grande.csv',
        sizeBytes: huge.size,
        blob: huge,
      },
    });
    await flushPromises();

    expect(wrapper.get('.document-error-text').text()).toContain('limite');
    await wrapper.get('.document-download-btn').trigger('click');
    expect(wrapper.emitted('download')).toHaveLength(1);
  });
});
