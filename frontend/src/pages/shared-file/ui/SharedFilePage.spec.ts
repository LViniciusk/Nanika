import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import SharedFilePage from './SharedFilePage.vue';
import { IncompleteKasumiHeaderError } from '@/shared/crypto/kasumi-metadata';
import { appConfig } from '@/shared/config/app-config';

vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '/assets/pdf.worker.mjs' }));

const mocks = vi.hoisted(() => ({
  decryptFile: vi.fn(),
  decryptName: vi.fn(),
  extractKasumiMetadata: vi.fn(),
  fdkBytesFromShareFragment: vi.fn(),
  transcodeToProxy: vi.fn(),
  initializeStream: vi.fn(),
  destroyStream: vi.fn(),
  streamErrorRef: null as { value: string | null } | null,
}));

vi.mock('@/shared/crypto/kasumi-crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/crypto/kasumi-crypto')>();
  return {
    ...actual,
    decryptFile: mocks.decryptFile,
    decryptName: mocks.decryptName,
  };
});

vi.mock('@/shared/crypto/kasumi-metadata', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/crypto/kasumi-metadata')>()),
  extractKasumiMetadata: mocks.extractKasumiMetadata,
}));

vi.mock('@/entities/drive-entry/lib/share', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/entities/drive-entry/lib/share')>()),
  fdkBytesFromShareFragment: mocks.fdkBytesFromShareFragment,
}));

vi.mock('@/entities/drive-entry/lib/video-transcoder', () => ({
  videoTranscoder: { transcodeToProxy: mocks.transcodeToProxy },
}));

vi.mock('@/entities/drive-entry/lib/video-stream', () => ({
  VideoStreamService: class {
    initializeStream = mocks.initializeStream;
    destroyStream = mocks.destroyStream;
    error = () => mocks.streamErrorRef?.value ?? null;
  },
}));

interface Meta {
  encrypted_name: string;
  size_bytes: number;
  storage_provider: string;
  expires_at?: string | null;
  downloads_remaining?: number | null;
}

function metadata(overrides: Partial<Meta> = {}): Meta {
  return {
    encrypted_name: 'encrypted-name',
    size_bytes: 2048,
    storage_provider: 'local',
    ...overrides,
  };
}

function response(
  status: number,
  body: unknown = {},
  options: { jsonThrows?: boolean; blob?: Blob } = {},
): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (options.jsonThrows) throw new Error('not json');
      return body;
    },
    blob: async () => options.blob ?? new Blob(['encrypted']),
  } as unknown as Response;
}

describe('SharedFilePage.vue', () => {
  const initialDeploymentMode = appConfig.deploymentMode;
  const fetchMock = vi.fn();
  const mountedWrappers: VueWrapper[] = [];
  let router: ReturnType<typeof createRouter>;

  beforeEach(() => {
    appConfig.deploymentMode = 'public';
    sessionStorage.clear();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('MediaSource', undefined);
    mocks.decryptFile.mockReset().mockResolvedValue(new Blob(['plain']));
    mocks.decryptName.mockReset().mockResolvedValue('foto.png');
    mocks.extractKasumiMetadata.mockReset().mockResolvedValue({
      metadata: null,
      dataOffset: 32,
      expectedSize: 1024,
    });
    mocks.fdkBytesFromShareFragment
      .mockReset()
      .mockImplementation(() => new Uint8Array(32).fill(1));
    mocks.transcodeToProxy.mockReset();
    mocks.initializeStream.mockReset().mockResolvedValue(undefined);
    mocks.destroyStream.mockReset();
    mocks.streamErrorRef = ref<string | null>(null);
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:shared-preview'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    vi.spyOn(HTMLElement.prototype, 'click').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    window.history.replaceState(null, '', '/share/share-1#fragment');

    router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/share/:id', component: SharedFilePage }],
    });
  });

  afterEach(() => {
    appConfig.deploymentMode = initialDeploymentMode;
    while (mountedWrappers.length > 0) {
      mountedWrappers.pop()?.unmount();
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function mountPage(id = 'share-1', hash = '#fragment', flush = true) {
    window.history.replaceState(null, '', `/share/${id}${hash}`);
    await router.push(`/share/${id}`);
    await router.isReady();
    const wrapper = mount(SharedFilePage, { global: { plugins: [router] } });
    mountedWrappers.push(wrapper);
    if (flush) {
      await flushPromises();
      await vi.dynamicImportSettled();
    }
    return wrapper;
  }

  function toolbarDownloadButton(wrapper: VueWrapper<any>) {
    return wrapper.find('.toolbar-left .progress-btn');
  }

  it('reads the fragment, strips it from the URL, persists it in sessionStorage, and loads metadata', async () => {
    let resolveFetch: (value: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
    );

    const wrapper = await mountPage('share-1', '#my-fragment', false);

    expect(mocks.fdkBytesFromShareFragment).toHaveBeenCalledWith('my-fragment');
    expect(window.location.hash).toBe('');
    const stored = JSON.parse(sessionStorage.getItem('nanika.share.fdk.share-1') ?? '{}');
    expect(stored.fragment).toBe('my-fragment');
    expect(wrapper.find('.shared-card').exists()).toBe(false);
    expect(wrapper.get('[aria-busy=true]').text()).toBe('Carregando arquivo compartilhado…');
    expect(fetchMock).toHaveBeenCalledWith(
      '/backend/share/share-1',
      expect.objectContaining({
        headers: {},
        credentials: 'omit',
        redirect: 'error',
      }),
    );

    resolveFetch(response(200, metadata()));
    await flushPromises();
    await vi.dynamicImportSettled();

    expect(wrapper.find('[aria-busy=true]').exists()).toBe(false);
  });

  it('restores the FDK from sessionStorage on reload when URL hash is empty', async () => {
    sessionStorage.setItem(
      'nanika.share.fdk.share-reload',
      JSON.stringify({ fragment: 'stored-fragment', savedAt: Date.now() }),
    );
    fetchMock
      .mockResolvedValueOnce(response(200, metadata()))
      .mockResolvedValueOnce(response(200, {}, { blob: new Blob(['cipher']) }));

    const wrapper = await mountPage('share-reload', '');

    expect(mocks.fdkBytesFromShareFragment).toHaveBeenCalledWith('stored-fragment');
    expect(wrapper.find('.player-header-bar .file-title').text()).toBe('foto.png');
    expect(wrapper.find('.shared-size-badge').text()).toBe('2 KB');
  });

  it('shows a security error when the link fragment is missing or invalid', async () => {
    mocks.fdkBytesFromShareFragment.mockImplementationOnce(() => {
      throw new Error('Chave do link ausente ou inválida.');
    });

    const wrapper = await mountPage('share-1', '');

    expect(wrapper.text()).toContain('Erro de Segurança');
    expect(wrapper.text()).toContain('Chave do link ausente ou inválida.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses a generic security message for non-error fragment failures', async () => {
    mocks.fdkBytesFromShareFragment.mockImplementationOnce(() => {
      throw 'bad';
    });

    const wrapper = await mountPage();

    expect(wrapper.text()).toContain('Chave do link ausente.');
  });

  it('shows the metadata error, then retries successfully into the MediaViewer player', async () => {
    fetchMock
      .mockResolvedValueOnce(response(500, { error: 'Servidor falhou' }))
      .mockResolvedValueOnce(response(200, metadata()))
      .mockResolvedValueOnce(response(200, {}, { blob: new Blob(['cipher']) }));

    const wrapper = await mountPage();

    expect(wrapper.text()).toContain('Falha ao Carregar');
    expect(wrapper.text()).toContain('Servidor falhou');

    await wrapper.find('button').trigger('click');
    await flushPromises();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(wrapper.find('.player-header-bar .file-title').text()).toBe('foto.png');
    expect(wrapper.find('.shared-size-badge').text()).toBe('2 KB');
  });

  it('warms up the password form without sending credentials or requesting file data', async () => {
    fetchMock.mockResolvedValueOnce(response(401, { code: 'SHARE_PASSWORD_REQUIRED' }));
    const wrapper = await mountPage();
    await wrapper.get('input[type="password"]').setValue('example');
    await vi.dynamicImportSettled();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(mocks.decryptName).not.toHaveBeenCalled();
    expect(wrapper.find('.player-header-bar').exists()).toBe(false);
  });

  it('keeps a new link usable if the old decrypt rejects after navigation', async () => {
    let fail!: (error: Error) => void;
    mocks.decryptName.mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
    fetchMock
      .mockResolvedValueOnce(response(200, metadata()))
      .mockResolvedValueOnce(response(401, { code: 'SHARE_PASSWORD_REQUIRED' }));
    const wrapper = await mountPage('first');
    expect(mocks.decryptName).toHaveBeenCalledOnce();
    await router.push('/share/second');
    await flushPromises();
    fail(new Error('late'));
    await flushPromises();
    expect(wrapper.find('input[type="password"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('Erro de Segurança');
  });

  it('falls back to the HTTP status when the error body is not JSON', async () => {
    fetchMock.mockResolvedValueOnce(response(502, {}, { jsonThrows: true }));

    const wrapper = await mountPage();

    expect(wrapper.text()).toContain('HTTP 502');
  });

  it('asks for a password on 401 and retries with the password header', async () => {
    fetchMock
      .mockResolvedValueOnce(
        response(401, { error: 'Senha necessária', code: 'SHARE_PASSWORD_INVALID' }),
      )
      .mockResolvedValueOnce(response(200, metadata()))
      .mockResolvedValueOnce(response(200, {}, { blob: new Blob(['cipher']) }));

    const wrapper = await mountPage();

    expect(wrapper.text()).toContain('Link protegido');
    expect(wrapper.text()).toContain('Senha incorreta.');
    const submit = wrapper.find('form button');
    expect(submit.attributes('disabled')).toBeDefined();

    await wrapper.find('form').trigger('submit');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await wrapper.find('input[aria-label="Senha do link"]').setValue('segredo');
    expect(submit.attributes('disabled')).toBeUndefined();
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/backend/share/share-1',
      expect.objectContaining({
        headers: { 'X-Share-Password-UTF8': 'c2VncmVkbw' },
        credentials: 'omit',
        redirect: 'error',
      }),
    );
    expect(wrapper.find('.player-header-bar .file-title').text()).toBe('foto.png');
    expect(wrapper.find('form').exists()).toBe(false);
  });

  it('does not show the invalid-password message for other 401 codes', async () => {
    fetchMock.mockResolvedValueOnce(response(401, { error: 'Senha necessária', code: 'OTHER' }));

    const wrapper = await mountPage();

    expect(wrapper.text()).toContain('Link protegido');
    expect(wrapper.text()).not.toContain('Senha incorreta.');
  });

  it('automatically previews images in the viewer without consuming download quota and reuses cached blob on download', async () => {
    fetchMock
      .mockResolvedValueOnce(response(200, metadata()))
      .mockResolvedValueOnce(response(200, {}, { blob: new Blob(['cipher']) }))
      .mockResolvedValueOnce(response(200, { counted: true }));

    const wrapper = await mountPage();

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/backend/share/share-1/download',
      expect.objectContaining({
        headers: {},
        credentials: 'omit',
        redirect: 'error',
      }),
    );
    expect(mocks.decryptFile).toHaveBeenCalledWith(expect.any(Blob), expect.any(Uint8Array), 2048);
    expect(wrapper.find('img.image-node').attributes('src')).toBe('blob:shared-preview');
    expect(wrapper.find('.share-btn').exists()).toBe(false);

    await toolbarDownloadButton(wrapper).trigger('click');
    await flushPromises();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '/backend/share/share-1/download-count',
      expect.objectContaining({
        method: 'POST',
        headers: {},
        credentials: 'omit',
        redirect: 'error',
      }),
    );
    expect(mocks.decryptFile).toHaveBeenCalledTimes(1);
    expect(HTMLElement.prototype.click).toHaveBeenCalledOnce();
  });

  it('extracts Kasumi video thumbnail via range request without download quota and streams mp4 via MSE', async () => {
    vi.stubGlobal('MediaSource', class {});
    mocks.decryptName.mockResolvedValueOnce('clipe.mp4');
    mocks.extractKasumiMetadata.mockResolvedValueOnce({
      metadata: JSON.stringify({ thumb: 'data:image/jpeg;base64,ZmFrZXRodW1i' }),
      dataOffset: 128,
      expectedSize: 12345,
    });
    fetchMock
      .mockResolvedValueOnce(
        response(200, metadata({ size_bytes: 12345, storage_provider: 'local' })),
      )
      .mockResolvedValueOnce(response(206, {}, { blob: new Blob(['range']) }));

    const wrapper = await mountPage('share-mse', '#mse-frag');

    await vi.waitFor(() =>
      expect(wrapper.find('img.video-thumbnail').attributes('src')).toBe(
        'data:image/jpeg;base64,ZmFrZXRodW1i',
      ),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/backend/share/share-mse/download',
      expect.objectContaining({
        headers: { Range: 'bytes=0-12344' },
        credentials: 'omit',
        redirect: 'error',
      }),
    );

    await wrapper.find('.play-overlay-btn').trigger('click');
    await flushPromises();

    expect(mocks.initializeStream).toHaveBeenCalledWith(
      expect.any(HTMLVideoElement),
      expect.objectContaining({
        decryptedName: 'clipe.mp4',
        sizeBytes: 12345,
        storageProvider: 'local',
        shareUuid: 'share-mse',
        shareFdk: expect.any(Uint8Array),
        sharePassword: '',
      }),
    );

    expect(wrapper.findAll('.video-loading-overlay')).toHaveLength(1);
    await wrapper.find('video').trigger('loadedmetadata');
    expect(wrapper.find('.video-loading-overlay').exists()).toBe(true);
    await wrapper.find('video').trigger('loadeddata');
    expect(wrapper.find('.video-loading-overlay').exists()).toBe(false);
    expect(wrapper.find('.video-thumbnail').exists()).toBe(false);
    const video = wrapper.find('video');
    Object.defineProperty(video.element, 'paused', { configurable: true, value: false });
    await video.trigger('waiting');
    expect(wrapper.find('.video-loading-overlay').exists()).toBe(true);
    await video.trigger('playing');
    expect(wrapper.find('.video-loading-overlay').exists()).toBe(false);

    wrapper.unmount();
    expect(mocks.destroyStream).toHaveBeenCalledOnce();
  });

  it('fetches only the missing header bytes and shares the result with playback', async () => {
    const initialSize = 128 * 1024;
    const headerSize = initialSize + 64;
    const thumb = 'data:image/jpeg;base64,ZmFrZXRodW1i';
    vi.stubGlobal('MediaSource', class {});
    mocks.decryptName.mockResolvedValueOnce('clipe.mp4');
    mocks.extractKasumiMetadata
      .mockRejectedValueOnce(new IncompleteKasumiHeaderError(headerSize, 'Partial header'))
      .mockResolvedValueOnce({
        metadata: JSON.stringify({ thumb }),
        dataOffset: headerSize,
        expectedSize: 4 * 1024 * 1024,
      });
    fetchMock
      .mockResolvedValueOnce(response(200, metadata({ size_bytes: 5 * 1024 * 1024 })))
      .mockResolvedValueOnce(response(206, {}, { blob: new Blob([new Uint8Array(initialSize)]) }))
      .mockResolvedValueOnce(response(206, {}, { blob: new Blob([new Uint8Array(64)]) }));

    const wrapper = await mountPage('large-header', '#video-frag');
    await vi.waitFor(() => expect(wrapper.find('.video-thumbnail').attributes('src')).toBe(thumb));
    expect(fetchMock.mock.calls.slice(1).map(([, options]) => options.headers.Range)).toEqual([
      `bytes=0-${initialSize - 1}`,
      `bytes=${initialSize}-${headerSize - 1}`,
    ]);
    await wrapper.find('.play-overlay-btn').trigger('click');
    await flushPromises();
    const entry = mocks.initializeStream.mock.calls[0]![1];
    const header = await entry.loadSharedVideoHeader();
    expect(header.blob.size).toBe(headerSize);
    expect(header.dataOffset).toBe(headerSize);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('rejects unsafe Kasumi thumbnails (e.g. svg+xml) while keeping video playable', async () => {
    mocks.decryptName.mockResolvedValueOnce('clipe.mp4');
    mocks.extractKasumiMetadata.mockResolvedValueOnce({
      metadata: JSON.stringify({ thumb: 'data:image/svg+xml;base64,PHN2Zy8+' }),
      dataOffset: 128,
      expectedSize: 500,
    });
    fetchMock
      .mockResolvedValueOnce(response(200, metadata({ size_bytes: 500 })))
      .mockResolvedValueOnce(response(206, {}, { blob: new Blob(['range']) }))
      .mockResolvedValueOnce(response(200, {}, { blob: new Blob(['video']) }));

    const wrapper = await mountPage();

    expect(wrapper.find('img.video-thumbnail').exists()).toBe(false);
    await wrapper.find('.play-overlay-btn').trigger('click');
    await flushPromises();

    expect(wrapper.find('video.video-node').attributes('src')).toBe('blob:shared-preview');
  });

  it('transcodes incompatible shared videos (.mkv) via videoTranscoder', async () => {
    mocks.decryptName.mockResolvedValueOnce('filme.mkv');
    mocks.transcodeToProxy.mockResolvedValueOnce(
      new File([new Uint8Array([1, 2])], 'filme_proxy.mp4', { type: 'video/mp4' }),
    );
    fetchMock
      .mockResolvedValueOnce(response(200, metadata({ size_bytes: 4096 })))
      .mockResolvedValueOnce(response(206, {}, { blob: new Blob(['range']) }))
      .mockResolvedValueOnce(response(200, {}, { blob: new Blob(['mkv-cipher']) }));

    const wrapper = await mountPage();
    await wrapper.find('.play-overlay-btn').trigger('click');
    await vi.waitFor(() =>
      expect(wrapper.find('video.video-node').attributes('src')).toBe('blob:shared-preview'),
    );

    expect(mocks.transcodeToProxy).toHaveBeenCalledTimes(1);
  });

  it('previews shared audio and displays an error with download action if audio fails to decode', async () => {
    mocks.decryptName.mockResolvedValueOnce('musica.mp3');
    fetchMock
      .mockResolvedValueOnce(response(200, metadata()))
      .mockResolvedValueOnce(response(200, {}, { blob: new Blob(['audio-cipher']) }));
    const wrapper = await mountPage('share-audio', '#audio-frag');

    await vi.waitFor(() =>
      expect(wrapper.find('audio').attributes('src')).toBe('blob:shared-preview'),
    );
    await wrapper.find('audio').trigger('error');
    expect(wrapper.find('.audio-player-error').text()).toContain(
      'Não foi possível reproduzir este áudio',
    );
    expect(wrapper.find('.audio-player-download').exists()).toBe(true);
  });

  it('renders the dark unsupported card without preview fetch for unsupported or SVG files', async () => {
    mocks.decryptName.mockResolvedValue('vetor.svg');
    fetchMock.mockResolvedValueOnce(response(200, metadata()));

    const wrapper = await mountPage();

    expect(wrapper.find('.share-card-dark').exists()).toBe(true);
    expect(wrapper.find('.share-card-dark .file-name').text()).toBe('vetor.svg');
    expect(wrapper.find('.share-card-dark .file-size').text()).toContain('2 KB');
    expect(wrapper.find('img.image-node').exists()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('shows a security error instead of a fallback name when filename decryption fails', async () => {
    mocks.decryptName.mockRejectedValueOnce(new Error('bad ciphertext'));
    fetchMock.mockResolvedValueOnce(response(200, metadata()));

    const wrapper = await mountPage();
    await flushPromises();

    expect(wrapper.text()).toContain('Erro de Segurança');
    expect(wrapper.text()).toContain('Não foi possível descriptografar os metadados');
    expect(wrapper.find('.player-backdrop').exists()).toBe(false);
  });

  it('downloads unsupported files with X-Share-Download, clicks the anchor and revokes the object url', async () => {
    mocks.decryptName.mockResolvedValueOnce('relatorio.bin');
    fetchMock
      .mockResolvedValueOnce(response(200, metadata()))
      .mockResolvedValueOnce(response(200, {}, { blob: new Blob(['cipher']) }));
    const wrapper = await mountPage();

    await wrapper.find('.share-card-dark .download-btn').trigger('click');
    await flushPromises();

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/backend/share/share-1/download',
      expect.objectContaining({
        headers: { 'X-Share-Download': '1' },
        credentials: 'omit',
        redirect: 'error',
      }),
    );
    expect(mocks.decryptFile).toHaveBeenCalledOnce();
    expect(URL.createObjectURL).toHaveBeenCalledOnce();
    expect(HTMLElement.prototype.click).toHaveBeenCalledOnce();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:shared-preview');
    expect(document.querySelector('a[download="relatorio.bin"]')).toBeNull();
  });

  it('sends the password with downloads once the link is unlocked', async () => {
    mocks.decryptName.mockResolvedValue('arquivo.bin');
    fetchMock
      .mockResolvedValueOnce(
        response(401, { error: 'Senha necessária', code: 'SHARE_PASSWORD_INVALID' }),
      )
      .mockResolvedValueOnce(response(200, metadata()))
      .mockResolvedValueOnce(response(200, {}, { blob: new Blob(['cipher']) }));
    const wrapper = await mountPage();

    await wrapper.find('input[aria-label="Senha do link"]').setValue('segredo');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    await wrapper.find('.share-card-dark .download-btn').trigger('click');
    await flushPromises();

    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '/backend/share/share-1/download',
      expect.objectContaining({
        headers: { 'X-Share-Download': '1', 'X-Share-Password-UTF8': 'c2VncmVkbw' },
        credentials: 'omit',
        redirect: 'error',
      }),
    );
  });

  it('zeroes FDK bytes and revokes preview URL on unmount', async () => {
    const keyBytes = new Uint8Array(32).fill(9);
    mocks.fdkBytesFromShareFragment.mockReturnValueOnce(keyBytes);
    fetchMock
      .mockResolvedValueOnce(response(200, metadata()))
      .mockResolvedValueOnce(response(200, {}, { blob: new Blob(['cipher']) }));
    const wrapper = await mountPage();

    wrapper.unmount();
    mountedWrappers.pop();

    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:shared-preview');
    expect(keyBytes.every((b) => b === 0)).toBe(true);
  });

  it('shows a download error from the server in the viewer banner or card', async () => {
    mocks.decryptName.mockResolvedValueOnce('arquivo.bin');
    fetchMock
      .mockResolvedValueOnce(response(200, metadata()))
      .mockResolvedValueOnce(response(403, { error: 'Link expirado' }));
    const wrapper = await mountPage();

    await toolbarDownloadButton(wrapper).trigger('click');
    await flushPromises();

    expect(wrapper.find('.shared-card-error').text()).toContain('Link expirado');
    expect(wrapper.find('.share-card-dark').exists()).toBe(true);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('shows a preview decryption error inside the viewer overlay', async () => {
    fetchMock
      .mockResolvedValueOnce(response(200, metadata()))
      .mockResolvedValueOnce(response(200, {}, { blob: new Blob(['cipher']) }));
    mocks.decryptFile.mockRejectedValueOnce(new Error('Falha ao descriptografar'));
    const wrapper = await mountPage();

    expect(wrapper.find('.error-overlay').text()).toContain('Falha ao descriptografar');
  });

  it('shows the exhausted link after a second download and removes download actions', async () => {
    mocks.decryptName.mockResolvedValueOnce('arquivo.bin');
    fetchMock.mockImplementation((url: string) => {
      if (url.endsWith('/download-count'))
        return Promise.resolve(
          response(410, { error: 'O limite de downloads deste link foi atingido' }),
        );
      return Promise.resolve(response(200, metadata({ downloads_remaining: 1 })));
    });
    const wrapper = await mountPage();
    await toolbarDownloadButton(wrapper).trigger('click');
    await flushPromises();
    expect(URL.createObjectURL).toHaveBeenCalledOnce();

    await toolbarDownloadButton(wrapper).trigger('click');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain(
      'O limite de downloads deste link foi atingido',
    );
    expect(wrapper.find('.download-btn').exists()).toBe(false);
    expect(URL.createObjectURL).toHaveBeenCalledOnce();
  });

  it('uses a generic fallback for non-error preview failures', async () => {
    fetchMock
      .mockResolvedValueOnce(response(200, metadata()))
      .mockResolvedValueOnce(response(200, {}, { blob: new Blob(['cipher']) }));
    mocks.decryptFile.mockRejectedValueOnce('boom');
    const wrapper = await mountPage();

    expect(wrapper.find('.error-overlay').text()).toContain('Falha ao abrir o arquivo.');
  });

  it('reads the last permitted Google download before counting can revoke public access', async () => {
    mocks.decryptName.mockResolvedValueOnce('filme-gdrive.pdf');
    fetchMock
      .mockResolvedValueOnce(
        response(
          200,
          metadata({
            storage_provider: 'google_drive',
            external_file_id: 'gdrive-file-99',
            google_api_key: 'AIzaTestKey',
          } as Partial<Meta>),
        ),
      )
      .mockResolvedValueOnce(response(206, {}, { blob: new Blob(['cipher']) }))
      .mockResolvedValueOnce(response(200, { counted: true }));

    const wrapper = await mountPage();
    await toolbarDownloadButton(wrapper).trigger('click');
    await flushPromises();

    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '/backend/share/share-1/download-count',
      expect.objectContaining({
        method: 'POST',
        credentials: 'omit',
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://www.googleapis.com/drive/v3/files/gdrive-file-99?alt=media&key=AIzaTestKey',
      expect.objectContaining({
        headers: { Range: 'bytes=0-2047' },
        credentials: 'omit',
        redirect: 'error',
      }),
    );
  });

  it('uses the authorized share range after Google returns 404 in self-hosted', async () => {
    appConfig.deploymentMode = 'self-hosted';
    mocks.decryptName.mockResolvedValueOnce('revivido.bin');
    const encrypted = new Blob(['cipher']);
    fetchMock
      .mockResolvedValueOnce(
        response(
          200,
          metadata({
            storage_provider: 'google_drive',
            external_file_id: 'test-id',
          } as Partial<Meta>),
        ),
      )
      .mockResolvedValueOnce(response(404, { error: { message: 'File not found' } }))
      .mockResolvedValueOnce(response(206, {}, { blob: encrypted }))
      .mockResolvedValueOnce(response(200, { counted: true }));

    const page = await mountPage();
    await toolbarDownloadButton(page).trigger('click');
    await flushPromises();
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '/backend/share/share-1/download',
      expect.objectContaining({
        headers: { Range: 'bytes=0-2047' },
        credentials: 'omit',
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      4,
      '/backend/share/share-1/download-count',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(mocks.decryptFile).toHaveBeenCalledWith(encrypted, expect.any(Uint8Array), 2048);
    expect(page.text()).not.toContain('[object Object]');
  });

  it('uses the authorized range when direct Google fetch rejects in self-hosted', async () => {
    appConfig.deploymentMode = 'self-hosted';
    mocks.decryptName.mockResolvedValueOnce('arquivo.bin');
    const encrypted = new Blob(['cipher']);
    fetchMock
      .mockResolvedValueOnce(
        response(
          200,
          metadata({
            storage_provider: 'google_drive',
            external_file_id: 'test-id',
          } as Partial<Meta>),
        ),
      )
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(response(206, {}, { blob: encrypted }))
      .mockResolvedValueOnce(response(200, { counted: true }));

    const page = await mountPage();
    await toolbarDownloadButton(page).trigger('click');
    await flushPromises();
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '/backend/share/share-1/download',
      expect.objectContaining({
        headers: { Range: 'bytes=0-2047' },
      }),
    );
    expect(mocks.decryptFile).toHaveBeenCalledWith(encrypted, expect.any(Uint8Array), 2048);
  });

  it('shows a localized error if both share download requests fail to connect', async () => {
    appConfig.deploymentMode = 'self-hosted';
    mocks.decryptName.mockResolvedValueOnce('arquivo.bin');
    fetchMock
      .mockResolvedValueOnce(
        response(
          200,
          metadata({
            storage_provider: 'google_drive',
            external_file_id: 'test-id',
          } as Partial<Meta>),
        ),
      )
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const page = await mountPage();
    await toolbarDownloadButton(page).trigger('click');
    await flushPromises();
    expect(page.text()).toContain(
      'Não foi possível conectar para baixar o arquivo. Tente novamente.',
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([401, 403, 404, 'network'] as const)(
    'public mode reports direct Google failure %s without requesting the backend download',
    async (failure) => {
      mocks.decryptName.mockResolvedValueOnce('arquivo.bin');
      fetchMock.mockResolvedValueOnce(
        response(
          200,
          metadata({
            storage_provider: 'google_drive',
            external_file_id: 'test-id',
          } as Partial<Meta>),
        ),
      );
      if (failure === 'network') fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      else fetchMock.mockResolvedValueOnce(response(failure));

      const page = await mountPage();
      await toolbarDownloadButton(page).trigger('click');
      await flushPromises();
      const error =
        failure === 'network' ? 'Não foi possível conectar ao Google Drive' : `HTTP ${failure}`;
      expect(page.text()).toContain(error);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(new URL(fetchMock.mock.calls[1]?.[0]).hostname).toBe('www.googleapis.com');
      expect(mocks.decryptFile).not.toHaveBeenCalled();
    },
  );

  it('shows a readable download error when Google returns a non-string body', async () => {
    mocks.decryptName.mockResolvedValueOnce('arquivo.bin');
    fetchMock
      .mockResolvedValueOnce(
        response(
          200,
          metadata({
            storage_provider: 'google_drive',
            external_file_id: 'test-id',
          } as Partial<Meta>),
        ),
      )
      .mockResolvedValueOnce(response(500, { error: { message: 'backend error' } }));
    const page = await mountPage();
    await toolbarDownloadButton(page).trigger('click');
    await flushPromises();
    expect(page.text()).toContain('Não foi possível acessar o arquivo (HTTP 500).');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(['coração12', '🎞️🎬🔒😊🖼️☀️🌙📽️'])(
    'uses the same UTF-8 password for metadata and downloads and reports a failed verification',
    async (password) => {
      mocks.decryptName.mockResolvedValueOnce('arquivo.bin');
      fetchMock
        .mockResolvedValueOnce(response(401, { code: 'SHARE_PASSWORD_REQUIRED' }))
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce(response(200, metadata()))
        .mockResolvedValueOnce(response(200, {}, { blob: new Blob(['cipher']) }));
      const page = await mountPage();
      await page.get('input[type="password"]').setValue(password);
      await page.get('form').trigger('submit');
      await flushPromises();
      expect(page.get('[role="alert"]').text()).toContain('Não foi possível verificar');
      await page.get('form').trigger('submit');
      await flushPromises();
      await toolbarDownloadButton(page).trigger('click');
      await flushPromises();
      const headers = fetchMock.mock.calls[2]![1].headers as Record<string, string>;
      const encoded = headers['X-Share-Password-UTF8']!;
      expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
      const binary = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'));
      expect(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)))).toBe(
        password,
      );
      expect(fetchMock.mock.calls[3]![1].headers).toMatchObject(headers);
    },
  );
});
