import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import AudioViewerPane from './AudioViewerPane.vue';

function mountAudio(overrides: Record<string, unknown> = {}) {
  return mount(AudioViewerPane, {
    attachTo: document.body,
    props: {
      fileName: 'musica-teste.mp3',
      sizeBytes: 4 * 1024 * 1024,
      mediaUrl: 'blob:audio-1',
      error: null,
      hasPrev: true,
      hasNext: true,
      ...overrides,
    },
  });
}

describe('AudioViewerPane.vue', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('renders custom controls, metadata badge, and binds play/pause/seek/volume/speed/loop', async () => {
    const wrapper = mountAudio();
    const audio = wrapper.find('audio').element as HTMLAudioElement;
    const playSpy = vi.spyOn(audio, 'play').mockResolvedValue();
    const pauseSpy = vi.spyOn(audio, 'pause').mockImplementation(() => {});

    expect(wrapper.get('.audio-meta-badge').text()).toBe('MP3');
    expect(wrapper.get('.audio-meta-size').text()).toContain('4 MB');

    Object.defineProperty(audio, 'duration', { value: 120, configurable: true });
    Object.defineProperty(audio, 'currentTime', { value: 10, writable: true, configurable: true });
    Object.defineProperty(audio, 'paused', { value: true, writable: true, configurable: true });
    await wrapper.find('audio').trigger('loadedmetadata');
    expect(wrapper.text()).toContain('2:00');
    expect(wrapper.text()).toContain('0:10');

    // Play
    await wrapper.get('.audio-play-btn').trigger('click');
    expect(playSpy).toHaveBeenCalledOnce();

    // Pause when playing
    Object.defineProperty(audio, 'paused', { value: false, writable: true, configurable: true });
    await wrapper.find('audio').trigger('play');
    await wrapper.get('.audio-play-btn').trigger('click');
    expect(pauseSpy).toHaveBeenCalledOnce();

    // Seek
    const seek = wrapper.get('.audio-seek-slider');
    await seek.setValue('45');
    expect(audio.currentTime).toBe(45);

    // Volume & mute
    const vol = wrapper.get('.audio-volume-slider');
    await vol.setValue('0.4');
    expect(audio.volume).toBeCloseTo(0.4);
    expect(audio.muted).toBe(false);
    await wrapper.find('[aria-label="Silenciar"]').trigger('click');
    expect(audio.muted).toBe(true);

    // Speed cycle: 1x -> 1.25x -> 1.5x
    const speedBtn = wrapper.get('.audio-speed-btn');
    expect(speedBtn.text()).toBe('1x');
    await speedBtn.trigger('click');
    expect(speedBtn.text()).toBe('1.25x');
    expect(audio.playbackRate).toBe(1.25);

    // Loop toggle
    const loopBtn = wrapper.get('.audio-loop-btn');
    expect(loopBtn.attributes('aria-pressed')).toBe('false');
    await loopBtn.trigger('click');
    expect(loopBtn.attributes('aria-pressed')).toBe('true');
    expect(audio.loop).toBe(true);

    // Prev / Next track
    await wrapper.get('[aria-label="Faixa anterior"]').trigger('click');
    await wrapper.get('[aria-label="Próxima faixa"]').trigger('click');
    expect(wrapper.emitted('prev')).toHaveLength(1);
    expect(wrapper.emitted('next')).toHaveLength(1);

    wrapper.unmount();
  });

  it('handles Space, ArrowLeft/ArrowRight, and M keyboard shortcuts', async () => {
    const wrapper = mountAudio();
    const audio = wrapper.find('audio').element as HTMLAudioElement;
    const playSpy = vi.spyOn(audio, 'play').mockResolvedValue();
    Object.defineProperty(audio, 'duration', { value: 60, configurable: true });
    Object.defineProperty(audio, 'currentTime', { value: 20, writable: true, configurable: true });
    await wrapper.find('audio').trigger('loadedmetadata');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    expect(audio.currentTime).toBe(25);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
    expect(audio.currentTime).toBe(20);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'm' }));
    expect(audio.muted).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    expect(playSpy).toHaveBeenCalledOnce();

    wrapper.unmount();
  });

  it('shows loading state when decrypting and download fallback on error', async () => {
    const loadingWrapper = mountAudio({ mediaUrl: '' });
    expect(loadingWrapper.get('.audio-player-status').text()).toContain('Carregando');
    loadingWrapper.unmount();

    const errWrapper = mountAudio({
      mediaUrl: '',
      error: 'Erro de codec',
    });
    expect(errWrapper.get('.audio-player-error').text()).toContain('Erro de codec');
    await errWrapper.get('.audio-player-download').trigger('click');
    expect(errWrapper.emitted('download')).toHaveLength(1);
    errWrapper.unmount();
  });

  it('registers and cleans up navigator.mediaSession handlers safely', () => {
    const setActionHandler = vi.fn();
    const originalMediaSession = navigator.mediaSession;
    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      value: {
        metadata: null,
        setActionHandler,
      },
    });

    try {
      const wrapper = mountAudio();
      expect(setActionHandler).toHaveBeenCalledWith('play', expect.any(Function));
      expect(setActionHandler).toHaveBeenCalledWith('pause', expect.any(Function));
      setActionHandler.mockClear();
      wrapper.unmount();
      expect(setActionHandler).toHaveBeenCalledWith('play', null);
      expect(setActionHandler).toHaveBeenCalledWith('pause', null);
    } finally {
      Object.defineProperty(navigator, 'mediaSession', {
        configurable: true,
        value: originalMediaSession,
      });
    }
  });
});
