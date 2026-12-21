import {
  validateFileDto,
  validateFolderDto,
  type DriveFileDto,
  type DriveFolderDto,
} from '../api/drive-api';

export interface Catalog {
  owner: string;
  revision: string;
  /** Undefined for the entire account, zero for the root folder. */
  scope?: number;
  files: DriveFileDto[];
  folders: DriveFolderDto[];
}

const pageLength = 512;
const pageLimit = 1024 * 1024;
const maxPages = 4096;
export const catalogLimit = 96 * 1024 * 1024;
type Item = DriveFileDto | DriveFolderDto;
interface Page {
  kind: 'files' | 'folders';
  count: number;
  bytes: number;
  hash: string;
}
interface LayoutPage {
  descriptor: Page;
  rows: readonly Item[];
}
export interface StoredHeader {
  data: string;
  hash: string;
  bytes: number;
  accessed: number;
}
export interface StoredPage {
  data: string;
  hash: string;
}
interface Layout {
  head: StoredHeader;
  pages: LayoutPage[];
}
interface Source {
  saved?: Layout;
  pending?: Promise<void>;
}

// A lineage is owned by the session's DTOs. An unrelated tab, account, or
// independently created snapshot cannot borrow its compare-and-swap token.
const sources = new WeakMap<Catalog, Source>();
export function catalogSource(catalog: Catalog) {
  let source = sources.get(catalog);
  if (!source) {
    source = {};
    sources.set(catalog, source);
  }
  return source;
}
export function inheritCatalogSource(next: Catalog, previous: Catalog | null) {
  if (previous && previous.owner === next.owner && previous.scope === next.scope)
    sources.set(next, catalogSource(previous));
  return next;
}

const encoder = new TextEncoder();
async function digest(bytes: Uint8Array<ArrayBuffer>) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}
const idle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
function validScope(scope: unknown) {
  return scope === undefined || (Number.isSafeInteger(scope) && Number(scope) >= 0);
}

export async function encodeCatalog(snapshot: Catalog, current: () => boolean = () => true) {
  const { owner, scope, revision } = snapshot;
  if (!owner || !revision || revision.length > 64 || !validScope(scope)) return null;
  const previous = catalogSource(snapshot).saved;
  const existing = new Set(previous?.pages.map((page) => page.descriptor.hash));
  const writes: StoredPage[] = [];
  const pages: LayoutPage[] = [];
  let total = 0;
  let started = performance.now();
  function keep(page: LayoutPage) {
    total += page.descriptor.bytes;
    pages.push(page);
    if (total > catalogLimit || pages.length > maxPages) throw Error('Catalog capacity exceeded');
  }
  async function add(kind: Page['kind'], rows: readonly Item[]): Promise<void> {
    if (!current()) throw new DOMException('Stale catalog', 'AbortError');
    if (performance.now() - started > 10) {
      await idle();
      started = performance.now();
    }
    // Revalidate and strip all UI state before sending anything to IndexedDB.
    const data = JSON.stringify(
      kind === 'files' ? rows.map(validateFileDto) : rows.map(validateFolderDto),
    );
    const bytes = encoder.encode(data);
    if (bytes.length > pageLimit) {
      if (rows.length < 2) throw Error('Catalog record too large');
      const mid = Math.floor(rows.length / 2);
      await add(kind, rows.slice(0, mid));
      return add(kind, rows.slice(mid));
    }
    const hash = await digest(bytes);
    keep({ descriptor: { hash, kind, bytes: bytes.length, count: rows.length }, rows });
    if (!existing.has(hash)) writes.push({ hash, data });
  }

  for (const kind of ['folders', 'files'] as const) {
    const rows = snapshot[kind];
    const old = previous?.pages.filter((p) => p.descriptor.kind === kind) ?? [];
    let cursor = 0;
    // applyDelta preserves survivor order. Deleting the first row should
    // rewrite one page, not move every following record to another page.
    for (const page of old) {
      const start = cursor;
      let same = true;
      for (const row of page.rows) {
        if (row !== rows[cursor]) same = false;
        if (row.id === rows[cursor]?.id) ++cursor;
      }
      if (page === old.at(-1) && cursor < rows.length && cursor - start < pageLength) {
        cursor = start;
        break;
      }
      if (same) keep(page);
      else if (start < cursor) await add(kind, rows.slice(start, cursor));
    }
    for (; cursor < rows.length; cursor += pageLength)
      await add(kind, rows.slice(cursor, cursor + pageLength));
  }
  const data = JSON.stringify({
    owner,
    scope,
    revision,
    pages: pages.map((page) => page.descriptor),
  });
  const bytes = encoder.encode(data);
  if (!current() || bytes.length > pageLimit || total + bytes.length > catalogLimit) return null;
  const head: StoredHeader = {
    data,
    bytes: total + bytes.length,
    hash: await digest(bytes),
    accessed: Date.now(),
  };
  return { layout: { head, pages }, writes };
}

export async function decodeCatalog(
  owner: string,
  head: StoredHeader,
  records: StoredPage[],
  scope?: number,
  current: () => boolean = () => true,
): Promise<Catalog | null> {
  if (
    !head ||
    typeof head.data !== 'string' ||
    head.data.length > pageLimit ||
    !Number.isSafeInteger(head.bytes) ||
    head.bytes > catalogLimit ||
    records.length > maxPages
  )
    return null;
  const bytes = encoder.encode(head.data);
  if (bytes.length > pageLimit || (await digest(bytes)) !== head.hash) return null;
  let total = bytes.length;
  const saved = JSON.parse(head.data) as {
    owner: string;
    scope?: number;
    revision: string;
    pages: Page[];
  };
  if (
    !saved ||
    saved.owner !== owner ||
    !validScope(saved.scope) ||
    saved.scope !== scope ||
    typeof saved.revision !== 'string' ||
    !saved.revision ||
    saved.revision.length > 64 ||
    !Array.isArray(saved.pages) ||
    // Firefox may leave unattached pages after QuotaExceededError. Only
    // pages named and authenticated by the committed manifest can be used.
    saved.pages.length > records.length
  )
    return null;
  const snapshot: Catalog = {
    owner,
    ...(scope === undefined ? {} : { scope }),
    revision: saved.revision,
    files: [],
    folders: [],
  };
  const pages: LayoutPage[] = [];
  const seen = { files: new Set<number>(), folders: new Set<number>() };
  const byHash = new Map(records.map((row) => [row.hash, row.data]));
  if (byHash.size !== records.length) return null;
  for (const descriptor of saved.pages) {
    if (!current() || !descriptor) return null;
    const { kind, count, hash } = descriptor;
    const data = byHash.get(hash);
    if (
      (kind !== 'files' && kind !== 'folders') ||
      !Number.isSafeInteger(count) ||
      count <= 0 ||
      count > pageLength ||
      typeof data !== 'string' ||
      data.length > pageLimit
    )
      return null;
    byHash.delete(hash);
    const buffer = encoder.encode(data);
    total += buffer.length;
    if (
      total > head.bytes ||
      buffer.length > pageLimit ||
      buffer.length !== descriptor.bytes ||
      (await digest(buffer)) !== hash
    )
      return null;
    const raw: unknown = JSON.parse(data);
    if (!Array.isArray(raw) || raw.length !== count) return null;
    const rows: Item[] = [];
    for (const item of raw) {
      const dto = kind === 'files' ? validateFileDto(item) : validateFolderDto(item);
      if (seen[kind].has(dto.id)) return null;
      seen[kind].add(dto.id);
      rows.push(dto);
      if ('folder_id' in dto) snapshot.files.push(dto);
      else snapshot.folders.push(dto);
    }
    pages.push({ descriptor, rows });
  }
  if (total !== head.bytes || !current()) return null;
  catalogSource(snapshot).saved = { head, pages };
  return snapshot;
}
