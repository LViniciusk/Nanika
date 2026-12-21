import { shallowReactive } from 'vue';
import { z } from 'zod';
import { deploymentManifest } from '@deployment-manifest';
import { parseWithSchema } from '@/shared/lib/validation';
import type { DeploymentCapabilities, DeploymentMode } from './deployment-capabilities';

const deploymentCapabilitiesSchema = z.object({
  kasumiVaultViewer: z.boolean(),
  byoOAuthClient: z.boolean(),
  configurableLocalQuota: z.boolean(),
});

export const appConfigSchema = z.object({
  apiUrl: z.string().min(1),
  uploadApiUrl: z.string().min(1).nullable(),
  googleClientId: z.string().min(1).nullable(),
  videoConversionSettingsEnabled: z.boolean(),
  pubshareEnabled: z.boolean(),
  deploymentMode: z.enum(['public', 'self-hosted']),
  capabilities: deploymentCapabilitiesSchema,
});

export interface AppConfig {
  apiUrl: string;
  uploadApiUrl: string | null;
  googleClientId: string | null;
  videoConversionSettingsEnabled: boolean;
  pubshareEnabled: boolean;
  deploymentMode: DeploymentMode;
  capabilities: DeploymentCapabilities;
}

export function getAppConfig(): AppConfig {
  const envApiUrl = import.meta.env.VITE_API_URL;

  const rawApiUrl =
    typeof envApiUrl === 'string' &&
    envApiUrl.trim().length > 0 &&
    envApiUrl.trim() !== 'undefined' &&
    envApiUrl.trim() !== 'null' &&
    envApiUrl.trim() !== '/'
      ? envApiUrl.trim()
      : '/backend';

  return parseWithSchema(
    appConfigSchema,
    {
      apiUrl: rawApiUrl,
      uploadApiUrl: null,
      googleClientId: null,
      videoConversionSettingsEnabled:
        import.meta.env.VITE_VIDEO_CONVERSION_SETTINGS_ENABLED === 'true',
      pubshareEnabled: false,
      deploymentMode: deploymentManifest.mode,
      capabilities: deploymentManifest.capabilities,
    },
    'appConfig',
  );
}

export const appConfig = shallowReactive(getAppConfig());

const runtimeConfigSchema = z.strictObject({
  client_id: z
    .string()
    .min(1)
    .refine((id) => id === id.trim())
    .nullable(),
  upload_origin: z
    .url({
      protocol: /^https$/,
      normalize: true,
    })
    .refine((origin) => origin === new URL(origin).origin + '/'),
  pubshare_enabled: z.boolean(),
});
let runtimeConfigRequest: Promise<void> | undefined;

export function loadRuntimeConfig(): Promise<void> {
  runtimeConfigRequest ??= (async () => {
    const apiUrl = appConfig.apiUrl.replace(/\/+$/, '');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`${apiUrl}/api/config`, {
        mode: 'same-origin',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('Não foi possível carregar a configuração da instância.');
      const { client_id, upload_origin, pubshare_enabled } = runtimeConfigSchema.parse(
        await response.json(),
      );
      const upload = new URL(upload_origin);
      if (upload.hostname.replace(/\.+$/, '') === location.hostname.replace(/\.+$/, '')) {
        throw new Error('A origem de upload deve usar outro domínio.');
      }
      appConfig.googleClientId = client_id;
      appConfig.uploadApiUrl = `${upload.origin}/backend`;
      appConfig.pubshareEnabled = pubshare_enabled;
    } finally {
      clearTimeout(timeout);
    }
  })().catch(() => {
    runtimeConfigRequest = undefined;
  });
  return runtimeConfigRequest;
}

export async function loadGoogleClientId(): Promise<string | null> {
  await loadRuntimeConfig();
  return appConfig.googleClientId;
}

export async function getUploadApiUrl(): Promise<string> {
  if (!appConfig.uploadApiUrl) await loadRuntimeConfig();
  if (!appConfig.uploadApiUrl)
    throw new Error('A origem de upload da instância está indisponível.');
  return appConfig.uploadApiUrl;
}
