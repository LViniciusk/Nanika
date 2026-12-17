import { describe, expect, it } from 'vitest';
import { parseDeploymentMode, resolveDeploymentCapabilities } from './deployment-capabilities';
import { deploymentManifest as publicManifest } from './deployment-manifest.public';
import { deploymentManifest as selfHostedManifest } from './deployment-manifest.self-hosted';

describe('deployment capabilities & manifests', () => {
  it('parses deployment mode fail-closed to public and rejects invalid modes', () => {
    expect(parseDeploymentMode(undefined)).toBe('public');
    expect(parseDeploymentMode('')).toBe('public');
    expect(parseDeploymentMode('  public  ')).toBe('public');
    expect(parseDeploymentMode('SELF-HOSTED')).toBe('self-hosted');

    expect(() => parseDeploymentMode('staging')).toThrow(/Invalid VITE_DEPLOYMENT_MODE/);
  });

  it('resolves strict capabilities for public and elevated capabilities for self-hosted', () => {
    expect(resolveDeploymentCapabilities('public')).toEqual({
      kasumiVaultViewer: false,
      byoOAuthClient: true,
      configurableLocalQuota: false,
    });

    expect(resolveDeploymentCapabilities('self-hosted')).toEqual({
      kasumiVaultViewer: true,
      byoOAuthClient: true,
      configurableLocalQuota: true,
    });
  });

  it('keeps Kasumi routes out of the public manifest', () => {
    expect(publicManifest.mode).toBe('public');
    expect(publicManifest.extraRoutes).toEqual([]);
    expect(publicManifest.capabilities.kasumiVaultViewer).toBe(false);
  });

  it('enables the Kasumi viewer and configurable quota in the self-hosted manifest', () => {
    expect(selfHostedManifest.mode).toBe('self-hosted');
    expect(selfHostedManifest.capabilities.kasumiVaultViewer).toBe(true);
    expect(selfHostedManifest.capabilities.configurableLocalQuota).toBe(true);
  });
});
