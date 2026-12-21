import { authSession as defaultAuthSession } from '@/entities/session/api/auth-session';
import { type ApiClient } from '@/shared/api/api-client';
import { withDeadlineSignal } from '@/shared/lib/transfers/transfer-limits';

export interface KasumiConfigResponse {
  enabled: boolean;
  configured: boolean;
  service_account_email: string;
}

export interface KasumiVaultRecord {
  id: number;
  name: string;
  root_folder_id: string;
  created_at: string;
  icon_color?: string | null;
}

export interface KasumiRemoteEntry {
  name: string;
  path: string;
  size_bytes: number;
  is_folder: boolean;
}

export interface KasumiApi {
  getConfig: () => Promise<KasumiConfigResponse>;
  listVaults: () => Promise<KasumiVaultRecord[]>;
  linkVault: (folder: string, name?: string, iconColor?: string) => Promise<KasumiVaultRecord>;
  deleteVault: (vaultId: number) => Promise<void>;
  warmObjects: (
    vaultId: number,
    hint: { scope: string; sequence: number; objects: string[] },
    signal: AbortSignal,
  ) => Promise<void>;
  listObjects: (
    vaultId: number,
    prefix?: string,
    signal?: AbortSignal,
  ) => Promise<KasumiRemoteEntry[]>;
  fetchObjectBytes: (vaultId: number, path: string, signal?: AbortSignal) => Promise<Uint8Array>;
  fetchObjectPrefix: (vaultId: number, path: string, signal: AbortSignal) => Promise<Uint8Array>;
}

export function createKasumiApi(client: ApiClient = defaultAuthSession.getApiClient()): KasumiApi {
  return {
    getConfig() {
      return client.get<KasumiConfigResponse>('/api/self-hosted/kasumi/config', {
        withCredentials: true,
      });
    },

    async listVaults() {
      const res = await client.get<{ vaults: KasumiVaultRecord[] }>(
        '/api/self-hosted/kasumi/vaults',
        { withCredentials: true },
      );
      return res.vaults ?? [];
    },

    linkVault(folder: string, name?: string, iconColor?: string) {
      const trimmedName = name?.trim();
      const trimmedColor = iconColor?.trim();
      return client.post<KasumiVaultRecord>(
        '/api/self-hosted/kasumi/vaults',
        {
          folder,
          ...(trimmedName ? { name: trimmedName } : {}),
          ...(trimmedColor ? { icon_color: trimmedColor } : {}),
        },
        { withCredentials: true },
      );
    },

    async deleteVault(vaultId: number) {
      await client.delete(`/api/self-hosted/kasumi/vaults/${vaultId}`, {
        withCredentials: true,
      });
    },

    async warmObjects(vaultId, hint, signal) {
      await client.post(`/api/self-hosted/kasumi/vaults/${vaultId}/warm`, hint, {
        withCredentials: true,
        signal,
      });
    },

    async listObjects(vaultId: number, prefix = '', signal?: AbortSignal) {
      const res = await client.get<{ entries: KasumiRemoteEntry[] }>(
        `/api/self-hosted/kasumi/vaults/${vaultId}/list?prefix=${encodeURIComponent(prefix)}`,
        { withCredentials: true, signal },
      );
      return res.entries ?? [];
    },

    async fetchObjectBytes(vaultId: number, path: string, signal?: AbortSignal) {
      const buffer = await client.get<ArrayBuffer>(
        `/api/self-hosted/kasumi/vaults/${vaultId}/object?path=${encodeURIComponent(path)}`,
        { responseType: 'arrayBuffer', signal, withCredentials: true },
      );
      return new Uint8Array(buffer);
    },

    async fetchObjectPrefix(vaultId, path, signal) {
      const deadline = withDeadlineSignal(signal, 12_000);
      try {
        const buffer = await client.get<ArrayBuffer>(
          `/api/self-hosted/kasumi/vaults/${vaultId}/object-prefix?path=${encodeURIComponent(path)}`,
          { responseType: 'arrayBuffer', signal: deadline.signal, withCredentials: true },
        );
        return new Uint8Array(buffer);
      } finally {
        deadline.cleanup();
      }
    },
  };
}

export const kasumiApi = createKasumiApi();
