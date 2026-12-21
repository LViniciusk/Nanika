import { describe, expect, it } from 'vitest';
import { PlaybackWindow } from './playback-window';
const MiB = 1024 * 1024;

describe('adaptive playback window', () => {
  it('retains six reads on startup and after a seek, including 4 MiB chunks', () => {
    const policy = new PlaybackWindow();
    policy.configure(100 * MiB, 100);
    for (let index = 0; index < 6; index++) {
      expect(policy.plan(15, 1)).toMatchObject({ concurrency: 6, byteLimit: 24 * MiB });
      policy.observe(4 * MiB, 15);
    }
    expect(policy.plan(15, 1).concurrency).toBe(2);
    policy.seek();
    expect(policy.plan(15, 1).concurrency).toBe(6);
  });
  it('increases lookahead on stalls, slow reads or higher playback rates and decays gradually', () => {
    const policy = new PlaybackWindow();
    policy.configure(100 * MiB, 100);
    for (let i = 0; i < 6; i++) policy.observe(MiB, 100);
    expect(policy.plan(10, 1).targetSeconds).toBe(12);
    expect(policy.plan(1, 2)).toMatchObject({ targetSeconds: 24, concurrency: 6 });
    policy.waiting();
    expect(policy.plan(1, 1)).toMatchObject({ targetSeconds: 24, concurrency: 6 });
    for (let i = 0; i < 8; i++) policy.observe(MiB, 100);
    expect(policy.plan(10, 1).concurrency).toBe(2);
    policy.observe(MiB, 6000);
    policy.observe(MiB, 1);
    expect(policy.plan(1, 1).concurrency).toBe(6);
    expect(policy.plan(10, 1).concurrency).toBe(6);
  });
});
