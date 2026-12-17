import type { DriveEntry } from '@/entities/drive-entry/model/drive-state';

export function createUploadPublisher(publish: (entries: DriveEntry[]) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let entries: DriveEntry[] = [];
  function clear() {
    clearTimeout(timer);
    timer = undefined;
    entries = [];
  }
  function flush() {
    const batch = entries;
    clear();
    if (batch.length) publish(batch);
  }
  return {
    flush,
    clear,
    add(entry: DriveEntry) {
      entries.push(entry);
      if (entries.length >= 500) flush();
      else timer ??= setTimeout(flush, 200);
    },
  };
}
