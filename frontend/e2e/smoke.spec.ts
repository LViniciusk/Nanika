import { test, expect } from '@playwright/test';

test.describe('Vue R2.1 Foundation — Smoke Tests', () => {
  test('initializes without JavaScript errors and redirects / to /login', async ({ page }) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (err) => pageErrors.push(err));

    await page.goto('/');

    expect(pageErrors).toHaveLength(0);
    await expect(page).toHaveURL(/\/login/);
    await expect(page.locator('.auth-title')).toContainText('Faça seu login.');
  });

  test('supports full page reload of SPA route without 404', async ({ page }) => {
    await page.goto('/login');
    await expect(page.locator('.auth-title')).toContainText('Faça seu login.');

    await page.reload();
    await expect(page.locator('.auth-title')).toContainText('Faça seu login.');
    await expect(page).toHaveURL(/\/login/);
  });

  test('renders the viewer and Explorer symbols as glyphs in the local font', async ({ page }) => {
    await page.goto('/login');
    const symbols = [
      'add_link',
      'delete_sweep',
      'draft',
      'folder_zip',
      'forward_5',
      'keyboard_arrow_down',
      'keyboard_arrow_up',
      'replay_5',
      'rotate_right',
      'skip_next',
      'skip_previous',
      'swap_horiz',
      'sync',
      'zoom_in',
      'zoom_out',
    ];
    const widths = await page.evaluate(async (names) => {
      const font = '24px "Material Symbols Outlined"';
      await document.fonts.load(font, names.join(' '));
      const context = document.createElement('canvas').getContext('2d');
      if (!context) throw new Error('Canvas unavailable');
      context.font = font;
      return Object.fromEntries(names.map((name) => [name, context.measureText(name).width]));
    }, symbols);
    expect(widths).toEqual(Object.fromEntries(symbols.map((name) => [name, 24])));
  });

  test('can submit a public-link password by pointer at 320 by 240', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 240 });
    await page.route('**/backend/share/viewportFixture', async (route) => {
      await route.fulfill({
        status: 401,
        json: {
          code:
            route.request().headers()['x-share-password-utf8'] ===
            Buffer.from('senha-teste').toString('base64url')
              ? 'SHARE_PASSWORD_INVALID'
              : 'SHARE_PASSWORD_REQUIRED',
        },
      });
    });
    const key = Buffer.alloc(32, 7).toString('base64url');
    await page.goto(`/share/viewportFixture#${key}`);
    await page.getByLabel('Senha do link').fill('senha-teste');
    const submit = page.getByRole('button', { name: 'Acessar' });
    await page.mouse.move(160, 180);
    await page.mouse.wheel(0, 250);
    await expect(submit).toBeInViewport();
    await submit.click();
    await expect(page.getByRole('alert')).toHaveText('Senha incorreta.');
  });

  test('makes no unexpected network requests during initialization except expected session refresh', async ({
    page,
  }) => {
    const unexpectedRequests: string[] = [];

    page.on('request', (req) => {
      const url = req.url();
      // R2.1 bootstrap intentionally loads public runtime config (/api/config) and
      // attempts session restore via GET /api/auth/refresh. Allow exclusively these
      // expected endpoints, blocking all other unexpected backend/vault calls.
      const isExpectedBootstrap =
        req.method() === 'GET' &&
        (url.endsWith('/api/auth/refresh') ||
          url.includes('/api/auth/refresh') ||
          url.endsWith('/api/config') ||
          url.includes('/api/config'));

      if (isExpectedBootstrap) {
        return;
      }

      const isViteSource =
        url.includes('/src/') || url.includes('/@') || url.includes('node_modules');
      if (
        !isViteSource &&
        (url.includes('/backend') || url.includes('/api/vault') || url.includes('/api/'))
      ) {
        unexpectedRequests.push(`${req.method()} ${url}`);
      }
    });

    await page.goto('/');
    await page.waitForLoadState('networkidle');

    expect(unexpectedRequests).toHaveLength(0);
  });
});
