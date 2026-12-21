import { beforeEach, describe, expect, it, vi } from 'vitest';

const { initializeSodium } = vi.hoisted(() => ({ initializeSodium: vi.fn() }));
vi.mock('./sodium-runtime', () => ({ initializeSodium }));

describe('deferred crypto initialization', () => {
  beforeEach(() => {
    vi.resetModules();
    initializeSodium.mockReset();
  });

  it('waits for demand and shares one initialization across concurrent callers', async () => {
    const { loadSodium, warmUpSodium } = await import('./sodium');
    expect(initializeSodium).not.toHaveBeenCalled();
    const instance = {};
    initializeSodium.mockResolvedValue(instance);
    warmUpSodium();
    const first = loadSodium();
    expect(loadSodium()).toBe(first);
    expect(await first).toBe(instance);
    expect(await loadSodium()).toBe(instance);
    expect(initializeSodium).toHaveBeenCalledOnce();
  });

  it('permits a fresh initialization after a failed speculative attempt', async () => {
    const { loadSodium, warmUpSodium } = await import('./sodium');
    const instance = {};
    initializeSodium.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(instance);
    warmUpSodium();
    await expect(loadSodium()).rejects.toThrow('unavailable');
    expect(await loadSodium()).toBe(instance);
    expect(initializeSodium).toHaveBeenCalledTimes(2);
  });
});
