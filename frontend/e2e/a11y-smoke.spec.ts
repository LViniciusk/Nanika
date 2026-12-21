import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const THEMES = ['default', 'light'] as const;

async function auditRouteA11y(
  page: import('@playwright/test').Page,
  testInfo: import('@playwright/test').TestInfo,
  routeLabel: string,
): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();

  const minorOrModerate = results.violations.filter(
    (v) => v.impact === 'minor' || v.impact === 'moderate',
  );
  for (const violation of minorOrModerate) {
    testInfo.annotations.push({
      type: `a11y-${violation.impact ?? 'info'}`,
      description: `${routeLabel} · ${violation.id}: ${violation.help} (${violation.nodes.length} node(s))`,
    });
  }

  const blocking = results.violations.filter(
    (v) => v.impact === 'critical' || v.impact === 'serious',
  );
  const formatted = blocking
    .map((v) => {
      const targets = v.nodes
        .slice(0, 5)
        .map((n) => n.target.join(' '))
        .join(', ');
      return `[${v.impact}] ${v.id}: ${v.help} -> ${targets}`;
    })
    .join('\n');

  expect(blocking, `WCAG critical/serious violations on ${routeLabel}:\n${formatted}`).toEqual([]);
}

for (const theme of THEMES) {
  test.describe(`WCAG 2.1 A/AA Accessibility Smoke Audit (${theme} theme)`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((selectedTheme) => {
        localStorage.setItem('nanika.theme', selectedTheme);
      }, theme);
    });

    test('login route has no critical or serious WCAG violations', async ({ page }, testInfo) => {
      await page.goto('/login');
      await expect(page.locator('.auth-title')).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await auditRouteA11y(page, testInfo, `/login [${theme}]`);
    });

    test('password-protected share route has no critical or serious WCAG violations', async ({
      page,
    }, testInfo) => {
      await page.route('**/backend/share/a11yFixture', async (route) => {
        await route.fulfill({
          status: 401,
          json: { code: 'SHARE_PASSWORD_REQUIRED' },
        });
      });

      const key = Buffer.alloc(32, 7).toString('base64url');
      await page.goto(`/share/a11yFixture#${key}`);
      await expect(page.getByLabel('Senha do link')).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await auditRouteA11y(page, testInfo, `/share/:id [${theme}]`);
    });

    test('pubshare folder route has no critical or serious WCAG violations', async ({
      page,
    }, testInfo) => {
      const folder = {
        id: 71,
        parent_id: null,
        is_folder: true,
        name: 'Alvo A11y',
        public_id: 'a11y-target',
        size_bytes: 0,
        mime_type: 'inode/directory',
      };
      const fileItem = {
        id: 9001,
        parent_id: 71,
        is_folder: false,
        name: 'Documento.txt',
        public_id: 'doc-a11y',
        size_bytes: 128,
        mime_type: 'text/plain',
      };

      await page.route('**/backend/**', async (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname.endsWith('/api/config')) {
          return route.fulfill({
            json: {
              client_id: null,
              upload_origin: 'https://uploads.example.test',
              pubshare_enabled: true,
            },
          });
        }
        if (pathname.endsWith('/api/auth/refresh')) {
          return route.fulfill({ status: 401, json: {} });
        }
        if (pathname.endsWith('/pubshare/config')) {
          return route.fulfill({
            json: { enabled: true, capacity_bytes: 5000, used_bytes: 128, is_admin: false },
          });
        }
        if (pathname.endsWith('/pubshare/public/a11y-target')) {
          return route.fulfill({ json: folder });
        }
        if (pathname.endsWith('/pubshare/items')) {
          return route.fulfill({
            json: {
              items: [fileItem],
              breadcrumbs: [folder],
              has_more: false,
              has_other_folders: false,
            },
          });
        }
        if (pathname.endsWith('/pubshare/tree')) {
          return route.fulfill({ json: { items: [folder], has_more: false } });
        }
        return route.fulfill({ status: 404, json: {} });
      });

      await page.goto('/pubshare/folder/a11y-target');
      await expect(page.locator('[data-item-key="file-9001"]')).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await auditRouteA11y(page, testInfo, `/pubshare/folder/:id [${theme}]`);
    });

    test('not-found route has no critical or serious WCAG violations', async ({
      page,
    }, testInfo) => {
      await page.goto('/rota-inexistente-a11y');
      await expect(page.getByRole('heading', { name: 'Página Não Encontrada' })).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await auditRouteA11y(page, testInfo, `/not-found [${theme}]`);
    });
  });
}
