import type { Component } from 'vue';
import type { RouteRecordRaw } from 'vue-router';

export type DeploymentMode = 'public' | 'self-hosted';

export interface DeploymentCapabilities {
  readonly kasumiVaultViewer: boolean;
  readonly byoOAuthClient: boolean;
  readonly configurableLocalQuota: boolean;
}

export interface DeploymentManifest {
  readonly mode: DeploymentMode;
  readonly capabilities: DeploymentCapabilities;
  readonly extraRoutes: readonly RouteRecordRaw[];
  readonly loadKasumiWorkspace?: () => Promise<Component>;
  readonly lockKasumiVault?: () => Promise<void>;
}

export function parseDeploymentMode(raw: string | undefined): DeploymentMode {
  if (raw === undefined) {
    return 'public';
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === '' || normalized === 'public') {
    return 'public';
  }
  if (normalized === 'self-hosted') {
    return 'self-hosted';
  }
  throw new Error(`Invalid VITE_DEPLOYMENT_MODE="${raw}". Expected "public" or "self-hosted".`);
}

export function resolveDeploymentCapabilities(mode: DeploymentMode): DeploymentCapabilities {
  if (mode === 'self-hosted') {
    return {
      kasumiVaultViewer: true,
      byoOAuthClient: true,
      configurableLocalQuota: true,
    };
  }
  return {
    kasumiVaultViewer: false,
    byoOAuthClient: true,
    configurableLocalQuota: false,
  };
}
