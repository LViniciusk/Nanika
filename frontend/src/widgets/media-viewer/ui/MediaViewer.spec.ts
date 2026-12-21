import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import MediaViewer from './MediaViewer.vue';
import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';

vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '/assets/pdf.worker.mjs' }));

const { decryptEntryMock, transcodeToProxyMock } = vi.hoisted(() => ({
  decryptEntryMock: vi.fn(),
  transcodeToProxyMock: vi.fn(),
}));
vi.mock('@/features/file-transfer/model/file-transfer', () => ({ decryptEntry: decryptEntryMock }));
vi.mock('@/entities/drive-entry/lib/video-transcoder', () => ({
  videoTranscoder: { transcodeToProxy: transcodeToProxyMock },
}));
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: vi.fn(() => ({
    promise: Promise.resolve({
      numPages: 1,
      getPage: vi.fn(async () => ({
        getViewport: () => ({ width: 600, height: 800 }),
        render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
      })),
      cleanup: vi.fn(async () => undefined),
    }),
    destroy: vi.fn(async () => undefined),
  })),
}));

const videoStreamState = vi.hoisted(() => ({ instances: [] as any[] }));
vi.mock('@/entities/drive-entry/lib/video-stream', async () => {
  const { ref } = await import('vue');
  class VideoStreamService {
    errorRef = ref<string | null>(null);
    initializeStream = vi.fn().mockResolvedValue(undefined);
    destroyStream = vi.fn();
    error = () => this.errorRef.value;

    constructor() {
      videoStreamState.instances.push(this);
    }
  }
  return { VideoStreamService };
});

const entry: DriveEntry = {
  id: 1,
  kind: 'file',
  encryptedName: 'enc',
  decryptedName: 'foto.png',
  parentId: null,
  sizeBytes: 10,
  mimeType: 'image/png',
};

const secondImage: DriveEntry = {
  ...entry,
  id: 2,
  encryptedName: 'enc2',
  decryptedName: 'segunda.png',
};

const thirdImage: DriveEntry = {
  ...entry,
  id: 3,
  encryptedName: 'enc3',
  decryptedName: 'terceira.png',
};

const videoEntry: DriveEntry = {
  id: 10,
  kind: 'file',
  encryptedName: 'enc-video',
  decryptedName: 'clip.mp4',
  parentId: null,
  sizeBytes: 1024,
  mimeType: 'video/mp4',
};

const audioEntry: DriveEntry = {
  id: 20,
  kind: 'file',
  encryptedName: 'enc-audio',
  decryptedName: 'musica.mp3',
  parentId: null,
  sizeBytes: 512,
  mimeType: 'audio/mpeg',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mountViewer(props: Record<string, unknown> = {}, options: Record<string, unknown> = {}) {
  const wrapper = mount(MediaViewer, {
    props: { entry, ...props },
    global: {
      stubs: {
        ShareModal: {
          name: 'ShareModal',
          emits: ['close'],
          template: '<div class="share-modal-stub" @click="$emit(\'close\')" />',
        },
      },
    },
    ...options,
  });
  mountedWrappers.push(wrapper);
  return wrapper;
}

const mountedWrappers: VueWrapper[] = [];

function lastVideoStream(): any {
  return videoStreamState.instances[videoStreamState.instances.length - 1];
}

async function mountVideoReady(
  overrides: Partial<DriveEntry> = {},
  options: Record<string, unknown> = {},
) {
  const wrapper = mountViewer(
    {
      entry: { ...videoEntry, ...overrides },
      thumbnailUrl: 'data:image/jpeg;base64,thumb',
    },
    options,
  );
  await vi.waitFor(() => expect(wrapper.find('.play-overlay-btn').exists()).toBe(true));
  await wrapper.find('.play-overlay-btn').trigger('click');
  await vi.waitFor(() => expect(wrapper.find('.video-node').exists()).toBe(true));
  const video = wrapper.find('.video-node').element as HTMLVideoElement;
  Object.defineProperty(video, 'duration', { value: 120, configurable: true });
  Object.defineProperty(video, 'currentTime', {
    value: 0,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(video, 'paused', {
    value: true,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(video, 'buffered', {
    value: {
      length: 1,
      start: () => 0,
      end: () => 30,
    },
    configurable: true,
  });
  await wrapper.find('.video-node').trigger('loadedmetadata');
  await wrapper.find('.video-node').trigger('loadeddata');
  await nextTick();
  return { wrapper, video };
}

describe('MediaViewer', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    videoStreamState.instances.length = 0;
    transcodeToProxyMock.mockReset();
    decryptEntryMock.mockReset();
    decryptEntryMock.mockImplementation(async (_entry, onProgress) => {
      onProgress?.({ loaded: 10, total: 10 });
      return new Blob(['image'], { type: 'image/png' });
    });
    Object.defineProperty(URL, 'createObjectURL', {
      value: vi.fn(() => 'blob:image'),
      configurable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true });
    Object.defineProperty(globalThis, 'createImageBitmap', {
      value: vi.fn().mockRejectedValue(new Error('no preview')),
      configurable: true,
      writable: true,
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        blob: async () => new Blob(['remote'], { type: 'image/png' }),
      }),
    );
  });

  afterEach(() => {
    for (const wrapper of mountedWrappers.splice(0)) wrapper.unmount();
    vi.unstubAllGlobals();
  });

  it('closes an image by clicking outside or by the X button in the default theme', async () => {
    const backdropWrapper = mountViewer();
    await vi.waitFor(() => expect(backdropWrapper.find('.image-node').exists()).toBe(true));
    await backdropWrapper.find('.player-backdrop').trigger('click');
    expect(backdropWrapper.emitted('close')).toBeTruthy();

    const closeWrapper = mountViewer();
    await vi.waitFor(() => expect(closeWrapper.find('.image-node').exists()).toBe(true));
    await closeWrapper.find('[aria-label="Fechar visualizador"]').trigger('click');
    expect(closeWrapper.emitted('close')).toBeTruthy();
  });

  it('decrypts an image and renders it in the viewer', async () => {
    const wrapper = mountViewer();

    await vi.waitFor(() => expect(wrapper.find('.image-node').exists()).toBe(true));
    expect(wrapper.find('.image-node').attributes('src')).toBe('blob:image');
    await wrapper.find('.player-header-bar [aria-label="Fechar visualizador"]').trigger('click');
    expect(wrapper.emitted('close')).toBeTruthy();
  });

  it('traps image preview focus and returns it to the opener', async () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const wrapper = mountViewer({}, { attachTo: document.body });
    try {
      await vi.waitFor(() => expect(wrapper.find('.image-node').exists()).toBe(true));
      const dialog = wrapper.get('[role="dialog"]');
      const close = dialog.get('[aria-label="Fechar visualizador"]').element as HTMLElement;
      opener.focus();
      expect(dialog.element.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).toBe(close);
      const stops = dialog
        .findAll('button')
        .filter(
          (button) =>
            !button.attributes('disabled') &&
            (button.element as HTMLButtonElement).disabled === false,
        );
      const first = stops[0]!.element as HTMLElement;
      const last = stops.at(-1)!.element as HTMLElement;
      first.focus();
      first.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(document.activeElement).toBe(last);
      last.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
      );
      expect(document.activeElement).toBe(first);
      wrapper.unmount();
      mountedWrappers.splice(mountedWrappers.indexOf(wrapper), 1);
      expect(document.activeElement).toBe(opener);
    } finally {
      opener.remove();
    }
  });

  it('uses the first Space press to play an audio preview', async () => {
    const wrapper = mountViewer({ entry: audioEntry }, { attachTo: document.body });
    await vi.waitFor(() => expect(wrapper.find('audio').exists()).toBe(true));
    const player = wrapper.get('[role="dialog"]');
    expect(document.activeElement).toBe(player.element);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    await player.trigger('keydown', { key: ' ' });
    expect(play).toHaveBeenCalledOnce();
    expect(wrapper.emitted('close')).toBeUndefined();
  });

  describe('image loading', () => {
    it('shows the decrypt progress overlay until the image is ready', async () => {
      const pending = deferred<Blob>();
      decryptEntryMock.mockImplementation((_entry, onProgress) => {
        onProgress?.({ loaded: 5, total: 10 });
        return pending.promise;
      });

      const wrapper = mountViewer();

      await vi.waitFor(() =>
        expect(wrapper.find('.loading-overlay').text()).toContain(
          'Carregando e descriptografando...50%',
        ),
      );

      pending.resolve(new Blob(['image'], { type: 'image/png' }));
      await vi.waitFor(() => expect(wrapper.find('.image-node').exists()).toBe(true));
      await wrapper.find('.image-node').trigger('load');
      expect(wrapper.find('.loading-overlay').exists()).toBe(false);
      expect(wrapper.find('.image-status-bar').text()).toContain('10 B');
    });

    it('shows an error overlay and retries the decryption', async () => {
      decryptEntryMock
        .mockRejectedValueOnce(new Error('Falha de rede ao descriptografar'))
        .mockResolvedValueOnce(new Blob(['image'], { type: 'image/png' }));

      const wrapper = mountViewer();

      await vi.waitFor(() =>
        expect(wrapper.find('.error-overlay').text()).toContain('Falha de rede ao descriptografar'),
      );
      expect(wrapper.find('[aria-label="Fechar visualizador"]').exists()).toBe(true);

      await wrapper.find('.error-overlay .retry-btn').trigger('click');

      await vi.waitFor(() => expect(wrapper.find('.image-node').exists()).toBe(true));
      expect(decryptEntryMock).toHaveBeenCalledTimes(2);
      expect(wrapper.find('.error-overlay').exists()).toBe(false);
    });

    it('marks a broken image blob and exposes the retry overlay', async () => {
      (globalThis.createImageBitmap as any).mockRejectedValueOnce(new Error('no preview'));

      const wrapper = mountViewer();
      await vi.waitFor(() => expect(wrapper.find('img.image-node').exists()).toBe(true));

      await wrapper.find('img.image-node').trigger('error');

      expect(wrapper.find('.error-overlay').text()).toContain('Falha ao carregar a imagem.');
    });

    it('fetches public plaintext images directly from the pubshare URL', async () => {
      (globalThis.createImageBitmap as any).mockRejectedValueOnce(new Error('no preview'));
      const publicEntry: DriveEntry = {
        ...entry,
        pubsharePlaintext: true,
        pubshareUrl: '/backend/pubshare/items/1/content',
      };

      const wrapper = mountViewer({ entry: publicEntry });

      await vi.waitFor(() => expect(wrapper.find('img.image-node').exists()).toBe(true));
      expect(decryptEntryMock).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledWith(publicEntry.pubshareUrl, {
        credentials: 'include',
        redirect: 'error',
        signal: expect.any(AbortSignal),
      });
      expect(wrapper.find('img.image-node').attributes('src')).toBe('blob:image');
    });

    it('surfaces an HTTP error for an unavailable pubshare image', async () => {
      (fetch as any).mockResolvedValue({
        ok: false,
        status: 404,
        blob: async () => new Blob([]),
      });

      const wrapper = mountViewer({
        entry: { ...entry, pubsharePlaintext: true, pubshareUrl: '/missing' },
      });

      await vi.waitFor(() => expect(wrapper.find('.error-overlay').text()).toContain('HTTP 404'));
      expect(decryptEntryMock).not.toHaveBeenCalled();
    });

    it('renders a downscaled bitmap on the canvas', async () => {
      (globalThis.createImageBitmap as any).mockResolvedValue({
        width: 800,
        height: 600,
        close: vi.fn(),
      });
      const wrapper = mountViewer({ thumbnailUrl: 'data:image/jpeg;base64,thumb' });

      await vi.waitFor(() => expect(wrapper.find('canvas.image-node').exists()).toBe(true));

      const canvas = wrapper.find('canvas.image-node');
      expect(canvas.attributes('width')).toBe('800');
      expect(canvas.attributes('height')).toBe('600');
      expect(HTMLCanvasElement.prototype.getContext).toHaveBeenCalledWith('2d');

      expect(wrapper.find('.image-status-bar').text()).toContain('100%');
    });

    it('waits for the foreground image before prefetching neighbors', async () => {
      const wrapper = mountViewer({
        entry,
        playlist: [entry, secondImage, thirdImage],
      });

      const fetchedNeighbor = () =>
        decryptEntryMock.mock.calls.some(([item]) => item.id === secondImage.id);
      await vi.waitFor(() => expect(wrapper.find('img.image-node').exists()).toBe(true));
      expect(fetchedNeighbor()).toBe(false);
      await wrapper.find('img.image-node').trigger('load');

      await vi.waitFor(() => expect(fetchedNeighbor()).toBe(true));
      expect(wrapper.find('.image-node').exists()).toBe(true);
      expect(wrapper.find('.nav-controls').exists()).toBe(true);

      wrapper.unmount();
      expect(URL.revokeObjectURL).toHaveBeenCalled();
    });
  });

  describe('image navigation and transforms', () => {
    it('navigates with the header buttons and arrow keys', async () => {
      const wrapper = mountViewer({
        entry: secondImage,
        playlist: [entry, secondImage, thirdImage],
      });
      await vi.waitFor(() => expect(wrapper.find('.image-node').exists()).toBe(true));

      const buttons = wrapper.findAll('.nav-controls button');
      expect(buttons).toHaveLength(2);
      await buttons[0]!.trigger('click');
      expect(wrapper.emitted('change')?.[0]).toEqual([entry]);

      await buttons[1]!.trigger('click');
      expect(wrapper.emitted('change')?.[1]).toEqual([thirdImage]);

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
      expect(wrapper.emitted('change')?.[2]).toEqual([entry]);

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      expect(wrapper.emitted('change')?.[3]).toEqual([thirdImage]);
    });

    it('disables previous on the first item and next on the last item', async () => {
      const firstWrapper = mountViewer({ entry, playlist: [entry, secondImage] });
      await vi.waitFor(() => expect(firstWrapper.find('.image-node').exists()).toBe(true));
      expect(firstWrapper.find('.nav-controls button').attributes('disabled')).toBeDefined();

      const lastWrapper = mountViewer({
        entry: secondImage,
        playlist: [entry, secondImage],
      });
      await vi.waitFor(() => expect(lastWrapper.find('.image-node').exists()).toBe(true));
      const buttons = lastWrapper.findAll('.nav-controls button');
      expect(buttons[0]!.attributes('disabled')).toBeUndefined();
      expect(buttons[1]!.attributes('disabled')).toBeDefined();
    });

    it('zooms with the toolbar, wheel and status bar until the limits', async () => {
      const wrapper = mountViewer();
      await vi.waitFor(() => expect(wrapper.find('.image-node').exists()).toBe(true));

      const status = () => wrapper.find('.image-status-bar').text();
      expect(status()).toContain('100%');

      await wrapper.find('[title="Aumentar Zoom"]').trigger('click');
      expect(status()).toContain('125%');
      await wrapper.find('[title="Diminuir Zoom"]').trigger('click');
      expect(status()).toContain('100%');

      await wrapper.find('.image-wrapper').trigger('wheel', { deltaY: -1 });
      expect(status()).toContain('125%');
      await wrapper.find('.image-wrapper').trigger('wheel', { deltaY: 1 });
      expect(status()).toContain('100%');

      for (let index = 0; index < 12; index += 1) {
        await wrapper.find('[title="Aumentar Zoom"]').trigger('click');
      }
      expect(status()).toContain('300%');
      expect(wrapper.find('[title="Aumentar Zoom"]').attributes('disabled')).toBeDefined();

      for (let index = 0; index < 12; index += 1) {
        await wrapper.find('[title="Diminuir Zoom"]').trigger('click');
      }
      expect(status()).toContain('25%');
      expect(wrapper.find('[title="Diminuir Zoom"]').attributes('disabled')).toBeDefined();

      await wrapper.find('[title="Resetar Zoom"]').trigger('click');
      expect(status()).toContain('100%');
    });

    it('pans a zoomed image by dragging and resets translation', async () => {
      const wrapper = mountViewer();
      await vi.waitFor(() => expect(wrapper.find('.image-node').exists()).toBe(true));

      await wrapper.find('[title="Aumentar Zoom"]').trigger('click');
      await wrapper.find('[title="Aumentar Zoom"]').trigger('click');

      const imageWrapper = wrapper.find('.image-wrapper');
      await imageWrapper.trigger('mousedown', { clientX: 10, clientY: 20 });
      await imageWrapper.trigger('mousemove', { clientX: 40, clientY: 60 });

      expect(wrapper.find('.image-node').attributes('style')).toContain(
        'translate(30px, 40px) scale(1.5)',
      );
      expect(wrapper.find('.image-node').classes()).toContain('dragging');

      await imageWrapper.trigger('mouseup');
      expect(wrapper.find('.image-node').classes()).not.toContain('dragging');

      await wrapper.find('[title="Resetar Zoom"]').trigger('click');
      expect(wrapper.find('.image-node').attributes('style')).toContain(
        'translate(0px, 0px) scale(1)',
      );
    });

    it('ignores dragging while the image is not zoomed', async () => {
      const wrapper = mountViewer();
      await vi.waitFor(() => expect(wrapper.find('.image-node').exists()).toBe(true));

      await wrapper.find('.image-wrapper').trigger('mousedown', { clientX: 10, clientY: 20 });
      await wrapper.find('.image-wrapper').trigger('mousemove', { clientX: 40, clientY: 60 });

      expect(wrapper.find('.image-node').attributes('style')).toContain(
        'translate(0px, 0px) scale(1)',
      );
    });
  });

  describe('sharing and downloads', () => {
    it('opens the share modal for an eligible local file', async () => {
      const wrapper = mountViewer();
      await vi.waitFor(() => expect(wrapper.find('.image-node').exists()).toBe(true));

      expect(wrapper.find('.share-btn').attributes('disabled')).toBeUndefined();
      await wrapper.find('.share-btn').trigger('click');
      expect(wrapper.find('.share-modal-stub').exists()).toBe(true);

      await wrapper.find('.share-modal-stub').trigger('click');
      expect(wrapper.find('.share-modal-stub').exists()).toBe(false);
    });

    it('enables sharing for Google Drive files and hides it for pubshare entries', async () => {
      const gdriveWrapper = mountViewer({ entry: { ...entry, storageProvider: 'google_drive' } });
      await vi.waitFor(() => expect(gdriveWrapper.find('.image-node').exists()).toBe(true));
      const shareBtn = gdriveWrapper.find('.share-btn');
      expect(shareBtn.attributes('disabled')).toBeUndefined();
      await shareBtn.trigger('click');
      expect(gdriveWrapper.find('.share-modal-stub').exists()).toBe(true);

      const pubshareWrapper = mountViewer({
        entry: { ...entry, pubsharePlaintext: true, pubshareUrl: '/pubshare' },
      });
      await vi.waitFor(() => expect(pubshareWrapper.find('.image-node').exists()).toBe(true));
      expect(pubshareWrapper.find('.share-btn').exists()).toBe(false);
    });

    it('emits downloads from the toolbar and from the no-preview card', async () => {
      const wrapper = mountViewer();
      await vi.waitFor(() => expect(wrapper.find('.image-node').exists()).toBe(true));
      await wrapper.find('[aria-label="Baixar"]').trigger('click');
      expect(wrapper.emitted('download')?.[0]).toEqual([entry]);

      const unsupported: DriveEntry = {
        id: 30,
        kind: 'file',
        encryptedName: 'enc',
        decryptedName: 'arquivo.bin',
        parentId: null,
        sizeBytes: 2048,
        mimeType: 'application/octet-stream',
      };
      const cardWrapper = mountViewer({ entry: unsupported });
      await nextTick();
      expect(cardWrapper.find('.no-preview-wrapper').text()).toContain(
        'Nenhuma visualização disponível',
      );
      expect(cardWrapper.find('.no-preview-wrapper').text()).toContain('2 KB');
      await cardWrapper.find('.download-btn').trigger('click');
      expect(cardWrapper.emitted('download')?.[0]).toEqual([unsupported]);
    });

    it('decrypts and previews text files cleanly while rejecting oversized files before download', async () => {
      const textContent = 'Linha 1\n<script>alert(1)</script>';
      const bytes = new TextEncoder().encode(textContent);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      decryptEntryMock.mockResolvedValueOnce({
        size: copy.byteLength,
        type: 'text/plain',
        arrayBuffer: async () => copy.buffer,
      } as unknown as Blob);

      const textEntry: DriveEntry = {
        id: 31,
        kind: 'file',
        encryptedName: 'enc-txt',
        decryptedName: 'nota.txt',
        parentId: null,
        sizeBytes: copy.byteLength,
        mimeType: 'text/plain',
      };
      const wrapper = mountViewer({ entry: textEntry });
      await vi.waitFor(
        () => expect(wrapper.find('.text-viewer-card .text-lines').exists()).toBe(true),
        { timeout: 5000 },
      );
      expect(wrapper.find('script').exists()).toBe(false);
      expect(wrapper.text()).toContain('<script>alert(1)</script>');

      decryptEntryMock.mockClear();
      const hugeText: DriveEntry = {
        ...textEntry,
        id: 32,
        sizeBytes: 6 * 1024 * 1024,
      };
      const hugeWrapper = mountViewer({ entry: hugeText });
      await vi.waitFor(() => expect(hugeWrapper.find('.document-error-text').exists()).toBe(true), {
        timeout: 5000,
      });
      expect(decryptEntryMock).not.toHaveBeenCalled();
      expect(hugeWrapper.get('.document-error-text').text()).toContain('limite');
    });

    it('lazy-loads PdfViewerPane for PDF entries and blocks oversized PDFs before download', async () => {
      const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
      const copy = new Uint8Array(pdfBytes.byteLength);
      copy.set(pdfBytes);
      decryptEntryMock.mockResolvedValueOnce({
        size: copy.byteLength,
        type: 'application/pdf',
        arrayBuffer: async () => copy.buffer,
      } as unknown as Blob);

      const pdfEntry: DriveEntry = {
        id: 33,
        kind: 'file',
        encryptedName: 'enc-pdf',
        decryptedName: 'documento.pdf',
        parentId: null,
        sizeBytes: copy.byteLength,
        mimeType: 'application/pdf',
      };
      const wrapper = mountViewer({ entry: pdfEntry });
      await vi.waitFor(() => expect(wrapper.find('.pdf-viewer-card').exists()).toBe(true), {
        timeout: 5000,
      });

      decryptEntryMock.mockClear();
      const hugePdf: DriveEntry = {
        ...pdfEntry,
        id: 34,
        sizeBytes: 51 * 1024 * 1024,
      };
      const hugeWrapper = mountViewer({ entry: hugePdf });
      await vi.waitFor(() => expect(hugeWrapper.find('.document-error-text').exists()).toBe(true), {
        timeout: 5000,
      });
      expect(decryptEntryMock).not.toHaveBeenCalled();
      expect(hugeWrapper.get('.document-error-text').text()).toContain('limite');
    });

    it('lazy-loads TableViewerPane for CSV entries and shows NoPreviewCard for ZIP entries without decrypting', async () => {
      const csvBytes = new TextEncoder().encode('nome,idade\nAna,30');
      const csvCopy = new Uint8Array(csvBytes.byteLength);
      csvCopy.set(csvBytes);
      decryptEntryMock.mockResolvedValueOnce({
        size: csvCopy.byteLength,
        type: 'text/csv',
        arrayBuffer: async () => csvCopy.buffer,
      } as unknown as Blob);

      const csvEntry: DriveEntry = {
        id: 35,
        kind: 'file',
        encryptedName: 'enc-csv',
        decryptedName: 'dados.csv',
        parentId: null,
        sizeBytes: csvCopy.byteLength,
        mimeType: 'text/csv',
      };
      const csvWrapper = mountViewer({ entry: csvEntry });
      await vi.waitFor(() => expect(csvWrapper.find('.table-viewer-card').exists()).toBe(true), {
        timeout: 5000,
      });
      expect(csvWrapper.text()).toContain('Ana');
      expect(decryptEntryMock).toHaveBeenCalledTimes(1);

      const zipEntry: DriveEntry = {
        id: 36,
        kind: 'file',
        encryptedName: 'enc-zip',
        decryptedName: 'pacote.zip',
        parentId: null,
        sizeBytes: 4 * 1024 * 1024 * 1024,
        mimeType: 'application/zip',
      };
      const zipWrapper = mountViewer({ entry: zipEntry });
      await vi.waitFor(() => expect(zipWrapper.find('.no-preview-wrapper').exists()).toBe(true), {
        timeout: 5000,
      });
      expect(zipWrapper.text()).toContain('Nenhuma visualização disponível');
      expect(decryptEntryMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('audio', () => {
    it('decrypts audio, shows the custom player and emits download/close', async () => {
      const wrapper = mountViewer({ entry: audioEntry });

      await vi.waitFor(() => expect(wrapper.find('audio').exists()).toBe(true), { timeout: 5000 });
      expect(wrapper.find('audio').attributes('src')).toBe('blob:image');
      expect(wrapper.find('audio').attributes('controls')).toBeUndefined();
      expect(wrapper.find('.audio-play-btn').exists()).toBe(true);
      expect(wrapper.find('.audio-seek-slider').exists()).toBe(true);
      expect(wrapper.find('.audio-volume-slider').exists()).toBe(true);
      expect(wrapper.find('.audio-speed-btn').text()).toBe('1x');
      expect(wrapper.find('.audio-loop-btn').exists()).toBe(true);

      await wrapper.find('[aria-label="Baixar"]').trigger('click');
      expect(wrapper.emitted('download')?.[0]).toEqual([audioEntry]);

      await wrapper.find('.audio-player-close').trigger('click');
      expect(wrapper.emitted('close')).toBeTruthy();
    });

    it('shows the loading status while audio is being decrypted', async () => {
      const pending = deferred<Blob>();
      decryptEntryMock.mockReturnValue(pending.promise);

      const wrapper = mountViewer({ entry: audioEntry });
      await vi.waitFor(() =>
        expect(wrapper.find('.audio-player-status').text()).toContain(
          'Carregando e descriptografando...',
        ),
      );
      expect(wrapper.find('.loading-overlay').exists()).toBe(false);

      pending.resolve(new Blob(['audio'], { type: 'audio/mpeg' }));
      await vi.waitFor(() => expect(wrapper.find('audio').exists()).toBe(true));
      expect(wrapper.find('audio').attributes('autoplay')).toBeUndefined();
    });

    it('shows an audio error and offers the file download', async () => {
      decryptEntryMock.mockRejectedValue(new Error('Falha ao descriptografar áudio'));

      const wrapper = mountViewer({ entry: audioEntry });

      await vi.waitFor(() =>
        expect(wrapper.find('.audio-player-error').text()).toContain(
          'Falha ao descriptografar áudio',
        ),
      );
      await wrapper.find('.audio-player-download').trigger('click');
      expect(wrapper.emitted('download')?.[0]).toEqual([audioEntry]);
    });

    it('uses the public plaintext URL directly for audio', async () => {
      const publicAudio: DriveEntry = {
        ...audioEntry,
        pubsharePlaintext: true,
        pubshareUrl: '/backend/pubshare/items/20/content',
      };
      const wrapper = mountViewer({ entry: publicAudio });

      await vi.waitFor(() => expect(wrapper.find('audio').exists()).toBe(true));
      expect(wrapper.find('audio').attributes('src')).toBe(publicAudio.pubshareUrl);
      expect(decryptEntryMock).not.toHaveBeenCalled();
    });
  });

  describe('video', () => {
    it('starts a custom stream after one thumbnail click and retries muted when sound is blocked', async () => {
      const play = vi.mocked(HTMLMediaElement.prototype.play);
      play.mockRejectedValueOnce(new DOMException('Autoplay blocked', 'NotAllowedError'));
      const attachVideoStream = vi.fn(
        (
          _video: HTMLVideoElement,
          _entry: DriveEntry,
          _onError: (error: Error) => void,
          _startPlayback: () => void,
        ) => ({ destroy: vi.fn() }),
      );
      const wrapper = mountViewer({
        entry: videoEntry,
        retryMutedOnPlaybackBlock: true,
        attachVideoStream,
      });

      await vi.waitFor(() => expect(wrapper.find('.play-overlay-btn').exists()).toBe(true));
      expect(attachVideoStream).not.toHaveBeenCalled();
      expect(wrapper.find('video').exists()).toBe(false);
      await wrapper.get('.play-overlay-btn').trigger('click');
      await vi.waitFor(() => expect(attachVideoStream).toHaveBeenCalledOnce());
      expect(play).not.toHaveBeenCalled();
      attachVideoStream.mock.calls[0]![3]();
      await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(2));
      expect(attachVideoStream).toHaveBeenCalledOnce();
      expect(wrapper.get('video').element.muted).toBe(true);
      expect(wrapper.find('.play-overlay-btn').exists()).toBe(false);
    });

    it('shows the thumbnail and play overlay, then starts the stream', async () => {
      const wrapper = mountViewer({
        entry: videoEntry,
        thumbnailUrl: 'data:image/jpeg;base64,thumb',
      });

      await vi.waitFor(() => expect(wrapper.find('.video-thumbnail').exists()).toBe(true));
      expect(wrapper.find('.video-thumbnail').attributes('src')).toBe(
        'data:image/jpeg;base64,thumb',
      );
      expect(wrapper.find('.play-overlay-btn').exists()).toBe(true);

      await wrapper.find('.play-overlay-btn').trigger('click');

      await vi.waitFor(() => expect(wrapper.find('.video-node').exists()).toBe(true));
      const stream = lastVideoStream();
      expect(stream.initializeStream).toHaveBeenCalledWith(
        wrapper.find('.video-node').element,
        videoEntry,
      );
      expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
      expect(wrapper.find('.video-loading-overlay').exists()).toBe(true);
    });

    it('plays a public plaintext video natively without the stream service', async () => {
      const publicVideo: DriveEntry = {
        ...videoEntry,
        pubsharePlaintext: true,
        pubshareUrl: '/backend/pubshare/items/10/content',
      };
      const wrapper = mountViewer({ entry: publicVideo });
      await vi.waitFor(() => expect(wrapper.find('.play-overlay-btn').exists()).toBe(true));

      await wrapper.find('.play-overlay-btn').trigger('click');

      await vi.waitFor(() => expect(wrapper.find('.video-node').exists()).toBe(true));
      expect(wrapper.find('.video-node').attributes('src')).toBe(publicVideo.pubshareUrl);
      expect(videoStreamState.instances).toHaveLength(0);
      expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    });

    it('shows a video stream error and retries from the overlay without closing', async () => {
      const wrapper = mountViewer({
        entry: videoEntry,
        thumbnailUrl: 'data:image/jpeg;base64,thumb',
      });
      await vi.waitFor(() => expect(wrapper.find('.play-overlay-btn').exists()).toBe(true));
      const stream = await vi.waitFor(() => {
        const current = lastVideoStream();
        expect(current).toBeDefined();
        return current;
      });
      stream.initializeStream.mockRejectedValueOnce(new Error('Falha no streaming'));

      await wrapper.find('.play-overlay-btn').trigger('click');

      await vi.waitFor(() =>
        expect(wrapper.find('.video-error-overlay').text()).toContain('Falha no streaming'),
      );
      await wrapper.find('.video-error-overlay .retry-btn').trigger('click');

      await vi.waitFor(() => expect(wrapper.find('.video-node').exists()).toBe(true));
      expect(stream.initializeStream).toHaveBeenCalledTimes(2);
      expect(wrapper.emitted('close')).toBeFalsy();
    });

    it('reacts to a stream error signal by returning to the thumbnail', async () => {
      const wrapper = mountViewer({
        entry: videoEntry,
        thumbnailUrl: 'data:image/jpeg;base64,thumb',
      });
      await vi.waitFor(() => expect(wrapper.find('.play-overlay-btn').exists()).toBe(true));
      await wrapper.find('.play-overlay-btn').trigger('click');
      await vi.waitFor(() => expect(wrapper.find('.video-node').exists()).toBe(true));
      const stream = lastVideoStream();

      stream.errorRef.value = 'Falha no processamento do vídeo.';
      await nextTick();

      expect(wrapper.find('.video-error-overlay').text()).toContain(
        'Falha no processamento do vídeo.',
      );
      expect(wrapper.find('.video-node').exists()).toBe(false);
      expect(wrapper.find('.video-thumbnail').exists()).toBe(true);
    });

    it('returns to the thumbnail with retry after a stream error following the first frame', async () => {
      const { wrapper } = await mountVideoReady();
      const stream = lastVideoStream();

      stream.errorRef.value = 'Falha depois do primeiro frame.';
      await nextTick();

      expect(wrapper.find('.video-error-overlay').text()).toContain(
        'Falha depois do primeiro frame.',
      );
      expect(wrapper.find('.video-node').exists()).toBe(false);
      expect(wrapper.find('.video-thumbnail').exists()).toBe(true);
      expect(wrapper.find('.video-error-overlay .retry-btn').exists()).toBe(true);
    });

    it('exposes playback controls once the first frame is ready', async () => {
      const { wrapper } = await mountVideoReady();

      const controls = wrapper.find('.minimal-controls-bar');
      expect(controls.exists()).toBe(true);
      expect(controls.classes()).toContain('visible');
      expect(wrapper.find('.total-time').text()).toBe('2:00');
      expect(wrapper.find('.current-time').text()).toBe('0:00');

      await wrapper.find('.video-node').trigger('play');
      expect(wrapper.find('.control-btn[title="Pausar (Espaço)"]').exists()).toBe(true);

      await wrapper.find('.video-node').trigger('pause');
      expect(wrapper.find('.control-btn[title="Reproduzir (Espaço)"]').exists()).toBe(true);
    });

    it('toggles play and pause through the control button and video click', async () => {
      const { wrapper, video } = await mountVideoReady();
      const playMock = vi.mocked(HTMLMediaElement.prototype.play);
      const baseline = playMock.mock.calls.length;

      Object.defineProperty(video, 'paused', { configurable: true, value: true });
      await wrapper.find('.control-btn[title="Reproduzir (Espaço)"]').trigger('click');
      expect(playMock).toHaveBeenCalledTimes(baseline + 1);

      Object.defineProperty(video, 'paused', { configurable: true, value: false });
      await wrapper.find('.control-btn[title="Reproduzir (Espaço)"]').trigger('click');
      expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();

      Object.defineProperty(video, 'paused', { configurable: true, value: true });
      await wrapper.find('.video-node').trigger('click');
      expect(playMock).toHaveBeenCalledTimes(baseline + 2);
    });

    it('rewinds a finished video for the play button and the Space shortcut', async () => {
      const { wrapper, video } = await mountVideoReady({}, { attachTo: document.body });
      const playMock = vi.mocked(HTMLMediaElement.prototype.play);
      const baseline = playMock.mock.calls.length;
      Object.defineProperty(video, 'paused', { configurable: true, value: true });

      video.currentTime = video.duration;
      await wrapper.get('.video-node').trigger('ended');
      await wrapper.get('.control-btn[title="Reproduzir (Espaço)"]').trigger('click');
      expect(video.currentTime).toBe(0);

      video.currentTime = video.duration;
      await wrapper.get('.progress-slider').trigger('keydown', { key: ' ' });
      expect(video.currentTime).toBe(0);
      expect(playMock).toHaveBeenCalledTimes(baseline + 2);
    });

    it('seeks, tracks buffering and displays the time', async () => {
      const { wrapper, video } = await mountVideoReady();

      const slider = wrapper.find<HTMLInputElement>('.progress-slider');
      expect(slider.attributes('max')).toBe('120');
      await slider.setValue('42');
      expect(video.currentTime).toBe(42);
      expect(wrapper.find('.progress-bar-fill').attributes('style')).toContain('35%');

      video.currentTime = 10;
      await wrapper.find('.video-node').trigger('timeupdate');
      expect(wrapper.find('.current-time').text()).toBe('0:10');

      await wrapper.find('.video-node').trigger('progress');
      expect(wrapper.find('.buffer-bar').attributes('style')).toContain('25%');
    });

    it('changes volume, mutes and selects a playback speed', async () => {
      const { wrapper, video } = await mountVideoReady();

      const volumeSlider = wrapper.find<HTMLInputElement>('.volume-slider');
      await volumeSlider.setValue('0.3');
      expect(video.volume).toBeCloseTo(0.3);
      expect(video.muted).toBe(false);
      expect(wrapper.find('.control-btn[title="Mutar (M)"]').text()).toContain('volume_down');

      await wrapper.find('.control-btn[title="Mutar (M)"]').trigger('click');
      expect(video.muted).toBe(true);
      expect(wrapper.find('.control-btn[title="Ativar Som (M)"]').text()).toContain('volume_off');

      await wrapper.find('.control-btn[title="Ativar Som (M)"]').trigger('click');
      expect(video.muted).toBe(false);

      await wrapper.find('.control-btn[title="Configurações / Velocidade"]').trigger('click');
      const options = wrapper.findAll('.speed-option');
      expect(options).toHaveLength(6);
      expect(options[2]!.text()).toBe('Normal');
      await options[4]!.trigger('click');
      expect(video.playbackRate).toBe(1.5);
      expect(wrapper.find('.speed-dropdown').exists()).toBe(false);
    });

    it('controls fullscreen and picture-in-picture when the APIs exist', async () => {
      const { wrapper } = await mountVideoReady();
      const root = wrapper.find('.player-backdrop').element as HTMLElement;
      const requestFullscreen = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(root, 'requestFullscreen', {
        value: requestFullscreen,
        configurable: true,
      });
      Object.defineProperty(document, 'fullscreenElement', {
        value: null,
        configurable: true,
      });
      const exitFullscreen = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(document, 'exitFullscreen', {
        value: exitFullscreen,
        configurable: true,
      });

      await wrapper.find('.control-btn[title="Tela Cheia (F)"]').trigger('click');
      expect(requestFullscreen).toHaveBeenCalled();

      Object.defineProperty(document, 'fullscreenElement', {
        value: root,
        configurable: true,
      });
      document.dispatchEvent(new Event('fullscreenchange'));
      await nextTick();
      expect(wrapper.find('.player-backdrop').classes()).toContain('is-fullscreen');

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
      expect(exitFullscreen).toHaveBeenCalledOnce();
      Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
      document.dispatchEvent(new Event('fullscreenchange'));
      await nextTick();
      expect(wrapper.find('.player-backdrop').classes()).not.toContain('is-fullscreen');
      expect(wrapper.get('.progress-slider').attributes('aria-label')).toBe('Posição do vídeo');
      expect(wrapper.get('.volume-slider').attributes('aria-label')).toBe('Volume');

      Object.defineProperty(document, 'pictureInPictureEnabled', {
        value: true,
        configurable: true,
      });
      Object.defineProperty(document, 'pictureInPictureElement', {
        value: null,
        configurable: true,
      });
      const requestPictureInPicture = vi.fn().mockResolvedValue({});
      Object.defineProperty(wrapper.find('.video-node').element, 'requestPictureInPicture', {
        value: requestPictureInPicture,
        configurable: true,
      });

      await wrapper.find('.control-btn[title="Picture-in-Picture"]').trigger('click');
      expect(requestPictureInPicture).toHaveBeenCalled();
    });

    it('handles keyboard shortcuts for seeking, volume, mute, play and fullscreen', async () => {
      const { wrapper, video } = await mountVideoReady();
      video.currentTime = 10;

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      expect(video.currentTime).toBe(15);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
      expect(video.currentTime).toBe(10);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'l' }));
      expect(video.currentTime).toBe(15);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
      expect(video.currentTime).toBe(10);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
      expect(video.volume).toBeCloseTo(0.9);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
      expect(video.volume).toBeCloseTo(1);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'm' }));
      expect(video.muted).toBe(true);

      Object.defineProperty(video, 'paused', { configurable: true, value: true });
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k' }));
      expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();

      const root = wrapper.find('.player-backdrop').element as HTMLElement;
      const requestFullscreen = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(root, 'requestFullscreen', {
        value: requestFullscreen,
        configurable: true,
      });
      Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f' }));
      expect(requestFullscreen).toHaveBeenCalled();

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await nextTick();
      expect(wrapper.find('.video-node').exists()).toBe(false);
      expect(wrapper.emitted('close')).toBeFalsy();
    });

    it('ignores navigation keys while the share modal is open', async () => {
      const { wrapper } = await mountVideoReady();
      await wrapper.find('.share-btn').trigger('click');

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));

      expect(wrapper.find('.video-node').exists()).toBe(true);
      expect(wrapper.emitted('change')).toBeFalsy();
    });

    it('exits the video with the X button and only then closes the viewer', async () => {
      const { wrapper } = await mountVideoReady();

      await wrapper.find('.player-backdrop').trigger('click');
      expect(wrapper.emitted('close')).toBeFalsy();

      await wrapper.find('[aria-label="Fechar player"]').trigger('click');
      expect(wrapper.emitted('close')).toBeFalsy();
      expect(wrapper.find('.video-node').exists()).toBe(false);
      expect(lastVideoStream().destroyStream).toHaveBeenCalled();
      expect(wrapper.find('.video-thumbnail').exists()).toBe(true);

      await wrapper.find('[aria-label="Fechar player"]').trigger('click');
      expect(wrapper.emitted('close')).toBeTruthy();
    });

    it('closes on an outside thumbnail click and plays on an inside click', async () => {
      const wrapper = mountViewer({
        entry: videoEntry,
        thumbnailUrl: 'data:image/jpeg;base64,thumb',
      });
      await vi.waitFor(() => expect(wrapper.find('.video-thumbnail').exists()).toBe(true));
      const thumbnail = wrapper.find('.video-thumbnail').element as HTMLImageElement;
      Object.defineProperty(thumbnail, 'naturalWidth', { value: 100, configurable: true });
      Object.defineProperty(thumbnail, 'naturalHeight', { value: 100, configurable: true });
      Object.defineProperty(thumbnail, 'clientWidth', { value: 200, configurable: true });
      Object.defineProperty(thumbnail, 'clientHeight', { value: 100, configurable: true });
      thumbnail.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 200, height: 100 }) as DOMRect;

      await wrapper.find('.video-thumbnail').trigger('click', { clientX: 2, clientY: 50 });
      expect(wrapper.emitted('close')).toBeTruthy();

      await wrapper.find('.video-thumbnail').trigger('click', { clientX: 100, clientY: 50 });
      await vi.waitFor(() => expect(wrapper.find('.video-node').exists()).toBe(true));
    });

    it('starts a video when there is no thumbnail', async () => {
      const wrapper = mountViewer({ entry: videoEntry });
      await vi.waitFor(() => expect(wrapper.find('.no-thumbnail').exists()).toBe(true));

      await wrapper.find('.no-thumbnail').trigger('click');

      await vi.waitFor(() => expect(wrapper.find('.video-node').exists()).toBe(true));
      expect(lastVideoStream().initializeStream).toHaveBeenCalled();
    });

    it('destroys the stream and releases URLs when unmounted', async () => {
      const { wrapper } = await mountVideoReady();
      wrapper.unmount();
      expect(lastVideoStream().destroyStream).toHaveBeenCalled();
    });

    it('disables playlist navigation arrows while a video is playing and stops video on popstate', async () => {
      const prevEntry = { ...entry, id: 1, decryptedName: 'prev.png' };
      const nextEntry = { ...entry, id: 3, decryptedName: 'next.png' };
      const wrapper = mountViewer({
        entry: videoEntry,
        playlist: [prevEntry, videoEntry, nextEntry],
      });
      await vi.waitFor(() => expect(wrapper.find('.play-overlay-btn').exists()).toBe(true));

      const navButtonsBefore = wrapper.findAll('.nav-controls button');
      expect(navButtonsBefore[0]!.attributes('disabled')).toBeUndefined();
      expect(navButtonsBefore[1]!.attributes('disabled')).toBeUndefined();

      await wrapper.find('.play-overlay-btn').trigger('click');
      await vi.waitFor(() => expect(wrapper.find('.video-node').exists()).toBe(true));

      const navButtonsDuring = wrapper.findAll('.nav-controls button');
      expect(navButtonsDuring[0]!.attributes('disabled')).toBeDefined();
      expect(navButtonsDuring[1]!.attributes('disabled')).toBeDefined();

      // Mobile/browser back (popstate) exits video back to thumbnail instead of closing viewer
      window.dispatchEvent(new PopStateEvent('popstate'));
      await vi.waitFor(() => expect(wrapper.find('.video-node').exists()).toBe(false));
      expect(wrapper.emitted('close')).toBeFalsy();
    });

    it('supports horizontal touch swipe to change images and two-finger pinch to zoom', async () => {
      const firstImg = { ...entry, id: 101, decryptedName: 'first.png' };
      const secondImg = { ...entry, id: 102, decryptedName: 'second.png' };
      const wrapper = mountViewer({
        entry: firstImg,
        playlist: [firstImg, secondImg],
      });
      await vi.waitFor(() => expect(wrapper.find('.image-node').exists()).toBe(true));
      const imageWrapper = wrapper.find('.image-wrapper');

      // Horizontal swipe left -> next image
      await imageWrapper.trigger('touchstart', {
        touches: [{ clientX: 250, clientY: 200 }],
      });
      await imageWrapper.trigger('touchmove', {
        touches: [{ clientX: 120, clientY: 205 }],
      });
      await imageWrapper.trigger('touchend', {
        touches: [],
      });
      expect(wrapper.emitted('change')?.[0]).toEqual([secondImg]);

      // Two-finger pinch out -> zoom increases
      await imageWrapper.trigger('touchstart', {
        touches: [
          { clientX: 100, clientY: 200 },
          { clientX: 200, clientY: 200 },
        ],
      });
      await imageWrapper.trigger('touchmove', {
        touches: [
          { clientX: 50, clientY: 200 },
          { clientX: 250, clientY: 200 },
        ],
      });
      await imageWrapper.trigger('touchend', {
        touches: [],
      });
      expect(wrapper.find('.image-node').attributes('style')).toContain('scale(2)');
    });

    it('supports horizontal touch swipe on a video thumbnail without starting video playback and prefetches 5 neighbors on each side', async () => {
      const leftNeighbors = [1, 2, 3, 4, 5].map((n) => ({
        ...entry,
        id: 200 - n,
        decryptedName: `prev-${n}.png`,
        sizeBytes: 0,
      }));
      const rightNeighbors = [1, 2, 3, 4, 5].map((n) => ({
        ...entry,
        id: 200 + n,
        decryptedName: `next-${n}.png`,
        sizeBytes: 0,
      }));
      const prevImg = leftNeighbors[0]!;
      const nextImg = rightNeighbors[0]!;
      const wrapper = mountViewer({
        entry: videoEntry,
        playlist: [...[...leftNeighbors].reverse(), videoEntry, ...rightNeighbors],
        thumbnailUrl: 'data:image/jpeg;base64,thumb',
      });
      await vi.waitFor(() => expect(wrapper.find('.video-thumbnail').exists()).toBe(true));

      // All 5 neighbors on each side (distance <= 5) are mandatorily downloaded & decrypted
      await vi.waitFor(() => {
        const decryptedIds = decryptEntryMock.mock.calls.map(([item]) => item.id);
        for (const item of [...leftNeighbors, ...rightNeighbors]) {
          expect(decryptedIds).toContain(item.id);
        }
        expect(decryptedIds).toContain(prevImg.id);
        expect(decryptedIds).toContain(nextImg.id);
      });

      const imageWrapper = wrapper.find('.image-wrapper');
      await imageWrapper.trigger('touchstart', {
        touches: [{ clientX: 260, clientY: 200 }],
      });
      await imageWrapper.trigger('touchmove', {
        touches: [{ clientX: 110, clientY: 204 }],
      });
      expect(wrapper.find('.carousel-neighbor-slide.next').exists()).toBe(true);
      await imageWrapper.trigger('touchend', {
        touches: [],
      });

      expect(wrapper.emitted('change')?.[0]).toEqual([nextImg]);
      expect(wrapper.find('.video-node').exists()).toBe(false);

      await wrapper.setProps({ entry: nextImg });
      await vi.waitFor(() => expect(wrapper.find('.image-node').exists()).toBe(true));
      expect(wrapper.find('.carousel-outgoing-slide.slide-out-to-left').exists()).toBe(true);
      expect(wrapper.find('.image-node').classes()).toContain('slide-enter-from-right');
    });

    it('enforces the 48 MiB prefetch memory budget across 5-per-side neighbors and evicts distant large images when navigating', async () => {
      const mib = 1024 * 1024;
      const largePlaylist: DriveEntry[] = Array.from({ length: 11 }, (_, idx) => ({
        ...entry,
        id: 500 + idx,
        decryptedName: `large-${idx}.png`,
        sizeBytes: 20 * mib,
      }));
      const center = largePlaylist[5]!; // id 505
      const wrapper = mountViewer({
        entry: center,
        playlist: largePlaylist,
      });

      await vi.waitFor(() => expect(wrapper.find('.image-node').exists()).toBe(true));
      await wrapper.find('img.image-node').trigger('load');
      // With 20 MiB per image and a 48 MiB speculative budget, only the 2 immediate neighbors
      // (506 and 504: 20 + 20 = 40 MiB <= 48 MiB) fit in the prefetch budget alongside center (505).
      await vi.waitFor(() => {
        const decryptedIds = decryptEntryMock.mock.calls.map(([item]) => item.id);
        expect(decryptedIds).toContain(505);
        expect(decryptedIds).toContain(506);
        expect(decryptedIds).toContain(504);
      });
      const initialDecryptedIds = new Set(decryptEntryMock.mock.calls.map(([item]) => item.id));
      expect(initialDecryptedIds.size).toBe(3);

      // Navigating forward to 506 evicts distant 504 (distance 2, pushing total over 48 MiB)
      // and prefetches the new neighbor 507 within the freed budget.
      await flushPromises();
      await wrapper.setProps({ entry: largePlaylist[6]! });
      await vi.waitFor(() => {
        const decryptedIds = decryptEntryMock.mock.calls.map(([item]) => item.id);
        expect(decryptedIds).toContain(507);
      });
      expect(URL.revokeObjectURL).toHaveBeenCalled();

      // Also verify that small compressed files (e.g. 10 KB each) that decode into large
      // 1920x1080 RGBA ImageBitmaps (~7.91 MiB each) have their decoded bitmap memory
      // counted against the 48 MiB budget and close distant bitmaps beyond the budget.
      const closedBitmaps: Array<{ close: ReturnType<typeof vi.fn> }> = [];
      (globalThis.createImageBitmap as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        const bmp = { width: 1920, height: 1080, close: vi.fn() };
        closedBitmaps.push(bmp);
        return bmp;
      });
      const smallFilesPlaylist: DriveEntry[] = Array.from({ length: 11 }, (_, idx) => ({
        ...entry,
        id: 700 + idx,
        decryptedName: `small-${idx}.jpg`,
        sizeBytes: 10 * 1024, // 10 KB compressed, 7.91 MiB decoded RGBA bitmap
      }));
      const bitmapWrapper = mountViewer({
        entry: smallFilesPlaylist[5]!,
        playlist: smallFilesPlaylist,
      });
      await vi.waitFor(() => expect(bitmapWrapper.find('canvas.image-node').exists()).toBe(true));
      // 10 neighbors * 7.91 MiB = 79.1 MiB > 48 MiB budget -> at least 4 distant neighbor bitmaps must be closed
      await vi.waitFor(() => {
        const closedCount = closedBitmaps.filter((b) => b.close.mock.calls.length > 0).length;
        expect(closedCount).toBeGreaterThanOrEqual(4);
      });
    });

    it('plays public plaintext videos (.mkv) natively first and only transcodes via Range requests if native playback errors', async () => {
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(new Uint8Array(4 * 1024 * 1024), { status: 206 }))
        .mockResolvedValueOnce(new Response(new Uint8Array(1024 * 1024), { status: 206 }));
      transcodeToProxyMock.mockResolvedValueOnce(
        new File([new Uint8Array([4, 5])], 'filme_proxy.mp4', { type: 'video/mp4' }),
      );
      const wrapper = mountViewer({
        entry: {
          id: 50,
          kind: 'file',
          encryptedName: 'filme.mkv',
          decryptedName: 'filme.mkv',
          parentId: null,
          sizeBytes: 5 * 1024 * 1024,
          mimeType: 'video/x-matroska',
          pubsharePlaintext: true,
          pubshareUrl: '/backend/pubshare/items/50/content',
        },
        thumbnailUrl: 'data:image/jpeg;base64,thumb',
      });

      await vi.waitFor(() => expect(wrapper.find('.play-overlay-btn').exists()).toBe(true));
      await wrapper.find('.play-overlay-btn').trigger('click');

      await vi.waitFor(() => expect(wrapper.find('.video-node').exists()).toBe(true));
      expect(wrapper.find('.video-node').attributes('src')).toBe(
        '/backend/pubshare/items/50/content',
      );
      expect(fetchMock).not.toHaveBeenCalled();
      expect(transcodeToProxyMock).not.toHaveBeenCalled();

      // If the browser fails to play the native .mkv, onVideoError falls back to Range download + transcode
      await wrapper.find('.video-node').trigger('error');
      await vi.waitFor(() => expect(transcodeToProxyMock).toHaveBeenCalledTimes(1));
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        '/backend/pubshare/items/50/content',
        expect.objectContaining({
          headers: { Range: 'bytes=0-4194303' },
          redirect: 'error',
        }),
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        '/backend/pubshare/items/50/content',
        expect.objectContaining({
          headers: { Range: 'bytes=4194304-5242879' },
          redirect: 'error',
        }),
      );
      await vi.waitFor(() =>
        expect(wrapper.find('.video-node').attributes('src')).toMatch(/^blob:/),
      );
      expect(videoStreamState.instances).toHaveLength(0);
    });

    it('tries the downloaded MP4 natively before transcoding and reuses its bytes on a decode error', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(new Uint8Array(videoEntry.sizeBytes), { status: 200 }),
      );
      transcodeToProxyMock.mockResolvedValueOnce(
        new File([new Uint8Array([9, 8])], 'clipe_proxy.mp4', { type: 'video/mp4' }),
      );
      const wrapper = mountViewer({
        entry: {
          ...videoEntry,
          decryptedName: 'clipe.mp4',
          pubsharePlaintext: true,
          pubshareUrl: '/backend/pubshare/items/11/content',
        },
        thumbnailUrl: 'data:image/jpeg;base64,thumb',
      });

      await vi.waitFor(() => expect(wrapper.find('.play-overlay-btn').exists()).toBe(true));
      await wrapper.find('.play-overlay-btn').trigger('click');
      await vi.waitFor(() => expect(wrapper.find('.video-node').exists()).toBe(true));

      await wrapper.find('.video-node').trigger('error');
      await vi.waitFor(() =>
        expect(wrapper.find('.video-node').attributes('src')).toMatch(/^blob:/),
      );
      expect(transcodeToProxyMock).not.toHaveBeenCalled();

      await wrapper.find('.video-node').trigger('error');
      await vi.waitFor(() => expect(transcodeToProxyMock).toHaveBeenCalledTimes(1));
      expect(fetch).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(wrapper.find('.video-node').exists()).toBe(true));

      await wrapper.find('.video-node').trigger('error');
      await vi.waitFor(() => expect(wrapper.find('.video-error-overlay').exists()).toBe(true));
      expect(wrapper.find('.video-error-overlay').text()).toContain(
        'Não foi possível reproduzir este vídeo no navegador.',
      );
      expect(wrapper.find('.video-node').exists()).toBe(false);
    });

    it('offers the original download without fetching an oversized public preview on native failure', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch');
      const wrapper = mountViewer({
        entry: {
          ...videoEntry,
          sizeBytes: 65 * 1024 * 1024,
          pubsharePlaintext: true,
          pubshareUrl: '/backend/pubshare/items/11/content',
        },
      });
      await wrapper.find('.play-overlay-btn').trigger('click');
      await vi.waitFor(() => expect(wrapper.find('.video-node').exists()).toBe(true));
      await wrapper.find('.video-node').trigger('error');
      await vi.waitFor(() =>
        expect(wrapper.find('.video-error-overlay').text()).toContain('Baixe o arquivo'),
      );
      expect(fetchMock).not.toHaveBeenCalled();
      expect(transcodeToProxyMock).not.toHaveBeenCalled();
    });

    it('shows an error when the native audio element fails to decode', async () => {
      const wrapper = mountViewer({ entry: audioEntry });

      await vi.waitFor(() => expect(wrapper.find('audio').exists()).toBe(true));
      await wrapper.find('audio').trigger('error');
      await nextTick();

      expect(wrapper.find('.audio-player-error').text()).toContain(
        'Não foi possível reproduzir este áudio no navegador.',
      );
      expect(wrapper.find('.audio-player-download').exists()).toBe(true);
    });

    it('adapts chrome, size badge, escape/backdrop behavior, download state and error banner in sharedMode', async () => {
      const decryptBlob = vi.fn(
        async () => new Blob([new Uint8Array([1, 2])], { type: 'image/png' }),
      );
      const wrapper = mountViewer({
        entry: { ...entry, shareUuid: 'share-abc', sizeBytes: 2048 },
        sharedMode: true,
        downloading: true,
        downloadProgress: 64,
        externalError: 'Limite de downloads atingido.',
        decryptBlob,
      });

      await vi.waitFor(() => expect(decryptBlob).toHaveBeenCalledTimes(1));
      expect(wrapper.get('h1.file-title').attributes('title')).toBeTruthy();
      expect(wrapper.find('.share-btn').exists()).toBe(false);
      expect(wrapper.find('.shared-size-badge').text()).toBe('2 KB');
      expect(wrapper.find('.default-close-btn').exists()).toBe(false);
      expect(wrapper.find('.progress-btn').attributes('disabled')).toBeDefined();
      expect(wrapper.find('.progress-btn .download-spinner').exists()).toBe(true);
      expect(wrapper.find('.progress-btn').text()).not.toContain('progress_activity');
      expect(wrapper.find('.progress-btn').text()).toContain('64%');
      expect(wrapper.find('.shared-external-error').text()).toContain(
        'Limite de downloads atingido.',
      );

      await wrapper.find('.player-backdrop').trigger('click');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await nextTick();
      expect(wrapper.emitted('close')).toBeFalsy();
    });
  });
});
