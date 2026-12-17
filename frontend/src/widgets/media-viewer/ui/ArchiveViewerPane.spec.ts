import { flushPromises, mount } from '@vue/test-utils';
import { zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ArchiveViewerPane from './ArchiveViewerPane.vue';
import { MAX_ARCHIVE_PREVIEW_BYTES } from '../lib/archive-viewer-utils';

function makeZipBlob(files: Record<string, string>): Blob {
  const encoder = new TextEncoder();
  const payload: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(files)) {
    payload[name] = encoder.encode(content);
  }
  const zipped = zipSync(payload);
  const copy = new Uint8Array(zipped.byteLength);
  copy.set(zipped);
  return {
    size: copy.byteLength,
    type: 'application/zip',
    arrayBuffer: async () => copy.buffer,
  } as unknown as Blob;
}

describe('ArchiveViewerPane', () => {
  it('reports a corrupted ZIP with a localized message and a download action', async () => {
    const bytes = new TextEncoder().encode('arquivo incompleto');
    const blob = { size: bytes.length, arrayBuffer: async () => bytes.buffer } as Blob;
    const wrapper = mount(ArchiveViewerPane, { props: { fileName: 'quebrado.zip', blob } });
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain('Não foi possível abrir este ZIP');
    expect(wrapper.text()).not.toContain('invalid zip data');
    await wrapper.get('.document-download-btn').trigger('click');
    expect(wrapper.emitted('download')).toHaveLength(1);
    wrapper.unmount();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists ZIP entries, filters paths, and extracts an individual entry with immediate ObjectURL revocation', async () => {
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:zip-item');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);

    const blob = makeZipBlob({
      'docs/manual.txt': 'Conteúdo do manual',
      'notas/todo.md': '# Lista',
    });
    const wrapper = mount(ArchiveViewerPane, {
      props: {
        fileName: 'pacote.zip',
        sizeBytes: blob.size,
        blob,
      },
    });
    await flushPromises();

    expect(wrapper.findAll('.archive-entry-row')).toHaveLength(2);
    expect(wrapper.text()).toContain('2 arquivos');

    await wrapper.get('.archive-filter-input').setValue('manual');
    expect(wrapper.findAll('.archive-entry-row')).toHaveLength(1);

    await wrapper.get('.archive-extract-btn').trigger('click');
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:zip-item');
  });

  it('rejects oversized ZIP blobs (>50 MiB) with download fallback', async () => {
    const huge = {
      size: MAX_ARCHIVE_PREVIEW_BYTES + 1,
      type: 'application/zip',
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as Blob;

    const wrapper = mount(ArchiveViewerPane, {
      props: {
        fileName: 'backup.zip',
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
