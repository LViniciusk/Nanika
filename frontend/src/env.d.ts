/// <reference types="vite/client" />

declare module '@deployment-manifest' {
  import type { DeploymentManifest } from '@/shared/config/deployment-capabilities';
  export const deploymentManifest: DeploymentManifest;
}

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>;
  export default component;
}
