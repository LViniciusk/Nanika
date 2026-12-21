import {
  catalogLimit,
  catalogSource,
  decodeCatalog,
  encodeCatalog,
  type Catalog,
  type StoredHeader,
  type StoredPage,
} from './catalog-pages';

const storeName = 'accounts';
const maxSnapshots = 24;
const totalLimit = 2 * catalogLimit;
const headKey = (owner: string, scope?: number) => ['manifest', owner, scope ?? -1];
const pageKey = (owner: string, scope?: number) => ['pages', owner, scope ?? -1];
const prefix = (key: IDBValidKey[]) => IDBKeyRange.bound(key, [...key, []]);
type Header = StoredHeader & { owner: string; scope?: number };
type Reader = { head: Header; records: StoredPage[] };
type Encoded = NonNullable<Awaited<ReturnType<typeof encodeCatalog>>>;

function transaction<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore, done: (result: T) => void) => void,
  signal?: AbortSignal,
) {
  return new Promise<T>((resolve, reject) => {
    signal?.throwIfAborted();
    const request = indexedDB.open('nanika-drive-catalog', 1);
    let tx: IDBTransaction | undefined;
    let result: T;
    let expired = false;
    let timer = setTimeout(cancel, 350);
    function cleanup() {
      expired = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
    function cancel() {
      cleanup();
      try {
        tx?.abort();
      } catch {
        /* Already complete. */
      }
      reject(new Error('Catalog cache unavailable'));
    }
    signal?.addEventListener('abort', cancel, { once: true });
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onerror = request.onblocked = cancel;
    request.onsuccess = () => {
      const db = request.result;
      try {
        if (expired) return;
        clearTimeout(timer);
        timer = setTimeout(cancel, 8000);
        tx = db.transaction(storeName, mode);
        tx.onabort = () => {
          cleanup();
          reject(tx?.error ?? new Error('Cache transaction aborted'));
        };
        tx.oncomplete = () => {
          cleanup();
          resolve(result);
        };
        run(tx.objectStore(storeName), (value) => {
          result = value;
        });
      } catch {
        cancel();
      } finally {
        db.close();
      }
    };
  });
}

function drop(store: IDBObjectStore, owner: string, scope?: number) {
  store.delete(prefix(pageKey(owner, scope)));
  store.delete(headKey(owner, scope));
}

async function discard(owner: string, scope: number | undefined, head: StoredHeader) {
  await transaction<void>('readwrite', (store, done) => {
    const op = store.get(headKey(owner, scope));
    op.onsuccess = () => {
      // A different tab may have replaced the damaged snapshot meanwhile.
      if (op.result && op.result.hash === head.hash && op.result.data === head.data)
        drop(store, owner, scope);
      done();
    };
  });
}

export async function readCatalog(
  owner: string,
  scope?: number,
  signal?: AbortSignal,
): Promise<Catalog | null> {
  if (typeof indexedDB === 'undefined' || signal?.aborted) return null;
  try {
    const row = await transaction<Reader | null>(
      'readonly',
      (store, done) => {
        const op = store.get(headKey(owner, scope));
        op.onsuccess = () => {
          const head = op.result as Header | undefined;
          if (!head) return done(null);
          if (!Number.isSafeInteger(head.bytes) || head.bytes <= 0 || head.bytes > catalogLimit)
            return done({ head, records: [] });
          const pages = store.getAll(prefix(pageKey(owner, scope)), 4097);
          pages.onsuccess = () => done({ head, records: pages.result });
        };
      },
      signal,
    );
    if (!row || signal?.aborted) return null;
    const snapshot = await decodeCatalog(
      owner,
      row.head,
      row.records,
      scope,
      () => !signal?.aborted,
    ).catch(() => null);
    if (signal?.aborted) return null;
    if (!snapshot) {
      await discard(owner, scope, row.head);
      return null;
    }
    // Reading an old revision must never overwrite a newer manifest.
    void transaction<void>(
      'readwrite',
      (store, done) => {
        const key = headKey(owner, scope);
        const existing = store.get(key);
        existing.onsuccess = () => {
          if (existing.result?.hash === row.head.hash) {
            const pages = catalogSource(snapshot).saved!.pages;
            if (row.records.length > pages.length) {
              const active = new Set(pages.map((page) => page.descriptor.hash));
              const base = pageKey(owner, scope);
              for (const { hash } of row.records)
                if (typeof hash === 'string' && !active.has(hash)) store.delete([...base, hash]);
            }
            store.put({ ...row.head, accessed: Date.now() }, key);
          }
          done();
        };
      },
      signal,
    ).catch(() => undefined);
    return snapshot;
  } catch {
    return null;
  }
}

function prune(
  store: IDBObjectStore,
  all: Header[],
  owner: string,
  scope: number | undefined,
  bytes: number,
  force: boolean,
) {
  const others = all
    .filter(
      (head) =>
        head &&
        typeof head.owner === 'string' &&
        Number.isSafeInteger(head.bytes) &&
        (head.owner !== owner || head.scope !== scope),
    )
    .sort((a, b) => b.accessed - a.accessed);
  if (force) {
    const oldest = others.at(-1);
    if (!oldest) return false;
    drop(store, oldest.owner, oldest.scope);
    return true;
  }
  let used = bytes,
    slots = 1;
  for (const other of others) {
    if (slots >= maxSnapshots || used + other.bytes > totalLimit) {
      drop(store, other.owner, other.scope);
    } else {
      used += other.bytes;
      slots++;
    }
  }
  return false;
}

async function write(snapshot: Catalog, encoded: Encoded, current: () => boolean) {
  const { owner, scope } = snapshot;
  const { layout, writes } = encoded;
  const source = catalogSource(snapshot);
  const before = source.saved;
  const keep = new Set(layout.pages.map((page) => page.descriptor.hash));
  return transaction<boolean>('readwrite', (store, done) => {
    const key = headKey(owner, scope);
    const previous = store.get(key);
    previous.onsuccess = () => {
      if (!current()) return done(false);
      if (previous.result?.hash === layout.head.hash) return done(true);
      if (
        previous.result?.hash !== before?.head.hash ||
        Boolean(previous.result) !== Boolean(before)
      )
        return done(false);
      const accounts = store.getAll(prefix(['manifest']));
      accounts.onsuccess = () => {
        if (!current()) return done(false);
        prune(store, accounts.result, owner, scope, layout.head.bytes, false);
        const base = pageKey(owner, scope);
        if (!before) store.delete(prefix(base));
        // A full Firefox store can expose some puts after an aborted write.
        // Keep the old pages until every new page and its manifest succeeded.
        const publish = () => {
          if (!current()) return store.transaction.abort();
          store.put({ ...layout.head, owner, scope }, key).onsuccess = () => {
            for (const page of before?.pages ?? [])
              if (!keep.has(page.descriptor.hash)) store.delete([...base, page.descriptor.hash]);
            store.delete(owner);
            done(true);
          };
        };
        let remaining = writes.length;
        if (!remaining) return publish();
        for (const page of writes)
          store.put(page, [...base, page.hash]).onsuccess = () => {
            if (--remaining === 0) publish();
          };
      };
    };
  });
}

// Clean only pages unique to this attempt while the same manifest is current.
// Another tab may already have committed them. Retry only if an eviction helped.
function recoverQuota(snapshot: Catalog, encoded: Encoded, canEvict: () => boolean) {
  const { owner, scope } = snapshot;
  const before = catalogSource(snapshot).saved;
  return transaction<boolean>('readwrite', (store, done) => {
    const check = store.get(headKey(owner, scope));
    check.onsuccess = () => {
      if (check.result?.hash !== before?.head.hash) return done(false);
      const base = pageKey(owner, scope);
      for (const page of encoded.writes) store.delete([...base, page.hash]);
      if (!canEvict()) return done(false);
      const all = store.getAll(prefix(['manifest']));
      all.onsuccess = () =>
        done(canEvict() && prune(store, all.result, owner, scope, encoded.layout.head.bytes, true));
    };
  });
}

async function exceedsQuota(encoded: Encoded) {
  // Avoid filling an origin with a snapshot larger than its entire budget.
  // Estimates may be unavailable, stale or padded, so keep the write-time checks.
  if (encoded.writes.length < 2 || typeof window === 'undefined' || !navigator.storage?.estimate)
    return false;
  let timer: number | undefined;
  try {
    const budget = await Promise.race([
      navigator.storage.estimate(),
      new Promise<undefined>((resolve) => {
        timer = window.setTimeout(() => resolve(undefined), 250);
      }),
    ]);
    return budget?.quota !== undefined && encoded.layout.head.bytes > budget.quota;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function saveCatalog(snapshot: Catalog, current: () => boolean) {
  if (typeof indexedDB === 'undefined') return;
  const source = catalogSource(snapshot);
  const task = (async () => {
    await source.pending;
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!current()) return;
    const encoded = await encodeCatalog(snapshot, current);
    if (!encoded || !current() || (await exceedsQuota(encoded))) return;
    for (let attempt = 0; attempt < 2 && current(); ++attempt) {
      try {
        if (await write(snapshot, encoded, current)) source.saved = encoded.layout;
        return;
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError') return;
        if (!(await recoverQuota(snapshot, encoded, () => attempt === 0 && current()))) return;
      }
    }
  })().catch(() => {
    /* Storage is optional. A live catalog never depends on it. */
  });
  source.pending = task;
  await task;
  if (source.pending === task) source.pending = undefined;
}
