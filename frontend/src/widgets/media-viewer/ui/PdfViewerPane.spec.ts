import { mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PdfViewerPane from './PdfViewerPane.vue';
import { MAX_PDF_PREVIEW_BYTES } from '../lib/pdf-viewer-utils';

const pdfMock = vi.hoisted(() => {
  const renderCancel = vi.fn();
  const pageRender = vi.fn(() => ({
    promise: Promise.resolve(),
    cancel: renderCancel,
  }));
  const pageGetViewport = vi.fn(
    ({ scale = 1, rotation = 0 }: { scale?: number; rotation?: number }) => ({
      width: (rotation % 180 === 90 ? 800 : 600) * scale,
      height: (rotation % 180 === 90 ? 600 : 800) * scale,
    }),
  );
  const docCleanup = vi.fn(async () => undefined);
  const taskDestroy = vi.fn(async () => undefined);
  const getPage = vi.fn(async (pageNumber: number) => ({
    pageNumber,
    getViewport: pageGetViewport,
    render: pageRender,
  }));
  const getDocument = vi.fn();

  return {
    renderCancel,
    pageRender,
    pageGetViewport,
    docCleanup,
    taskDestroy,
    getPage,
    getDocument,
  };
});

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: pdfMock.getDocument,
}));
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '/assets/pdf.worker.mjs' }));

function makePdfBlob(bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46])): Blob {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return {
    size: copy.byteLength,
    type: 'application/pdf',
    arrayBuffer: async () => copy.buffer,
  } as unknown as Blob;
}

describe('PdfViewerPane', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pdfMock.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({
        numPages: 3,
        getPage: pdfMock.getPage,
        cleanup: pdfMock.docCleanup,
      }),
      destroy: pdfMock.taskDestroy,
    }));
  });

  it('renders PDF page 1 and supports navigation, zoom, rotation, and cleanup', async () => {
    const wrapper = mount(PdfViewerPane, {
      props: {
        fileName: 'relatorio.pdf',
        sizeBytes: 1024,
        blob: makePdfBlob(),
      },
    });

    await vi.waitFor(() => expect(pdfMock.getPage).toHaveBeenCalledWith(1));
    const { GlobalWorkerOptions } = await import('pdfjs-dist');
    expect(GlobalWorkerOptions.workerSrc).toBe('/assets/pdf.worker.mjs');
    expect(pdfMock.getDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        useWorkerFetch: false,
        useSystemFonts: true,
      }),
    );
    expect(wrapper.get('.pdf-page-total').text()).toBe('/ 3');

    await wrapper.get('[aria-label="Próxima página"]').trigger('click');
    await vi.waitFor(() => expect(pdfMock.getPage).toHaveBeenCalledWith(2));

    await wrapper.get('[aria-label="Aumentar zoom"]').trigger('click');
    await wrapper.get('[aria-label="Girar 90 graus"]').trigger('click');
    await vi.waitFor(() =>
      expect(pdfMock.pageGetViewport).toHaveBeenCalledWith(
        expect.objectContaining({ rotation: 90 }),
      ),
    );

    wrapper.unmount();
    await vi.waitFor(() => {
      expect(pdfMock.docCleanup).toHaveBeenCalledTimes(1);
      expect(pdfMock.taskDestroy).toHaveBeenCalledTimes(1);
    });
  });

  it('shows password fallback with download button when PDF is encrypted', async () => {
    const passwordErr = new Error('Need password');
    passwordErr.name = 'PasswordException';
    pdfMock.getDocument.mockReturnValueOnce({
      promise: Promise.reject(passwordErr),
      destroy: pdfMock.taskDestroy,
    });

    const wrapper = mount(PdfViewerPane, {
      props: {
        fileName: 'protegido.pdf',
        sizeBytes: 2048,
        blob: makePdfBlob(),
      },
    });

    await vi.waitFor(() => expect(wrapper.find('.document-error-text').exists()).toBe(true));
    expect(wrapper.get('.document-error-text').text()).toContain('protegido por senha');
    await wrapper.get('.document-download-btn').trigger('click');
    expect(wrapper.emitted('download')).toBeTruthy();
  });

  it('rejects PDFs exceeding MAX_PDF_PREVIEW_BYTES', async () => {
    const hugeBlob = {
      size: MAX_PDF_PREVIEW_BYTES + 1,
      type: 'application/pdf',
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as Blob;

    const wrapper = mount(PdfViewerPane, {
      props: {
        fileName: 'enorme.pdf',
        sizeBytes: hugeBlob.size,
        blob: hugeBlob,
      },
    });

    await vi.waitFor(() => expect(wrapper.find('.document-error-text').exists()).toBe(true));
    expect(pdfMock.getDocument).not.toHaveBeenCalled();
    expect(wrapper.get('.document-error-text').text()).toContain('limite');
  });
});
