import { test, expect, type APIResponse } from '@playwright/test';
import { generateE2ECredentials, runFixture } from './support/fixture-runner';

async function json(responsePromise: Promise<APIResponse>, status = 200) {
  const response = await responsePromise;
  expect(response.status(), response.url()).toBe(status);
  return response.json();
}

test('Crow HTTP preserves the original restore destination and updates existing public links', async ({
  playwright,
}) => {
  test.skip(!process.env.NANIKA_E2E_FIXTURE, 'Requires the isolated Crow fixture');
  const baseURL = process.env.NANIKA_E2E_BACKEND_URL ?? 'http://127.0.0.1:8080';
  const credentials = generateE2ECredentials();
  const owner = await playwright.request.newContext({ baseURL });
  const visitor = await playwright.request.newContext({ baseURL });
  const content = Buffer.from('Nanika drive backend fixture');

  await runFixture('provision', { ...credentials });
  try {
    const login = await owner.post('/login', {
      data: { username: credentials.username, password: credentials.password },
    });
    expect(login.status()).toBe(200);
    const { token } = await login.json();
    const headers = { Authorization: `Bearer ${token}` };

    async function upload(
      folderId: number | null,
      name: string,
      nameHash: string,
    ): Promise<number> {
      const created = await json(
        owner.post('/files', {
          headers,
          data: {
            folder_id: folderId,
            encrypted_name: name,
            name_hash: nameHash,
            encrypted_fdk: 'wrapped-fixture-key',
            total_chunks: 1,
            size_bytes: content.length,
          },
        }),
        201,
      );
      const uploaded = await json(
        owner.post(`/files/${created.file_id}/chunks`, {
          headers: { ...headers, 'X-Chunk-Index': '0' },
          data: content,
        }),
      );
      expect(uploaded.status).toBe('completed');
      return created.file_id;
    }

    await test.step('a trashed file waits for its original folder', async () => {
      const { id: folderId } = await json(
        owner.post('/folders', {
          headers,
          data: { encrypted_name: 'folder-ciphertext', name_hash: 'a'.repeat(43) },
        }),
        201,
      );
      const fileId = await upload(folderId, 'file-ciphertext', 'b'.repeat(43));
      await json(owner.delete(`/files/${fileId}`, { headers }));
      await json(owner.delete(`/folders/${folderId}`, { headers }));

      const blocked = await json(
        owner.post(`/files/${fileId}/restore`, { headers, data: {} }),
        409,
      );
      expect(blocked).toMatchObject({ code: 'RESTORE_PARENT_UNAVAILABLE' });
      const trash = await json(owner.get('/trash', { headers }));
      expect(trash.files).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: fileId })]),
      );

      await json(owner.post(`/folders/${folderId}/restore`, { headers, data: {} }));
      await json(owner.post(`/files/${fileId}/restore`, { headers, data: {} }));
      const tree = await json(owner.get('/tree', { headers }));
      expect(tree.files).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: fileId, folder_id: folderId })]),
      );
      const restored = await owner.get(`/files/${fileId}/download`, { headers });
      expect(restored.status()).toBe(200);
      expect(await restored.body()).toEqual(content);
    });

    await test.step('the existing password-protected link shows the new name and keeps its limit', async () => {
      const fileId = await upload(null, 'private-name-old', 'c'.repeat(43));
      const password = 'share-password-fixture';
      const publicHeaders = {
        'X-Share-Password-UTF8': Buffer.from(password, 'utf8').toString('base64url'),
      };
      const { share_uuid: shareId } = await json(
        owner.post(`/files/${fileId}/share`, {
          headers,
          data: {
            encrypted_name_fdk: 'public-name-old',
            create_only: true,
            password,
            max_downloads: 2,
          },
        }),
      );
      const link = `/share/${shareId}`;
      const initial = await json(visitor.get(link, { headers: publicHeaders }));
      expect(initial).toMatchObject({ encrypted_name: 'public-name-old', downloads_remaining: 2 });

      await json(
        owner.put(`/files/${fileId}`, {
          headers,
          data: {
            encrypted_name: 'private-name-new',
            name_hash: 'd'.repeat(43),
            encrypted_name_fdk: 'public-name-new',
          },
        }),
      );
      expect((await visitor.get(link)).status()).toBe(401);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const metadata = await json(visitor.get(link, { headers: publicHeaders }));
        expect(metadata).toMatchObject({
          encrypted_name: 'public-name-new',
          downloads_remaining: 2,
        });
      }
      const downloaded = await visitor.get(`${link}/download`, {
        headers: { ...publicHeaders, 'X-Share-Download': '1' },
      });
      expect(downloaded.status()).toBe(200);
      expect(await downloaded.body()).toEqual(content);
      const remaining = await json(visitor.get(link, { headers: publicHeaders }));
      expect(remaining.downloads_remaining).toBe(1);
    });
  } finally {
    await owner.dispose();
    await visitor.dispose();
    await runFixture('cleanup', { username: credentials.username });
  }
});
