import type { Component } from 'vue';
import { resolveDeploymentCapabilities, type DeploymentManifest } from './deployment-capabilities';

export const deploymentManifest: DeploymentManifest = {
  mode: 'self-hosted',
  capabilities: resolveDeploymentCapabilities('self-hosted'),
  extraRoutes: [
    {
      path: '/kasumi/:vaultId?/:subpath(.*)*',
      name: 'kasumi-vault',
      component: () => import('@/pages/kasumi/ui/KasumiVaultPage.vue'),
      meta: { requiresAuth: true },
    },
  ],
  loadKasumiWorkspace: () => import('@/pages/kasumi/ui/KasumiVaultPage.vue') as Promise<Component>,
  lockKasumiVault: async () => {
    const { kasumiVaultSession } = await import('@/entities/kasumi/model/kasumi-vault-state');
    kasumiVaultSession.lock();
  },
};
