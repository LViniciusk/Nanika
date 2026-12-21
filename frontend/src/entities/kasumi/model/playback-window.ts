import { PLAYBACK_LIMIT } from '@/shared/lib/transfers/request-scheduler';

const MiB = 1024 * 1024;

// Track wall-clock cost per media second, including fetch and authenticated decode.
// A fast cache hit cannot immediately erase a long network sample.
export class PlaybackWindow {
  private pressure = 0;
  private samples = 0;
  private recovery = 0;
  private bytesPerSecond = 0;

  configure(bytes: number, duration: number) {
    if (duration > 0 && Number.isFinite(duration)) this.bytesPerSecond = bytes / duration;
  }

  observe(bytes: number, elapsedMs: number) {
    if (!this.bytesPerSecond || bytes <= 0 || !Number.isFinite(elapsedMs)) return;
    const sample = Math.min(12, (Math.max(0, elapsedMs) * this.bytesPerSecond) / (1000 * bytes));
    const alpha = sample > this.pressure ? 0.5 : 0.18;
    this.pressure = this.samples === 0 ? sample : this.pressure * (1 - alpha) + sample * alpha;
    this.samples++;
    this.recovery = Math.max(0, this.recovery - 1);
  }

  waiting() {
    this.recovery = 8;
  }

  seek() {
    this.samples = 0;
    this.pressure = 0;
    this.recovery = 0;
  }

  plan(ahead: number, playbackRate: number) {
    const rate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
    const initial = this.samples < PLAYBACK_LIMIT;
    const pressure = this.pressure * rate;
    const urgent = !initial && (this.recovery > 0 || pressure >= 1 || rate > 1.25);
    const comfortable = !initial && !urgent && pressure < 0.4 && ahead >= 8 * rate;
    const targetBytes = (urgent ? 24 : comfortable ? 12 : 16) * MiB;
    const targetSeconds = this.bytesPerSecond
      ? Math.max(5, Math.min(30 * rate, targetBytes / this.bytesPerSecond))
      : 30;
    const concurrency = comfortable ? 2 : PLAYBACK_LIMIT;
    return {
      concurrency,
      byteLimit: (initial || urgent ? 24 : comfortable ? 6 : 12) * MiB,
      targetSeconds,
    };
  }
}
