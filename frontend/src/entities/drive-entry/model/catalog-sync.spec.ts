import { describe, it, expect } from 'vitest';
import { applyDelta, decodeCatalog, encodeCatalog, type Catalog } from './catalog-sync';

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
    expect(row?.data).not.toContain('secret.jpg');
    expect(await decodeCatalog(snapshot.owner, row)).toEqual(snapshot);
    expect(await decodeCatalog('account-2', row)).toBeNull();
    expect(
      await decodeCatalog(snapshot.owner, { ...row, data: row!.data.replace('123', '124') }),
    ).toBeNull();
  });
  it('rejects records outside the ID set and conflicting cache IDs', async () => {
    expect(() =>
      applyDelta(snapshot, { ...snapshot, delta: { folders: [], files: [] }, has_more: false }),
    ).toThrow(/unexpected item/);
    expect(
      await decodeCatalog(
        snapshot.owner,
        await encodeCatalog({ ...snapshot, files: [...snapshot.files, ...snapshot.files] }),
      ),
    ).toBeNull();
  });
});
