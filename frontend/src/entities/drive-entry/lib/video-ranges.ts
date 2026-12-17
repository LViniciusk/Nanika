type FileIdentity = {
  id: number;
  sizeBytes: number;
  encryptedFdk?: string | null;
  shareUuid?: string;
  shareFdk?: Uint8Array;
};
interface Fragment {
  start: number;
  end: number;
  blob: Blob;
}
const maxBytes = 32 * 1024 * 1024;
let owner = '';
let fragments: Fragment[] = [];
let bytes = 0;

function identity(file: FileIdentity) {
  return !file.shareUuid && !file.shareFdk && file.encryptedFdk
    ? JSON.stringify([file.id, file.sizeBytes, file.encryptedFdk])
    : '';
}
export function clearVideoRanges() {
  fragments = [];
  owner = '';
  bytes = 0;
}

// Only the last private video. These are original encrypted HTTP bodies.
// Keep public links out of this cache so counters and revocation always apply.
export function rememberVideoRange(file: FileIdentity, start: number, blob: Blob) {
  const key = identity(file);
  if (!key || !blob.size || blob.size > maxBytes || start < 0 || start + blob.size > file.sizeBytes)
    return;
  if (key !== owner) {
    clearVideoRanges();
    owner = key;
  }
  const end = start + blob.size - 1;
  if (fragments.some((f) => f.start <= start && f.end >= end)) return;
  while (fragments.length >= 32 || bytes + blob.size > maxBytes)
    bytes -= fragments.shift()!.blob.size;
  fragments.push({ start, end, blob });
  bytes += blob.size;
}

// Match the player’s authenticated chunk boundaries against the downloader's
// fixed HTTP windows. Trim both edges, leaving at most one request for gaps.
export async function reuseVideoRanges(
  file: FileIdentity,
  start: number,
  end: number,
  read: (start: number, end: number) => Promise<Blob>,
) {
  if (!owner || owner !== identity(file)) return read(start, end);
  const before: Blob[] = [],
    after: Blob[] = [];
  for (const fragment of [...fragments].sort((a, b) => a.start - b.start)) {
    if (fragment.start > start || start > end) break;
    if (fragment.end < start) continue;
    const next = Math.min(fragment.end, end) + 1;
    before.push(fragment.blob.slice(start - fragment.start, next - fragment.start));
    start = next;
  }
  for (const fragment of [...fragments].sort((a, b) => b.end - a.end)) {
    if (fragment.end < end || start > end) break;
    if (fragment.start > end) continue;
    const first = Math.max(fragment.start, start);
    after.unshift(fragment.blob.slice(first - fragment.start, end - fragment.start + 1));
    end = first - 1;
  }
  if (start <= end) before.push(await read(start, end));
  return new Blob([...before, ...after]);
}
