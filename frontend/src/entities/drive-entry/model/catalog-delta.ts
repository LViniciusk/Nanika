import type { DriveApi, TreeResponse } from '../api/drive-api';
import type { Catalog } from './catalog-sync';

/** Join only a complete sequence. The previous catalog remains available during I/O. */
export async function collectChanges(
  previous: Catalog,
  first: TreeResponse,
  api: Pick<DriveApi, 'fetchTree'>,
  signal: AbortSignal,
  valid: () => boolean,
): Promise<TreeResponse | undefined> {
  const revision = first.revision;
  if (!first.delta || !revision || first.folderScope !== previous.scope)
    throw Error('INVALID_TREE_RESPONSE: missing baseline');
  const changes = { files: [] as number[], folders: [] as number[] };
  const files: TreeResponse['files'] = [];
  const folders: TreeResponse['folders'] = [];
  let page = first;
  while (page.delta) {
    if (page.revision !== revision || page.folderScope !== previous.scope)
      throw Error('INVALID_TREE_RESPONSE: changed revision');
    const ids = page.delta;
    if (
      (ids.files.length &&
        (changes.folders.length || ids.files[0]! <= (changes.files.at(-1) ?? 0))) ||
      (ids.folders.length && ids.folders[0]! <= (changes.folders.at(-1) ?? 0)) ||
      (!ids.files.length && !ids.folders.length)
    )
      throw Error('INVALID_TREE_RESPONSE: stalled delta');
    changes.files.push(...ids.files);
    changes.folders.push(...ids.folders);
    files.push(...page.files);
    folders.push(...page.folders);
    if (!page.has_more)
      return {
        revision,
        delta: changes,
        files,
        folders,
        has_more: false,
        ...(previous.scope !== undefined ? { folderScope: previous.scope } : {}),
      };
    if (!page.deltaCursor) throw Error('INVALID_TREE_RESPONSE: missing delta cursor');
    page = await api.fetchTree({
      since: previous.revision,
      until: revision,
      afterChange: page.deltaCursor,
      fileLimit: 500,
      ...(previous.scope !== undefined ? { folderScope: previous.scope } : {}),
      signal,
    });
    if (signal.aborted || !valid()) return;
  }
  // A pruned log or expired folder window comes back as a new first page.
  // Do not mix any of the IDs accumulated above into the replacement.
  if (!page.revision || page.folderScope !== previous.scope)
    throw Error('INVALID_TREE_RESPONSE: invalid restart');
  return page;
}
