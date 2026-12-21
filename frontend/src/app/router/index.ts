import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router';
import { beginShareOpening } from '@/entities/drive-entry/api/share-opening';
import { deploymentManifest } from '@deployment-manifest';
import { appConfig, loadRuntimeConfig } from '@/shared/config/app-config';
import { authState } from '@/entities/session/model/auth-state';
import { authSession } from '@/entities/session/api/auth-session';
import { oauthFlow } from '@/entities/session/lib/oauth-flow';
import { loginDestination } from '@/entities/session/lib/login-destination';

const coreRoutes: RouteRecordRaw[] = [
  {
    path: '/',
    redirect: '/drive/home',
    meta: { requiresAuth: true },
  },
  {
    path: '/login',
    name: 'login',
    component: () => import('@/pages/login/ui/LoginPage.vue'),
  },
  {
    path: '/verify',
    name: 'verify',
    component: () => import('@/pages/login/ui/LoginPage.vue'),
  },
  {
    path: '/register',
    name: 'register',
    component: () => import('@/pages/login/ui/LoginPage.vue'),
  },
  {
    path: '/auth/callback',
    name: 'auth-callback',
    component: () => import('@/pages/auth-callback/ui/AuthCallbackPage.vue'),
  },
  {
    path: '/drive/home/:folderId?',
    name: 'drive-home',
    component: () => import('@/pages/drive/ui/VaultHomePage.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/drive/trash',
    name: 'drive-trash',
    component: () => import('@/pages/drive/ui/VaultHomePage.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/drive/computer/:targetKey?/:folderId?',
    name: 'drive-computer',
    component: () => import('@/pages/drive/ui/VaultHomePage.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/drive/pubshare/:publicId?',
    name: 'drive-pubshare',
    component: () => import('@/pages/drive/ui/VaultHomePage.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/drive/pubshare/folder/:publicId',
    name: 'drive-pubshare-folder',
    component: () => import('@/pages/drive/ui/VaultHomePage.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/drive/setup',
    name: 'drive-setup',
    component: () => import('@/pages/vault-setup/ui/VaultSetupPage.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/drive',
    redirect: '/drive/home',
    meta: { requiresAuth: true },
  },
  {
    path: '/share/:id',
    name: 'shared-file',
    component: () => import('@/pages/shared-file/ui/SharedFilePage.vue'),
  },
  {
    path: '/pubshare',
    name: 'pubshare',
    component: () => import('@/pages/pubshare/ui/PubsharePage.vue'),
  },
  {
    path: '/pubshare/folder/:publicId',
    name: 'pubshare-folder',
    component: () => import('@/pages/pubshare/ui/PubsharePage.vue'),
  },
  {
    path: '/pubshare/:publicId',
    name: 'pubshare-file',
    component: () => import('@/pages/pubshare/ui/PubsharePage.vue'),
  },
  {
    path: '/unimplemented',
    name: 'unimplemented',
    component: () => import('@/pages/not-found/ui/NotFoundPage.vue'),
  },
  {
    path: '/:pathMatch(.*)*',
    name: 'not-found',
    component: () => import('@/pages/not-found/ui/NotFoundPage.vue'),
  },
];

export const routes: RouteRecordRaw[] = [...coreRoutes, ...deploymentManifest.extraRoutes];

export function createAppRouter(history = createWebHistory()) {
  const router = createRouter({
    history,
    routes,
  });

  let initialRestorePromise: Promise<boolean> | null = null;

  router.beforeEach(async (to) => {
    // 0. Synchronously capture and strip sensitive OAuth fragment BEFORE any await
    if (to.path === '/auth/callback') {
      oauthFlow.captureAndStripOAuthFragment();
    }

    // Public share pages must not attempt session restore or auth redirects.
    if (to.path === '/pubshare' || to.path.startsWith('/pubshare/')) {
      await loadRuntimeConfig();
      if (!appConfig.pubshareEnabled) {
        return { name: 'unimplemented' };
      }
      return true;
    }
    if (to.path.startsWith('/share/')) {
      if (to.name === 'shared-file' && typeof to.params.id === 'string') {
        beginShareOpening(to.meta, to.params.id, to.hash);
      }
      return true;
    }

    // 1. Initial single session restoration on first navigation if loading
    if (authState.status.value === 'loading') {
      if (!initialRestorePromise) {
        initialRestorePromise = authSession.restoreSession();
      }
      await initialRestorePromise;
    }

    const isAuthenticated = authState.isAuthenticated.value;
    const status = authState.status.value;

    // 2. Prevent arbitrary external redirection: internal routing only

    // 3. Authenticated users visiting public auth pages -> redirect to their landing page
    if (to.path === '/login' || to.path === '/verify' || to.path === '/register') {
      if (isAuthenticated) {
        return status === 'onboarding'
          ? '/drive/setup'
          : loginDestination(router, to.query.redirect);
      }
      return true;
    }

    if (to.path === '/auth/callback') {
      return true;
    }

    // 4. Protected routes
    if (to.meta.requiresAuth || to.matched.some((record) => record.meta.requiresAuth)) {
      if (!isAuthenticated) {
        return { name: 'login', query: { redirect: to.fullPath }, replace: true };
      }

      if (status === 'onboarding' && to.path !== '/drive/setup') {
        return '/drive/setup';
      }

      if ((status === 'locked' || status === 'unlocked') && to.path === '/drive/setup') {
        return '/drive/home';
      }

      if (to.path === '/drive/pubshare' || to.path.startsWith('/drive/pubshare/')) {
        await loadRuntimeConfig();
        if (!appConfig.pubshareEnabled) {
          return '/drive/home';
        }
      }

      return true;
    }

    return true;
  });

  return router;
}

export const router = createAppRouter();
