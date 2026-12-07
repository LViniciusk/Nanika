import { test, expect, type APIRequestContext } from '@playwright/test';
import { runFixture, generateE2ECredentials } from './support/fixture-runner';

test.describe('Vue R2.1 Authentication & Session — Real Backend Integration', () => {
  const isRealBackendE2E = process.env.NANIKA_E2E_FIXTURE === '1';

  // eslint-disable-next-line no-empty-pattern
  test.beforeEach(({}, testInfo) => {
    if (!isRealBackendE2E) {
      testInfo.skip(true, 'Cenário de integração real requer backend Crow e NANIKA_E2E_FIXTURE=1.');
    }
  });

  test('exercises full real backend lifecycle: login, HttpOnly jwt cookie, session refresh and server-side revocation on logout', async ({
    page,
    context,
    playwright,
  }) => {
    const credentials = generateE2ECredentials();
    await runFixture('provision', {
      username: credentials.username,
      email: credentials.email,
      password: credentials.password,
    });

    let preLogoutContext: APIRequestContext | null = null;
    let postLogoutContext: APIRequestContext | null = null;

    try {
      await page.goto('/login');
      await page.getByPlaceholder('E-mail ou Usuário').fill(credentials.username);
      await page.getByPlaceholder('Senha').fill(credentials.password);
      await page.getByRole('button', { name: 'Fazer Login' }).click();

      await expect(page).toHaveURL(/\/drive\/(home|setup)/);
      await expect(page.locator('.default-shell, .setup-card')).toBeVisible();
      if (page.url().endsWith('/drive/setup')) {
        const phrase = 'E2E-Logout-Phrase-2026!';
        await page.locator('#phrase').fill(phrase);
        await page.locator('#confirmPhrase').fill(phrase);
        await page.locator('#setup-submit-btn').click();
        await expect(page).toHaveURL(/\/drive\/home/);
      }

      const cookies = await context.cookies();
      const jwtCookie = cookies.find((c) => c.name === 'jwt');
      expect(jwtCookie).toBeDefined();
      expect(jwtCookie?.httpOnly).toBe(true);
      expect(jwtCookie?.path).toBe('/');
      expect(['Lax', 'Strict']).toContain(jwtCookie?.sameSite);
      expect(jwtCookie?.value.length).toBeGreaterThan(0);

      const originalCookieHeader = `jwt=${jwtCookie!.value}`;
      const backendOrigin = process.env.NANIKA_E2E_BACKEND_URL || 'http://127.0.0.1:8080';

      preLogoutContext = await playwright.request.newContext({
        baseURL: backendOrigin,
        extraHTTPHeaders: {
          Cookie: originalCookieHeader,
        },
      });
      const preLogoutResponse = await preLogoutContext.get('/api/auth/refresh');
      expect(preLogoutResponse.status()).toBe(200);

      await page.reload();
      await expect(page).toHaveURL(/\/drive\/(home|setup)/);
      await expect(page.locator('.default-shell, .setup-card')).toBeVisible();

      await page.locator('.avatar-btn').click();
      await page.getByRole('button', { name: 'Sair da conta' }).click();
      await expect(page).toHaveURL(/\/login/);
      await expect(page.getByPlaceholder('E-mail ou Usuário')).toBeVisible();

      postLogoutContext = await playwright.request.newContext({
        baseURL: backendOrigin,
        extraHTTPHeaders: {
          Cookie: originalCookieHeader,
        },
      });
      const postLogoutResponse = await postLogoutContext.get('/api/auth/refresh');
      expect(postLogoutResponse.status()).toBe(401);

      await page.reload();
      await expect(page).toHaveURL(/\/login/);
      await expect(page.getByPlaceholder('E-mail ou Usuário')).toBeVisible();
    } finally {
      if (preLogoutContext) {
        await preLogoutContext.dispose().catch(() => {});
      }
      if (postLogoutContext) {
        await postLogoutContext.dispose().catch(() => {});
      }
      await runFixture('cleanup', { username: credentials.username });
    }
  });
});
