import { ApiError } from '@/shared/api/api-client';
import { readMediaBlob } from '@/shared/lib/transfers/bounded-media-response';
import {
  DRIVE_CHUNK_REQUEST_DEADLINE_MS,
  withDeadlineSignal,
} from '@/shared/lib/transfers/transfer-limits';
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

export function getConfig(signal?: AbortSignal): Promise<PubshareConfig> {
  return client().get<PubshareConfig>('/pubshare/config', {
    ...(signal && { signal }),
    withCredentials: true,
    bypassLogout: true,
  });
}

interface TreeOptions {
  signal: AbortSignal;
  folderId?: number | null;
  onIntermediatePage: (page: PubshareItem[], folderComplete?: boolean) => void;
}

interface FolderPage {
  items: PubshareItem[];
  breadcrumbs: PubshareItem[];
  has_more: boolean;
  has_other_folders: boolean;
}

async function readActiveFolder(options: TreeOptions, parent: number) {
  const seen = new Set<number>();
  let name = '';
  for (;;) {
    options.signal.throwIfAborted();
    const query =
      '/pubshare/items?parent_id=' +
      parent +
      '&order=name&limit=500' +
      (name ? '&after_name=' + encodeURIComponent(name) : '');
    const page = await client().get<FolderPage>(query, {
      signal: options.signal,
      withCredentials: true,
      bypassLogout: true,
    });
    options.signal.throwIfAborted();
    if (
      !Array.isArray(page.items) ||
      page.items.length > 500 ||
      !Array.isArray(page.breadcrumbs) ||
      typeof page.has_more !== 'boolean' ||
      typeof page.has_other_folders !== 'boolean' ||
      (page.has_more && !page.items.length)
    )
      throw new Error('Página da pasta pública inválida.');
    let previous: number | null = null;
    for (const entry of page.breadcrumbs) {
      if (
        name ||
        !entry.is_folder ||
        entry.parent_id !== previous ||
        !Number.isSafeInteger(entry.id) ||
        entry.id <= 0 ||
        seen.has(entry.id)
      )
        throw new Error('Caminho do Pubshare inválido.');
      previous = entry.id;
      seen.add(entry.id);
    }
    if (!name && previous !== (parent || null)) throw new Error('Pasta do Pubshare inválida.');
    for (const item of page.items) {
      if (
        item.parent_id !== (parent || null) ||
        !Number.isSafeInteger(item.id) ||
        item.id <= 0 ||
        seen.has(item.id) ||
        typeof item.name !== 'string' ||
        !item.name ||
        name === item.name
      )
        throw new Error('Cursor da pasta pública inválido.');
      seen.add(item.id);
      name = item.name;
    }
    const items = page.breadcrumbs.length ? [...page.breadcrumbs, ...page.items] : page.items;
    if (!page.has_more && !page.has_other_folders) return { items };
    options.onIntermediatePage(items, !page.has_more);
    if (!page.has_more) return null;
  }
}

// The active folder streams first in sibling order. Continue the rest by ID,
// excluding those siblings, for navigation, thumbnails and the move picker.
export async function getTree(options?: TreeOptions): Promise<{ items: PubshareItem[] }> {
  const parent = options?.folderId === undefined ? undefined : (options.folderId ?? 0);
  if (options && parent !== undefined) {
    const complete = await readActiveFolder(options, parent);
    if (complete) return complete;
  }
  const items: PubshareItem[] = [];
  let cursor = 0;
  for (;;) {
    options?.signal.throwIfAborted();
    let path = cursor ? `/pubshare/tree?after_id=${cursor}&limit=500` : '/pubshare/tree';
    if (parent !== undefined) path += (cursor ? '&' : '?') + 'exclude_parent_id=' + parent;
    const page = await client().get<{ items: PubshareItem[]; has_more: boolean }>(path, {
      withCredentials: true,
      bypassLogout: true,
      ...(options && { signal: options.signal }),
    });
    if (
      !Array.isArray(page.items) ||
      page.items.length > 500 ||
      typeof page.has_more !== 'boolean' ||
      (page.has_more && !page.items.length)
    )
      throw new Error('Página do Pubshare inválida.');
    for (const item of page.items) {
      if (!Number.isSafeInteger(item.id) || item.id <= cursor)
        throw new Error('Cursor do Pubshare inválido.');

      cursor = item.id;
    }
    options?.signal.throwIfAborted();
    if (options && page.has_more) options.onIntermediatePage(page.items);
    else items.push(...page.items);
    if (!page.has_more) return { items };
  }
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
  if (!response.ok) throw new ApiError(response.status, null);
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
  const deadline = withDeadlineSignal(signal, DRIVE_CHUNK_REQUEST_DEADLINE_MS);
  try {
    const response = await fetch(`${appConfig.apiUrl}/pubshare/items/${itemId}/download`, {
      headers: { Range: `bytes=${start}-${end}` },
      credentials: 'include',
      redirect: 'error',
      signal: deadline.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${response.status}`);
    }
    return await readMediaBlob(response, end - start + 1, { start, end });
  } finally {
    deadline.cleanup();
  }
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
