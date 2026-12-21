import { resolveDeploymentCapabilities, type DeploymentManifest } from './deployment-capabilities';

export const deploymentManifest: DeploymentManifest = {
  mode: 'public',
  capabilities: resolveDeploymentCapabilities('public'),
  extraRoutes: [],
};
