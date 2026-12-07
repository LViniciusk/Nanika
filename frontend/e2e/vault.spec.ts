import { test, expect } from '@playwright/test';
import { runFixture, generateE2ECredentials } from './support/fixture-runner';

test.describe('Vue R2.2b Cryptographic Vault Lifecycle — Real Backend Integration', () => {
  const isRealBackendE2E = process.env.NANIKA_E2E_FIXTURE === '1';

  // eslint-disable-next-line no-empty-pattern
  test.beforeEach(({}, testInfo) => {
    if (!isRealBackendE2E) {
      testInfo.skip(
        true,
        'Cenário de integração real do cofre requer backend Crow e NANIKA_E2E_FIXTURE=1.',
      );
    }
  });

  test('full real Crow lifecycle: login, create vault, lock, unlock, rotate phrase, verify CAS, F5 reload, unlock with new phrase, and logout', async ({
    page,
  }) => {
    const credentials = generateE2ECredentials();
    await runFixture('provision', {
      username: credentials.username,
      email: credentials.email,
      password: credentials.password,
    });

    const initialPhrase = 'InitialVaultHorseBattery2026!';
    const rotatedPhrase = 'RotatedVaultHorseBattery2026!';

    try {
      await page.goto('/login');
      await page.getByPlaceholder('E-mail ou Usuário').fill(credentials.username);
      await page.getByPlaceholder('Senha').fill(credentials.password);
      await page.getByRole('button', { name: 'Fazer Login' }).click();

      await expect(page).toHaveURL(/\/drive\/setup/);
      await expect(page.getByRole('heading', { name: 'Configurar Drive' })).toBeVisible();

      await page.locator('#phrase').fill(initialPhrase);
      await page.locator('#confirmPhrase').fill(initialPhrase);
      await page.locator('#setup-submit-btn').click();

      await expect(page).toHaveURL(/\/drive\/home/);
      await expect(page.locator('[aria-label="Trancar Drive"]')).toBeVisible();

      await page.locator('[aria-label="Trancar Drive"]').click();
      await expect(page.locator('[aria-label="Desbloquear"]')).toBeVisible();

      await page.locator('[aria-label="Desbloquear"]').click();
      await page.locator('#phrase').fill(initialPhrase);
      await page.locator('.unlock-btn').click();
      await expect(page.locator('[aria-label="Trancar Drive"]')).toBeVisible();

      await page.locator('.avatar-btn').click();
      await page.locator('.profile-manage-account-btn').click();
      await expect(page.locator('.settings-modal')).toBeVisible();
      await page.locator('#old-phrase').fill(initialPhrase);
      await page.locator('#new-phrase').fill(rotatedPhrase);
      await page.locator('#confirm-new-phrase').fill(rotatedPhrase);
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#change-phrase-submit-btn').click(),
      ]);
      expect(download.suggestedFilename()).toBe('nanika-recovery.txt');

      await expect(page.locator('.phrase-success')).toContainText(
        'Frase de segurança alterada com sucesso!',
      );

      await page.locator('.close-btn').click();

      await page.locator('[aria-label="Trancar Drive"]').click();
      await expect(page.locator('[aria-label="Desbloquear"]')).toBeVisible();

      await page.locator('[aria-label="Desbloquear"]').click();
      await page.locator('#phrase').fill(initialPhrase);
      await page.locator('.unlock-btn').click();
      await expect(page.locator('.error-msg')).toContainText('Frase de segurança incorreta.');

      await page.locator('#phrase').fill(rotatedPhrase);
      await page.locator('.unlock-btn').click();
      await expect(page.locator('[aria-label="Trancar Drive"]')).toBeVisible();

      await page.reload();
      await expect(page).toHaveURL(/\/drive\/home/);
      await expect(page.locator('[aria-label="Desbloquear"]')).toBeVisible();

      await page.locator('[aria-label="Desbloquear"]').click();
      await page.locator('#phrase').fill(rotatedPhrase);
      await page.locator('.unlock-btn').click();
      await expect(page.locator('[aria-label="Trancar Drive"]')).toBeVisible();

      await page.locator('.avatar-btn').click();
      await page.locator('.profile-logout-btn').click();
      await expect(page).toHaveURL(/\/login/);
      await expect(page.getByPlaceholder('E-mail ou Usuário')).toBeVisible();
    } finally {
      await runFixture('cleanup', { username: credentials.username });
    }
  });
});
