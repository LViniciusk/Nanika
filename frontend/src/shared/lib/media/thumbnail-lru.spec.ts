import { describe, expect, it } from 'vitest';
import { ThumbnailLru } from './thumbnail-lru';

describe('thumbnail memory budget', () => {
  it('counts replacements once and keeps the last viewed item', () => {
    const cache = new ThumbnailLru(3, 12);
    const data = {};
    cache.store(1, 'x', data);
    cache.store(1, 'aa', data);
    cache.store(2, 'bb', data);
    cache.touch(1);
    cache.store(3, 'ccc', data);
    expect(data).toEqual({ 1: 'aa', 3: 'ccc' });
    expect(cache.bytes).toBe(10);
    cache.remove(1);
    cache.clear();
    expect(cache.bytes).toBe(0);
  });

  it('evicts background previews before visible ones and makes evicted files eligible again', () => {
    const cache = new ThumbnailLru(2);
    const data = {};
    const eligible = new Set([2, 8]);
    const attempted = new Set([1, 2]);
    cache.store(1, 'visible', data);
    cache.store(2, 'background', data);
    cache.store(3, 'new', data, eligible, (id) => attempted.delete(id));
    expect(data).toEqual({ 1: 'visible', 3: 'new' });
    expect(attempted.has(2)).toBe(false);
    expect(eligible.has(2)).toBe(false);
  });
});
