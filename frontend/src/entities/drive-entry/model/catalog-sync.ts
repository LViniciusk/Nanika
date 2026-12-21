import type { TreeResponse } from '../api/drive-api';
import { inheritCatalogSource, type Catalog } from './catalog-pages';
export { type Catalog } from './catalog-pages';
export { readCatalog, saveCatalog } from './catalog-storage';

function reconcile<T extends { id: number }>(previous: T[], changed: number[], next: T[]) {
  const affected = new Set(changed);
  if (next.some((item) => !affected.has(item.id)))
    throw new Error('INVALID_TREE_RESPONSE: unexpected item');
  if (!affected.size) return previous;
  const updates = new Map(next.map((item) => [item.id, item]));
  const merged: T[] = [];
  for (const item of previous) {
    if (!affected.has(item.id)) merged.push(item);
    else if (updates.has(item.id)) {
      merged.push(updates.get(item.id)!);
      updates.delete(item.id);
    }
  }
  merged.push(...updates.values());
  return merged;
}

export function applyDelta(previous: Catalog, page: TreeResponse): Catalog {
  if (!page.delta || !page.revision || page.has_more)
    throw new Error('INVALID_TREE_RESPONSE: incomplete delta');
  return inheritCatalogSource(
    {
      owner: previous.owner,
      ...(previous.scope !== undefined ? { scope: previous.scope } : {}),
      revision: page.revision,
      files: reconcile(previous.files, page.delta.files, page.files),
      folders: reconcile(previous.folders, page.delta.folders, page.folders),
    },
    previous,
  );
}
