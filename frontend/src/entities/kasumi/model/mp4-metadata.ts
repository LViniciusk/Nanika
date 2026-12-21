interface Discovery {
  totalSize: number;
  firstEnd: number;
  suggested?: number;
  ready: () => boolean;
  signal: AbortSignal;
  maxReads: number;
  append: (offset: number) => Promise<{ end: number; suggested?: number } | null>;
  fallback?: () => number | undefined;
}

// MP4Box can skip mdat altogether. A moov straddling two objects needs
// contiguous data even when MP4Box repeats the start of the incomplete box.
// The caller owns the byte budget, since a read may require a whole object.
export async function discoverMp4Metadata(options: Discovery): Promise<boolean> {
  const { ready, totalSize, signal, append, maxReads, fallback } = options;
  let end = options.firstEnd;
  let suggestion = options.suggested;
  const visited = new Set<number>();
  for (let i = 0; i < maxReads && !ready(); ++i) {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(end) || end <= 0 || end > totalSize) return false;
    const hinted =
      suggestion !== undefined &&
      Number.isSafeInteger(suggestion) &&
      suggestion >= end &&
      suggestion < totalSize;
    let offset = hinted ? suggestion : undefined;
    if (offset === undefined && (i > 0 || !fallback) && end < totalSize) offset = end;
    if (offset === undefined || visited.has(offset)) offset = fallback?.();
    if (
      offset === undefined ||
      !Number.isSafeInteger(offset) ||
      offset < options.firstEnd ||
      offset >= totalSize ||
      visited.has(offset)
    )
      return false;
    visited.add(offset);
    const next = await append(offset);
    signal.throwIfAborted();
    if (!next || next.end <= offset || !Number.isSafeInteger(next.end) || next.end > totalSize)
      return false;
    end = next.end;
    suggestion = next.suggested;
  }
  return ready();
}
