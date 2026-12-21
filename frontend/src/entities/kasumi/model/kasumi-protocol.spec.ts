import { describe, expect, it } from 'vitest';
import type { KasumiApi, KasumiVaultRecord } from '@/entities/kasumi/api/kasumi-api';
import fixture from './__fixtures__/kasumi-v0.3.0-vault.json';
import { createKasumiVaultSession } from './kasumi-vault-state';
import { KASUMI_CHUNK_SIZE, KASUMI_FIRST_BLOCK_MAX_WIRE_SIZE } from './types';

describe('Kasumi protocol interoperability', () => {
  it('unlocks and reads the objects written by Kasumi 0.3.0', async () => {
    const objects = new Map(
      Object.entries(fixture.objects).map(([path, encoded]) => [
        path,
        Uint8Array.from(atob(encoded), (byte) => byte.charCodeAt(0)),
      ]),
    );
    function readObject(path: string): Uint8Array {
      const bytes = objects.get(path);
      if (!bytes) throw new Error(`Remote object missing: ${path}`);
      return bytes.slice();
    }

    const vault: KasumiVaultRecord = {
      id: 1,
      name: 'Kasumi 0.3.0',
      root_folder_id: 'interop-fixture',
      created_at: '2026-12-04T00:00:00Z',
    };
    const api: KasumiApi = {
      getConfig: async () => ({ enabled: true, configured: true, service_account_email: '' }),
      listVaults: async () => [vault],
      linkVault: async () => vault,
      deleteVault: async () => undefined,
      warmObjects: async () => undefined,
      listObjects: async (_vaultId, prefix = '') =>
        [...objects].flatMap(([path, bytes]) => {
          const name = path.slice(prefix.length);
          if (!path.startsWith(prefix) || name.includes('/')) return [];
          return [{ name, path, size_bytes: bytes.length, is_folder: false }];
        }),
      fetchObjectBytes: async (_vaultId, path) => readObject(path),
      fetchObjectPrefix: async (_vaultId, path) =>
        readObject(path).slice(0, KASUMI_FIRST_BLOCK_MAX_WIRE_SIZE),
    };
    const session = createKasumiVaultSession({ api, useWorkerKdf: false });

    try {
      await session.unlockWithPassword(
        vault,
        'frase do fixture Kasumi 0.3.0',
        'salt do fixture Kasumi 0.3.0',
      );
      expect(session.unlocked.value).toBe(true);
      expect(
        Object.fromEntries(
          session.allEntries.value.map(({ path, storageKind }) => [path, storageKind]),
        ),
      ).toEqual({
        'chunked.bin': 'chunked',
        documentos: 'dir',
        'documentos/packed.txt': 'packed',
        'loose.bin': 'loose',
      });
      function rowAt(path: string) {
        const entry = session.allEntries.value.find((item) => item.path === path);
        if (!entry) throw new Error(`Missing vault entry: ${path}`);
        return entry.row;
      }

      const packed = await session.readFileBytes(rowAt('documentos/packed.txt'));
      expect(new TextDecoder().decode(packed)).toBe('Kasumi 0.3.0 - pacote autenticado.\n');

      const loose = await session.readFileBytes(rowAt('loose.bin'));
      expect(loose.byteLength).toBe(KASUMI_CHUNK_SIZE + 32);
      expect(loose.every((byte) => byte === 0x5a)).toBe(true);
      const preview = await session.readVideoPrefix(
        rowAt('loose.bin'),
        new AbortController().signal,
      );
      expect(preview.byteLength).toBe(KASUMI_CHUNK_SIZE);
      expect(preview.every((byte) => byte === 0x5a)).toBe(true);

      const chunked = await session.readFileBytes(rowAt('chunked.bin'));
      expect(chunked.byteLength).toBe(8 * KASUMI_CHUNK_SIZE + 32);
      const midpoint = chunked.byteLength / 2;
      expect(chunked.subarray(0, midpoint).every((byte) => byte === 0x30)).toBe(true);
      expect(chunked.subarray(midpoint).every((byte) => byte === 0x31)).toBe(true);
    } finally {
      session.lock();
    }
  });
});
