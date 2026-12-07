import { authSession } from '@/entities/session/api/auth-session';
import { appConfig, getUploadApiUrl } from '@/shared/config/app-config';

export interface PubshareItem {
  id: number;
  public_id: string;
  parent_id: number | null;
  is_folder: boolean;
  name: string;
  mime_type: string;
  size_bytes: number;
  status: 'uploading' | 'ready';
  total_chunks: number;
  uploaded_chunks: number;
  has_thumbnail: boolean;
  icon?: string | null;
  created_at: string;
  updated_at: string;
}

export interface PubshareConfig {
  enabled: boolean;
  capacity_bytes: number;
  used_bytes: number;
  available_bytes: number;
  max_file_bytes: number;
  chunk_size: number;
  retention_days: number;
  is_admin: boolean;
}

export interface PubshareUploadInit extends PubshareItem {
  upload_token: string;
  chunk_size: number;
}

function client() {
  return authSession.getApiClient();
}

export function getConfig(): Promise<PubshareConfig> {
  return client().get<PubshareConfig>('/pubshare/config', {
    withCredentials: true,
    bypassLogout: true,
  });
}

export function getTree(): Promise<{ items: PubshareItem[] }> {
  return client().get<{ items: PubshareItem[] }>('/pubshare/tree', {
    withCredentials: true,
    bypassLogout: true,
  });
}

export function getItem(publicId: string): Promise<PubshareItem> {
  return client().get<PubshareItem>(`/pubshare/public/${encodeURIComponent(publicId)}`, {
    withCredentials: true,
    bypassLogout: true,
  });
}

export function createFolder(
  name: string,
  parentId: number | null,
  icon?: string | null,
): Promise<PubshareItem> {
  return client().post<PubshareItem>(
    '/pubshare/folders',
    {
      name,
      parent_id: parentId,
      ...(icon ? { icon } : {}),
    },
    { withCredentials: true, bypassLogout: true },
  );
}

export function updateItem(
  itemId: number,
  changes: { name?: string; parent_id?: number | null; icon?: string | null },
): Promise<PubshareItem> {
  return client().request<PubshareItem>(`/pubshare/items/${itemId}`, {
    method: 'PATCH',
    body: changes,
    withCredentials: true,
    bypassLogout: true,
  });
}

export function deleteItem(itemId: number): Promise<{ deleted: true }> {
  return client().delete<{ deleted: true }>(`/pubshare/items/${itemId}`, {
    withCredentials: true,
    bypassLogout: true,
  });
}

export function initUpload(
  name: string,
  mimeType: string,
  sizeBytes: number,
  parentId: number | null,
): Promise<PubshareUploadInit> {
  return client().post<PubshareUploadInit>(
    '/pubshare/uploads',
    { name, mime_type: mimeType, size_bytes: sizeBytes, parent_id: parentId },
    { withCredentials: true, bypassLogout: true },
  );
}

export async function uploadChunk(
  itemId: number,
  chunkIndex: number,
  chunk: Blob,
  uploadToken: string,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(
    `${await getUploadApiUrl()}/pubshare/uploads/${itemId}/chunks/${chunkIndex}`,
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${uploadToken}` },
      body: chunk,
      credentials: 'include',
      redirect: 'error',
      signal,
    },
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
}

export async function uploadThumbnail(
  itemId: number,
  thumbnail: Blob,
  mimeType: string,
  uploadToken: string,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(`${await getUploadApiUrl()}/pubshare/uploads/${itemId}/thumbnail`, {
    method: 'PUT',
    headers: { 'Content-Type': mimeType, Authorization: `Bearer ${uploadToken}` },
    body: thumbnail,
    credentials: 'include',
    redirect: 'error',
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
}

export function completeUpload(itemId: number, uploadToken: string): Promise<PubshareItem> {
  return client().post<PubshareItem>(
    `/pubshare/uploads/${itemId}/complete`,
    {},
    {
      withCredentials: true,
      bypassLogout: true,
      headers: { 'X-Pubshare-Upload-Token': uploadToken },
    },
  );
}

export function cancelUpload(itemId: number, uploadToken: string): Promise<{ cancelled: true }> {
  return client().delete<{ cancelled: true }>(`/pubshare/uploads/${itemId}`, {
    withCredentials: true,
    bypassLogout: true,
    headers: { 'X-Pubshare-Upload-Token': uploadToken },
  });
}

export async function downloadRange(
  itemId: number,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<Blob> {
  const response = await fetch(`${appConfig.apiUrl}/pubshare/items/${itemId}/download`, {
    headers: { Range: `bytes=${start}-${end}` },
    credentials: 'include',
    redirect: 'error',
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.blob();
}

export function contentUrl(itemId: number): string {
  return `${appConfig.apiUrl}/pubshare/items/${itemId}/content`;
}

export function thumbnailUrl(itemId: number): string {
  return `${appConfig.apiUrl}/pubshare/items/${itemId}/thumbnail`;
}

export function downloadUrl(itemId: number): string {
  return `${appConfig.apiUrl}/pubshare/items/${itemId}/download`;
}

export function updateRetention(retentionDays: number): Promise<{ retention_days: number }> {
  return client().put<{ retention_days: number }>(
    '/pubshare/settings',
    { retention_days: retentionDays },
    { withCredentials: true, bypassLogout: true },
  );
}
