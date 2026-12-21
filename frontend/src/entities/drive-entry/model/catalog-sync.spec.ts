import { describe, it, expect } from 'vitest';
import { applyDelta, type Catalog } from './catalog-sync';
import { decodeCatalog, encodeCatalog, catalogSource } from './catalog-pages';

const snapshot: Catalog = {
  owner: 'account-1',
  revision: 'old',
  folders: [{ id: 1, parent_id: null, encrypted_name: 'cipher' }],
  files: [
    {
      id: 2,
      folder_id: 1,
      encrypted_name: 'cipher-file',
      encrypted_fdk: 'wrapped',
      size_bytes: 123,
      external_storage_id: null,
      is_hidden: false,
      has_active_public_share: true,
      storage_provider: 'local',
    },
  ],
};

describe('Drive catalog persistence', () => {
  it('round trips wire fields only and rejects corrupt and cross-account copies', async () => {
    const row = await encodeCatalog({
      ...snapshot,
      files: snapshot.files.map((file) => ({ ...file, decryptedName: 'secret.jpg' })),
    });
    expect(JSON.stringify(row?.writes)).not.toContain('secret.jpg');
    expect(await decodeCatalog(snapshot.owner, row!.layout.head, row!.writes)).toEqual(snapshot);
    expect(await decodeCatalog('account-2', row!.layout.head, row!.writes)).toBeNull();
    expect(
      await decodeCatalog(
        snapshot.owner,
        row!.layout.head,
        row!.writes.map((page) => ({ ...page, data: page.data.replace('123', '124') })),
      ),
    ).toBeNull();
  });
  it('ignores uncommitted extra pages without admitting a missing or damaged committed page', async () => {
    const committed = (await encodeCatalog(snapshot))!;
    const pending = (await encodeCatalog({
      ...snapshot,
      files: [],
      folders: [{ ...snapshot.folders[0]!, encrypted_name: 'changed' }],
    }))!;
    const head = committed.layout.head;
    const mixed = [...committed.writes, ...pending.writes];
    expect(await decodeCatalog(snapshot.owner, head, mixed)).toEqual(snapshot);
    expect(await decodeCatalog(snapshot.owner, head, mixed.slice(1))).toBeNull();
    expect(
      await decodeCatalog(snapshot.owner, head, [{ ...mixed[0]!, data: '[]' }, ...mixed.slice(1)]),
    ).toBeNull();
    expect(await decodeCatalog(snapshot.owner, head, [...mixed, mixed[0]!])).toBeNull();
  });

  it('rejects records outside the ID set and conflicting cache IDs', async () => {
    expect(() =>
      applyDelta(snapshot, { ...snapshot, delta: { folders: [], files: [] }, has_more: false }),
    ).toThrow(/unexpected item/);
    const row = await encodeCatalog({ ...snapshot, files: [...snapshot.files, ...snapshot.files] });
    expect(await decodeCatalog(snapshot.owner, row!.layout.head, row!.writes)).toBeNull();
  });

  it('changes only the affected page on replace, deletion and append', async () => {
    const first = {
      ...snapshot,
      files: Array.from({ length: 1300 }, (_, i) => ({ ...snapshot.files[0]!, id: i + 1 })),
    };
    const base = await encodeCatalog(first);
    expect(base!.writes).toHaveLength(4);
    catalogSource(first).saved = base!.layout;
    for (const next of [
      [],
      [{ ...first.files[0]!, size_bytes: 1 }],
      [{ ...first.files[0]!, id: 1301 }],
    ]) {
      const delta = applyDelta(first, {
        revision: 'second',
        has_more: false,
        delta: { files: [next[0]?.id ?? 1], folders: [] },
        files: next,
        folders: [],
      });
      const changes = await encodeCatalog(delta);
      expect(changes!.writes).toHaveLength(1);
      const present = new Set(changes!.layout.pages.map((p) => p.descriptor.hash));
      const merged = [...base!.writes.filter((p) => present.has(p.hash)), ...changes!.writes];
      expect(await decodeCatalog(snapshot.owner, changes!.layout.head, merged)).toEqual(delta);
    }
  });
  it('rejects missing pages, modified manifests, incorrect scopes and invalid generations', async () => {
    const row = await encodeCatalog({ ...snapshot, scope: 7 });
    expect(await decodeCatalog(snapshot.owner, row!.layout.head, row!.writes)).toBeNull();
    expect(
      await decodeCatalog(snapshot.owner, row!.layout.head, row!.writes.slice(1), 7),
    ).toBeNull();
    expect(
      await decodeCatalog(snapshot.owner, { ...row!.layout.head, hash: 'bad' }, row!.writes, 7),
    ).toBeNull();
    expect(
      await decodeCatalog(snapshot.owner, row!.layout.head, row!.writes, 7, () => false),
    ).toBeNull();
  });
});
