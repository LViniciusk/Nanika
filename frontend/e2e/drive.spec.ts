import { test, expect } from '@playwright/test';
import { runFixture, generateE2ECredentials } from './support/fixture-runner';

test.describe('Vue R3a Drive Explorer — File & Folder Navigation', () => {
  const tokenFor = (payload: Record<string, unknown>) => {
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `header.${encoded}.signature`;
  };

  test('traps keyboard focus and marks background inert in overlays', async ({ page }) => {
    let isInitialized = false;
    const folders: Array<{ id: number; parent_id: number | null; encrypted_name: string }> = [];
    const files: Array<{
      id: number;
      folder_id: number | null;
      encrypted_name: string;
      size_bytes: number;
      encrypted_fdk: string;
      is_hidden: boolean;
      storage_provider: string;
      external_storage_id: number | null;
    }> = [];
    let nextFolderId = 100;

    const getJwt = () =>
      tokenFor({
        user_id: '42',
        jti: 'jti-drive-1',
        email: 'drive-user@nanika.test',
        name: 'Drive User',
        picture: '',
        is_vault_initialized: isInitialized,
      });

    await page.route('**/backend/**', (route) => route.fulfill({ status: 501, json: {} }));

    // Session restore
    await page.route('**/api/auth/refresh', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ token: getJwt() }),
      });
    });

    // Tree route
    await page.route('**/tree*', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          folders,
          files,
          has_more: false,
        }),
      });
    });

    await page.route('**/users/me/quota', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          used_bytes: 0,
          max_bytes: 10 * 1024 * 1024 * 1024,
          gdrive_used_bytes: 0,
          gdrive_max_bytes: 0,
        }),
      });
    });

    await page.route('**/api/storage/targets', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ targets: [] }),
      });
    });

    await page.route('**/folders/pinned', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ folders: [] }),
      });
    });

    await page.route('**/sessions', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ sessions: [] }),
      });
    });

    // Create folder route
    await page.route('**/folders', (route) => {
      const data = route.request().postDataJSON() as {
        encrypted_name: string;
        name_hash: string;
        parent_id: number | null;
      };
      const id = ++nextFolderId;
      folders.push({
        id,
        parent_id: data.parent_id,
        encrypted_name: data.encrypted_name,
      });
      route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ id, message: 'Pasta criada' }),
      });
    });

    // Start on /drive/home (mocked as unlocked or initialize)
    let currentVerification = '';
    await page.route('**/api/vault/verification', (route) => {
      if (!isInitialized) {
        route.fulfill({ status: 404, body: JSON.stringify({ error: 'Vault not found' }) });
      } else {
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ vault_verification: currentVerification }),
        });
      }
    });
    await page.route('**/api/vault/init', (route) => {
      const data = route.request().postDataJSON() as { vault_verification: string };
      currentVerification = data.vault_verification;
      isInitialized = true;
      route.fulfill({ status: 204 });
    });

    await page.goto('/drive/setup');
    const phrase = 'SecurityPhrase2026!';
    await page.locator('#phrase').fill(phrase);
    await page.locator('#confirmPhrase').fill(phrase);
    await page.locator('#setup-submit-btn').click();

    await expect(page).toHaveURL(/\/drive\/home/);

    await page.locator('.command-btn.primary').click();
    await page.locator('.dialog-input').fill('Documentos');
    await page.locator('.dialog-card .confirm-btn').click();

    const folderEntry = page.locator('.grid-card').filter({ hasText: 'Documentos' });
    await expect(folderEntry).toBeVisible();

    const search = page.locator('[data-explorer-search]');
    await search.focus();
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    await expect(palette.getByRole('textbox')).toBeFocused();
    for (let step = 0; step < 15; step += 1) {
      await page.keyboard.press('Tab');
      await expect(palette.locator(':focus')).toHaveCount(1);
    }
    await page.keyboard.press('Escape');
    await expect(search).toBeFocused();

    await folderEntry.click({ button: 'right' });
    await page
      .locator('.action-menu')
      .getByRole('button', { name: /Mover para pasta/ })
      .click();
    const move = page.getByRole('dialog', { name: 'Mover para...' });
    await expect(move.getByRole('button', { name: 'Fechar' })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(move.getByRole('button', { name: 'Cancelar' })).toBeFocused();
    await expect(page.locator('.default-shell')).toHaveAttribute('inert', '');
    await page.keyboard.press('Escape');
    await expect(folderEntry).toBeFocused();
  });

  test('Real Crow backend fixture: full folder creation, tree persistence, reload, lock and cleanup', async ({
    page,
  }) => {
    test.skip(
      !process.env.NANIKA_E2E_FIXTURE,
      'Skipping real Crow backend test when NANIKA_E2E_FIXTURE is not set',
    );

    const credentials = generateE2ECredentials();
    const phrase = 'SecurityPhraseDrive2026!';

    await runFixture('provision', {
      username: credentials.username,
      email: credentials.email,
      password: credentials.password,
    });

    try {
      // 1. Login
      await page.goto('/login');
      await page.getByPlaceholder('E-mail ou Usuário').fill(credentials.username);
      await page.getByPlaceholder('Senha').fill(credentials.password);
      await page.getByRole('button', { name: 'Fazer Login' }).click();

      // 2. Initialize vault
      await expect(page).toHaveURL(/\/drive\/setup/);
      await page.locator('#phrase').fill(phrase);
      await page.locator('#confirmPhrase').fill(phrase);
      await page.locator('#setup-submit-btn').click();

      // 3. Unlocked state on /drive/home
      await expect(page).toHaveURL(/\/drive\/home/);
      await expect(page.locator('.default-shell')).toBeVisible();
      await expect(page.locator('[aria-label="Trancar Drive"]')).toBeVisible();

      // 4. Create root folder "Documentos"
      await page.locator('.command-btn.primary').click();
      await expect(page.locator('.dialog-card')).toBeVisible();
      await page.locator('.dialog-input').fill('Documentos');
      await page.locator('.dialog-card .confirm-btn').click();

      const docFolder = page.locator('.grid-card').filter({ hasText: 'Documentos' });
      await expect(docFolder).toBeVisible();

      // 5. Navigate into "Documentos"
      await docFolder.dblclick();
      await expect(page.locator('.address-bar')).toContainText('Documentos');

      // 6. Create subfolder "Projetos" inside "Documentos"
      await page.locator('.command-btn.primary').click();
      await page.locator('.dialog-input').fill('Projetos');
      await page.locator('.dialog-card .confirm-btn').click();

      const projFolder = page.locator('.grid-card').filter({ hasText: 'Projetos' });
      await expect(projFolder).toBeVisible();

      // 7. Navigate to root via the address bar
      await page.locator('.address-root').click();
      await expect(docFolder).toBeVisible();

      // 8. F5 Reload
      await page.reload();
      await expect(page).toHaveURL(/\/drive\/home/);
      await expect(page.locator('[aria-label="Desbloquear"]')).toBeVisible();
      await expect(page.locator('text=Documentos')).toHaveCount(0);
      await expect(page.locator('text=Projetos')).toHaveCount(0);

      // 9. Unlock again
      await page.locator('[aria-label="Desbloquear"]').click();
      await page.locator('#phrase').fill(phrase);
      await page.locator('.unlock-btn').click();
      await expect(page.locator('[aria-label="Trancar Drive"]')).toBeVisible();

      // 10. Confirm persistence and decrypted names
      await expect(page.locator('.grid-card').filter({ hasText: 'Documentos' })).toBeVisible();

      // 11. Lock again
      await page.locator('[aria-label="Trancar Drive"]').click();
      await expect(page.locator('[aria-label="Desbloquear"]')).toBeVisible();
      await expect(page.locator('text=Documentos')).toHaveCount(0);

      // 12. Logout
      await page.locator('.avatar-btn').click();
      await page.locator('.profile-logout-btn').click();
      await expect(page).toHaveURL(/\/login/);
    } finally {
      await runFixture('cleanup', { username: credentials.username });
    }
  });
});
