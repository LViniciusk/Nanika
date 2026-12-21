import { describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import TextViewerPane from './TextViewerPane.vue';

function blobFromBytes(bytes: Uint8Array, type = 'text/plain'): Blob {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return {
    size: copy.byteLength,
    type,
    arrayBuffer: async () => copy.buffer,
  } as unknown as Blob;
}

function textBlob(content: string, type = 'text/plain'): Blob {
  return blobFromBytes(new TextEncoder().encode(content), type);
}

describe('TextViewerPane.vue', () => {
  it('renders escaped UTF-8 code lines safely (XSS-safe), wraps lines, and copies text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const payload = '<script>window.__xss=1</script>\nCafé ☕ linha 2';
    const wrapper = mount(TextViewerPane, {
      props: {
        fileName: 'pagina.html',
        sizeBytes: payload.length,
        blob: textBlob(payload, 'text/html'),
      },
    });
    await flushPromises();

    expect(wrapper.find('script').exists()).toBe(false);
    expect(wrapper.text()).toContain('<script>window.__xss=1</script>');
    expect(wrapper.text()).toContain('Café ☕ linha 2');
    expect(wrapper.text()).toContain('2 linhas');

    const body = wrapper.get('.text-scroll-body');
    expect(body.classes()).toContain('wrapped');
    await wrapper
      .findAll('.text-tool-btn')
      .find((b) => b.text() === 'Quebrar linha')!
      .trigger('click');
    expect(body.classes()).not.toContain('wrapped');

    await wrapper
      .findAll('.text-tool-btn')
      .find((b) => b.text() === 'Copiar')!
      .trigger('click');
    expect(writeText).toHaveBeenCalledWith(payload);
  });

  it('pretty-prints valid JSON and filters lines with search navigation', async () => {
    const wrapper = mount(TextViewerPane, {
      props: {
        fileName: 'config.json',
        sizeBytes: 30,
        blob: textBlob('{"alpha":1,"beta":"Nanika"}', 'application/json'),
      },
    });
    await flushPromises();

    await wrapper
      .findAll('.text-tool-btn')
      .find((b) => b.text() === 'Formatar JSON')!
      .trigger('click');
    expect(wrapper.text()).toContain('"alpha": 1');

    const input = wrapper.get('.text-search-input');
    await input.setValue('nanika');
    expect(wrapper.get('.text-match-count').text()).toBe('1/1');
    expect(wrapper.get('mark.is-active-match').text()).toBe('Nanika');
  });

  it('scrolls to the exact occurrence on a long line and navigates repeated matches', async () => {
    const scrollIntoView = vi.fn();
    const originalScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const wrapper = mount(TextViewerPane, {
      props: { fileName: 'linha.txt', blob: textBlob(`${'x'.repeat(12000)} Café e café`) },
    });
    try {
      await flushPromises();
      expect(wrapper.text()).toContain('1 linha');
      await wrapper.get('input[type="search"]').setValue('CAFÉ');
      await flushPromises();
      expect(wrapper.get('.text-match-count').text()).toBe('1/2');
      expect(wrapper.get('mark.is-active-match').text()).toBe('Café');
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
      await wrapper.get('[aria-label="Próxima ocorrência"]').trigger('click');
      expect(wrapper.get('mark.is-active-match').text()).toBe('café');
    } finally {
      wrapper.unmount();
      HTMLElement.prototype.scrollIntoView = originalScroll;
    }
  });

  it('rejects binary files disguised as .txt and oversized blobs (>5 MiB) with download fallback', async () => {
    const binWrapper = mount(TextViewerPane, {
      props: {
        fileName: 'falso.txt',
        sizeBytes: 10,
        blob: blobFromBytes(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01])),
      },
    });
    await flushPromises();

    expect(binWrapper.get('.document-error-text').text()).toContain('binários');
    await binWrapper.get('.document-download-btn').trigger('click');
    expect(binWrapper.emitted('download')).toHaveLength(1);

    const hugeWrapper = mount(TextViewerPane, {
      props: {
        fileName: 'gigante.log',
        sizeBytes: 6 * 1024 * 1024,
        blob: {
          size: 6 * 1024 * 1024,
          arrayBuffer: async () => new ArrayBuffer(0),
        } as unknown as Blob,
      },
    });
    await flushPromises();
    expect(hugeWrapper.get('.document-error-text').text()).toContain('limite');
  });

  it('renders Markdown preview safely without v-html or auto-fetched images and toggles to code mode', async () => {
    const md = [
      '# Documento',
      '',
      'Veja [site](https://nanika.app), [ruim](javascript:alert(1)) e ![foto](https://evil.test/img.png).',
    ].join('\n');

    const wrapper = mount(TextViewerPane, {
      props: {
        fileName: 'README.md',
        sizeBytes: md.length,
        blob: textBlob(md, 'text/markdown'),
      },
    });
    await flushPromises();

    expect(wrapper.find('.markdown-preview h1').text()).toBe('Documento');
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.find('.markdown-preview a').attributes('href')).toBe('https://nanika.app/');
    expect(wrapper.find('.md-blocked-link').text()).toBe('ruim');
    expect(wrapper.find('.md-image-placeholder').text()).toContain('Imagem não exibida');

    await wrapper
      .findAll('.text-tool-btn')
      .find((b) => b.text() === 'Código')!
      .trigger('click');
    expect(wrapper.find('.text-lines').exists()).toBe(true);
    expect(wrapper.text()).toContain('# Documento');
  });

  it('renders a PNG embedded in Markdown without requesting an external image', async () => {
    const png =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZpyoAAAAASUVORK5CYII=';
    const wrapper = mount(TextViewerPane, {
      props: {
        fileName: 'imagem.md',
        blob: textBlob(`![pixel](${png})\n![fora](https://example.test/pixel.png)`),
      },
    });
    await flushPromises();
    expect(wrapper.findAll('img')).toHaveLength(1);
    expect(wrapper.get('img[alt="pixel"]').attributes('src')).toBe(png);
    expect(wrapper.get('.md-image-placeholder').text()).toContain('fora');
    wrapper.unmount();
  });
});
