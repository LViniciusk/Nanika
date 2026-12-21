// Conservative UTF-16 estimate for retained URL strings, excluding browser image surfaces.
export const MAX_THUMBNAIL_CACHE_BYTES = 24 * 1024 * 1024;

export class ThumbnailLru {
  private readonly sizes = new Map<number, number>();
  private used = 0;

  constructor(
    private readonly limit: number,
    private readonly maxBytes = MAX_THUMBNAIL_CACHE_BYTES,
  ) {}

  get count() {
    return this.sizes.size;
  }
  get bytes() {
    return this.used;
  }

  touch(id: number) {
    const size = this.sizes.get(id);
    if (size === undefined) return;
    this.sizes.delete(id);
    this.sizes.set(id, size);
  }

  remove(id: number) {
    this.used -= this.sizes.get(id) ?? 0;
    this.sizes.delete(id);
  }

  clear() {
    this.sizes.clear();
    this.used = 0;
  }

  store(
    id: number,
    url: string,
    values: Record<number, string>,
    evictable?: Set<number>,
    onEvict?: (id: number) => void,
  ) {
    const size = url.length * 2;
    if (size > this.maxBytes) return;
    this.remove(id);
    while (this.sizes.size >= this.limit || this.used + size > this.maxBytes) {
      let oldest = this.sizes.keys().next().value;
      if (evictable?.size) {
        for (const candidate of this.sizes.keys()) {
          if (evictable.has(candidate)) {
            oldest = candidate;
            break;
          }
        }
      }
      if (oldest === undefined) break;
      evictable?.delete(oldest);
      this.remove(oldest);
      delete values[oldest];
      onEvict?.(oldest);
    }
    this.sizes.set(id, size);
    this.used += size;
    values[id] = url;
  }
}
