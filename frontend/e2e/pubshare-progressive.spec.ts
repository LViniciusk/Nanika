import { test, expect } from '@playwright/test';

test('deep Pubshare folder is usable before session restore and the rest of the catalog', async ({
  page,
}) => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const folder = {
    id: 71,
    parent_id: null,
    is_folder: true,
    name: 'Alvo',
    public_id: 'test-target',
    size_bytes: 0,
    mime_type: 'inode/directory',
  };
  const first = {
    id: 9001,
    parent_id: 71,
    is_folder: false,
    name: 'Primeiro.txt',
    public_id: 'first',
    size_bytes: 100,
    mime_type: 'text/plain',
  };
  const requested: string[] = [];
  await page.route('**/backend/**', async (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname.endsWith('/api/config'))
      return route.fulfill({
        json: {
          client_id: null,
          upload_origin: 'https://uploads.example.test',
          pubshare_enabled: true,
        },
      });
    if (pathname.endsWith('/api/auth/refresh')) {
      await pending;
      return route.fulfill({ status: 401, json: {} });
    }
    if (pathname.endsWith('/pubshare/config'))
      return route.fulfill({
        json: { enabled: true, capacity_bytes: 5000, used_bytes: 100, is_admin: false },
      });
    if (pathname.endsWith('/pubshare/public/test-target')) return route.fulfill({ json: folder });
    if (pathname.endsWith('/pubshare/items')) {
      requested.push(searchParams.get('parent_id') ?? '');
      return route.fulfill({
        json: { items: [first], breadcrumbs: [folder], has_more: false, has_other_folders: true },
      });
    }
    if (pathname.endsWith('/pubshare/tree')) {
      await pending;
      return route.fulfill({ json: { items: [folder], has_more: false } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  try {
    await page.goto('/pubshare/folder/test-target');
    const card = page.locator('[data-item-key="file-9001"]');
    await expect(card).toBeVisible();
    expect(requested).toEqual(['71']);
    await expect(page.getByText('Carregando outras pastas…')).toBeVisible();
    await card.click();
    release();
    await expect(page.locator('.catalog-progress')).toHaveCount(0);
    await expect(card).toHaveAttribute('aria-pressed', 'true');
    await expect(page).toHaveURL(/\/pubshare\/folder\/test-target$/);
  } finally {
    release();
  }
});
