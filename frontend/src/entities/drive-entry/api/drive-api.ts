import {
  authSession as defaultAuthSession,
  type AuthSession,
} from '@/entities/session/api/auth-session';
import { ApiError, type ApiClient } from '@/shared/api/api-client';
import { appConfig, getUploadApiUrl } from '@/shared/config/app-config';

export interface DriveFolderDto {
  id: number;
  parent_id: number | null;
  encrypted_name: string;
  encrypted_icon?: string | null;
  created_at?: string;
  updated_at?: string;
  is_trash_root?: boolean;
  deleted_at?: string;
}

export interface DriveFileDto {
  id: number;
  folder_id: number | null;
  encrypted_name: string;
  size_bytes: number;
  encrypted_fdk: string;
  has_active_public_share?: boolean;
  is_hidden: boolean;
  storage_provider: string;
  external_storage_id: number | null;
  mime_type?: string;
  created_at?: string;
  updated_at?: string;
}

export interface TrashFileDto {
  id: number;
  folder_id: number | null;
  encrypted_name: string;
  size_bytes: number;
  encrypted_fdk: string;
  storage_provider: string;
  external_storage_id: number | null;
  mime_type?: string;
  is_trash_root?: boolean;
  deleted_at?: string;
  updated_at?: string;
}

export interface TrashCursor {
  file: number;
  folder: number;
}
export interface TrashResponse {
  next?: TrashCursor;
  folders: DriveFolderDto[];
  files: TrashFileDto[];
}

export interface CatalogBatchItem {
  kind: 'folder' | 'file';
  id: number;
  previous_encrypted_name?: string;
  encrypted_name?: string;
  encrypted_name_fdk?: string;
  name_hash?: string;
}

export interface CatalogBatch {
  action: 'move' | 'rename' | 'restore';
  target?: number | null;
  items: CatalogBatchItem[];
}

export interface RestoreName {
  encryptedName: string;
  nameHash: string;
  encryptedNameFdk?: string;
}

export interface UpdateFileRequest {
  encryptedName?: string;
  previousEncryptedName?: string;
  nameHash?: string;
  encryptedNameFdk?: string;
  folderId?: number | null;
  signal?: AbortSignal;
}

export interface UpdateFolderRequest {
  encryptedName?: string;
  previousEncryptedName?: string;
  nameHash?: string;
  parentId?: number | null;
  encryptedIcon?: string | null;
  signal?: AbortSignal;
}

export interface TreeResponse {
  folderScope?: number;
  scopeCursor?: { files: number; folders: number };
  folderMissing?: boolean;
  deltaCursor?: string;
  revision?: string;
  delta?: { files: number[]; folders: number[] };
  previewFiles?: DriveFileDto[];
  folders: DriveFolderDto[];
  files: DriveFileDto[];
  has_more: boolean;
}

export interface FetchTreeOptions {
  folderScope?: number;
  afterFolderId?: number;
  since?: string;
  until?: string;
  afterChange?: string;
  previewFolder?: number;
  fileLimit?: number;
  afterId?: number;
  includeFolders?: boolean;
  signal?: AbortSignal;
}

export interface CreateFolderRequest {
  encryptedName: string;
  nameHash: string;
  parentId: number | null;
  encryptedIcon?: string | null;
  signal?: AbortSignal;
}

export interface CreateFolderResponse {
  id: number;
  message?: string;
  created_at?: string;
}

export interface QuotaResponse {
  used_bytes: number;
  max_bytes: number;
  used_files?: number;
  max_files?: number;
  gdrive_used_bytes?: number;
  gdrive_max_bytes?: number;
}

export type StorageTargetStatus = 'ready' | 'unavailable' | 'unlinking';

export interface StorageTargetDto {
  key: string;
  provider: 'local' | 'google_drive';
  label: string;
  external_storage_id: number | null;
  account_email?: string;
  account_picture?: string;
  used_bytes: number | null;
  max_bytes: number | null;
  available_bytes: number | null;
  nanika_used_bytes: number;
  status: StorageTargetStatus;
}

export interface PinnedFolderDto {
  folder_id: number;
  position: number;
}

export interface DriveApiDependencies {
  apiClient?: ApiClient;
  authSession?: AuthSession;
}

export interface LinkedGoogleAccountDto {
  id: number;
  account_email: string;
  account_picture?: string;
  root_folder_id?: string;
  status?: 'ready' | 'unlinking';
}

export interface ExternalDownloadCredentials {
  storage_provider: string;
  external_file_id: string;
  access_token: string;
}

export interface StorageTreeFolderDto {
  id: number;
  parent_id: number | null;
  encrypted_name: string;
  updated_at?: string;
}

export interface StorageTreeFileDto {
  id: number;
  folder_id: number | null;
  encrypted_name: string;
  size_bytes: number;
  encrypted_fdk: string;
  has_active_public_share?: boolean;
  is_hidden: boolean;
  mime_type?: string;
  updated_at?: string;
  storage_provider: string;
  external_storage_id: number | null;
}

export interface StorageTreeResponse {
  folders: StorageTreeFolderDto[];
  files: StorageTreeFileDto[];
  has_more: boolean;
}

export interface StorageMoveItemDto {
  id: number;
  file_id: number;
  role: 'original' | 'proxy';
  source_external_file_id?: string;
  target_external_file_id?: string;
  total_bytes: number;
  transferred_bytes: number;
  status: string;
}

export interface StorageMoveJobDto {
  id: number;
  file_id: number;
  status: string;
  source_provider: 'local' | 'google_drive';
  source_external_storage_id: number | null;
  target_provider: 'local' | 'google_drive';
  target_external_storage_id: number | null;
  total_bytes: number;
  transferred_bytes: number;
  error_code?: string;
  error_detail?: string;
  is_retryable: boolean;
  failure_stage?: string;
  items: StorageMoveItemDto[];
}

export interface ExternalUploadSession {
  status?: 'completed' | string;
  external_file_id?: string;
  session_uri?: string;
  access_token?: string;
}

export interface DriveApi {
  fetchTree: (options?: FetchTreeOptions) => Promise<TreeResponse>;
  createFolder: (request: CreateFolderRequest) => Promise<CreateFolderResponse>;
  fetchQuota: (signal?: AbortSignal) => Promise<QuotaResponse>;
  fetchStorageTargets: (signal?: AbortSignal) => Promise<StorageTargetDto[]>;
  fetchPinnedFolders: (signal?: AbortSignal) => Promise<PinnedFolderDto[]>;
  fetchStorageTree: (
    provider: 'local' | 'google_drive',
    externalStorageId: number | null,
    folderId: number | null,
    limit: number,
    offset: number,
    signal?: AbortSignal,
  ) => Promise<StorageTreeResponse>;
  startStorageMove: (
    fileId: number,
    target: { provider: 'local' | 'google_drive'; externalStorageId: number | null },
  ) => Promise<StorageMoveJobDto>;
  getActiveStorageMoves: (signal?: AbortSignal) => Promise<{ moves: StorageMoveJobDto[] }>;
  getStorageMove: (moveId: number, signal?: AbortSignal) => Promise<StorageMoveJobDto>;
  pauseStorageMove: (moveId: number) => Promise<StorageMoveJobDto>;
  resumeStorageMove: (moveId: number) => Promise<StorageMoveJobDto>;
  cancelStorageMove: (
    moveId: number,
    items?: readonly { item_id: number; target_external_file_id: string }[],
  ) => Promise<StorageMoveJobDto>;
  clearStorageMove: (moveId: number) => Promise<void>;
  reportStorageMoveFailure: (
    moveId: number,
    errorCode: string,
    stage: string,
    retryable: boolean,
    items?: readonly { item_id: number; target_external_file_id: string }[],
  ) => Promise<StorageMoveJobDto>;
  reportStorageMoveProgress: (
    moveId: number,
    itemId: number,
    transferredBytes: number,
  ) => Promise<StorageMoveJobDto>;
  getStorageMoveSource: (
    moveId: number,
    itemId: number,
  ) => Promise<{
    provider: 'google_drive';
    external_file_id: string;
    external_storage_id: number;
    access_token: string;
    size_bytes: number;
  }>;
  downloadStorageMoveSourceRange: (
    moveId: number,
    itemId: number,
    start: number,
    end: number,
    signal?: AbortSignal,
  ) => Promise<Blob>;
  getStorageMoveUploadedChunks: (
    moveId: number,
    itemId: number,
  ) => Promise<{ uploaded_chunks: number[] }>;
  uploadStorageMoveChunk: (
    moveId: number,
    itemId: number,
    chunkIndex: number,
    chunk: Blob,
    signal?: AbortSignal,
  ) => Promise<{ transferred_bytes: number }>;
  markStorageMoveTargetUploaded: (
    moveId: number,
    itemId: number,
    targetExternalFileId?: string,
  ) => Promise<StorageMoveJobDto>;
  reconcileStorageMove: (moveId: number) => Promise<StorageMoveJobDto>;
  createStorageMoveGoogleSession: (
    moveId: number,
    itemId: number,
  ) => Promise<{ session_uri: string; access_token: string }>;
  completeStorageMove: (moveId: number) => Promise<StorageMoveJobDto>;
  pinFolder: (folderId: number, signal?: AbortSignal) => Promise<void>;
  unpinFolder: (folderId: number, signal?: AbortSignal) => Promise<void>;
  mutateBatch: (body: CatalogBatch, signal: AbortSignal) => Promise<{ updated_at?: string }[]>;
  updateFile: (
    fileId: number,
    request: UpdateFileRequest,
  ) => Promise<{ updated_at?: string } | void>;
  updateFolder: (
    folderId: number,
    request: UpdateFolderRequest,
  ) => Promise<{ updated_at?: string } | void>;
  trashFile: (fileId: number, signal?: AbortSignal) => Promise<void>;
  trashFolder: (folderId: number, signal?: AbortSignal) => Promise<void>;
  batchTrashFiles: (fileIds: readonly number[], signal?: AbortSignal) => Promise<void>;
  batchTrashFolders: (folderIds: readonly number[], signal?: AbortSignal) => Promise<void>;
  fetchTrash: (
    signal?: AbortSignal,
    page?: { cursor?: TrashCursor; preview?: number },
  ) => Promise<TrashResponse>;
  restoreFile: (fileId: number, signal?: AbortSignal, name?: RestoreName) => Promise<void>;
  restoreFolder: (folderId: number, signal?: AbortSignal, name?: RestoreName) => Promise<void>;
  hardDeleteFile: (fileId: number, signal?: AbortSignal) => Promise<void>;
  hardDeleteFolder: (folderId: number, signal?: AbortSignal) => Promise<void>;
  batchPermanentDeleteFiles: (fileIds: readonly number[], signal?: AbortSignal) => Promise<void>;
  batchPermanentDeleteFolders: (
    folderIds: readonly number[],
    signal?: AbortSignal,
  ) => Promise<void>;
  emptyTrash: (signal?: AbortSignal) => Promise<void>;
  getTrashRetention: (signal?: AbortSignal) => Promise<{ days: number }>;
  setTrashRetention: (days: number) => Promise<{ days: number }>;
  getLinkedGoogleAccounts: (signal?: AbortSignal) => Promise<LinkedGoogleAccountDto[]>;
  generateGoogleState: (signal?: AbortSignal, accountId?: number) => Promise<{ state: string }>;
  linkGoogleDrive: (code: string, state: string) => Promise<void>;
  unlinkGoogleAccount: (accountId: number, force?: boolean) => Promise<void>;
  getExternalDownloadCredentials: (
    fileId: number,
    signal?: AbortSignal,
    refresh?: boolean,
  ) => Promise<ExternalDownloadCredentials>;
  createExternalUploadSession: (fileId: number) => Promise<ExternalUploadSession>;
  finalizeExternalUpload: (fileId: number, externalFileId: string) => Promise<void>;
  cancelExternalUpload: (fileId: number) => Promise<void>;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function normalizeAccountPicture(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const picture = value.trim();
  return picture.startsWith('https://') && picture.length <= 2048 ? picture : undefined;
}

export function validateFolderDto(item: unknown): DriveFolderDto {
  if (!item || typeof item !== 'object') {
    throw new Error('INVALID_TREE_RESPONSE: Folder record must be an object');
  }
  const raw = item as Record<string, unknown>;

  if (!isPositiveSafeInteger(raw.id)) {
    throw new Error('INVALID_TREE_RESPONSE: Invalid folder id');
  }

  if (typeof raw.encrypted_name !== 'string' || raw.encrypted_name.length === 0) {
    throw new Error('INVALID_TREE_RESPONSE: Invalid folder encrypted_name');
  }

  if (!('parent_id' in raw) || raw.parent_id === undefined) {
    throw new Error('INVALID_TREE_RESPONSE: Missing folder parent_id');
  }

  if (raw.parent_id !== null && !isPositiveSafeInteger(raw.parent_id)) {
    throw new Error('INVALID_TREE_RESPONSE: Invalid folder parent_id');
  }

  return {
    id: raw.id,
    parent_id: raw.parent_id,
    encrypted_name: raw.encrypted_name,
    ...(typeof raw.encrypted_icon === 'string' && raw.encrypted_icon.length > 0
      ? { encrypted_icon: raw.encrypted_icon }
      : {}),
    ...(typeof raw.created_at === 'string' ? { created_at: raw.created_at } : {}),
    ...(typeof raw.deleted_at === 'string' ? { deleted_at: raw.deleted_at } : {}),
    ...(typeof raw.is_trash_root === 'boolean' ? { is_trash_root: raw.is_trash_root } : {}),
    ...(typeof raw.updated_at === 'string' ? { updated_at: raw.updated_at } : {}),
  };
}

export function validateFileDto(item: unknown): DriveFileDto {
  if (!item || typeof item !== 'object') {
    throw new Error('INVALID_TREE_RESPONSE: File record must be an object');
  }
  const raw = item as Record<string, unknown>;

  if (!isPositiveSafeInteger(raw.id)) {
    throw new Error('INVALID_TREE_RESPONSE: Invalid file id');
  }

  if (typeof raw.encrypted_name !== 'string' || raw.encrypted_name.length === 0) {
    throw new Error('INVALID_TREE_RESPONSE: Invalid file encrypted_name');
  }

  if (!isNonNegativeSafeInteger(raw.size_bytes)) {
    throw new Error('INVALID_TREE_RESPONSE: Invalid file size_bytes');
  }

  if (!('folder_id' in raw) || raw.folder_id === undefined) {
    throw new Error('INVALID_TREE_RESPONSE: Missing file folder_id');
  }

  if (raw.folder_id !== null && !isPositiveSafeInteger(raw.folder_id)) {
    throw new Error('INVALID_TREE_RESPONSE: Invalid file folder_id');
  }

  if (typeof raw.is_hidden !== 'boolean') {
    throw new Error('INVALID_TREE_RESPONSE: File is_hidden must be a boolean');
  }

  if (typeof raw.encrypted_fdk !== 'string' || raw.encrypted_fdk.length === 0) {
    throw new Error('INVALID_TREE_RESPONSE: Invalid file encrypted_fdk');
  }

  if (raw.storage_provider !== 'local' && raw.storage_provider !== 'google_drive') {
    throw new Error('INVALID_TREE_RESPONSE: Invalid file storage_provider');
  }

  if (!('external_storage_id' in raw) || raw.external_storage_id === undefined) {
    throw new Error('INVALID_TREE_RESPONSE: Missing file external_storage_id');
  }

  if (raw.external_storage_id !== null && !isPositiveSafeInteger(raw.external_storage_id)) {
    throw new Error('INVALID_TREE_RESPONSE: Invalid file external_storage_id');
  }

  const mimeType = typeof raw.mime_type === 'string' ? raw.mime_type : undefined;

  return {
    id: raw.id,
    folder_id: raw.folder_id,
    encrypted_name: raw.encrypted_name,
    size_bytes: raw.size_bytes,
    encrypted_fdk: raw.encrypted_fdk,
    is_hidden: raw.is_hidden,
    ...(typeof raw.has_active_public_share === 'boolean'
      ? { has_active_public_share: raw.has_active_public_share }
      : {}),
    storage_provider: raw.storage_provider,
    external_storage_id: raw.external_storage_id,
    mime_type: mimeType,
    ...(typeof raw.created_at === 'string' ? { created_at: raw.created_at } : {}),
    ...(typeof raw.updated_at === 'string' ? { updated_at: raw.updated_at } : {}),
  };
}

function validateTrashFileDto(item: unknown): TrashFileDto {
  if (!item || typeof item !== 'object') {
    throw new Error('INVALID_TRASH_RESPONSE: File record must be an object');
  }
  const raw = item as Record<string, unknown>;

  if (!isPositiveSafeInteger(raw.id)) {
    throw new Error('INVALID_TRASH_RESPONSE: Invalid file id');
  }
  if (typeof raw.encrypted_name !== 'string' || raw.encrypted_name.length === 0) {
    throw new Error('INVALID_TRASH_RESPONSE: Invalid file encrypted_name');
  }
  if (!isNonNegativeSafeInteger(raw.size_bytes)) {
    throw new Error('INVALID_TRASH_RESPONSE: Invalid file size_bytes');
  }
  if (!('folder_id' in raw) || raw.folder_id === undefined) {
    throw new Error('INVALID_TRASH_RESPONSE: Missing file folder_id');
  }
  if (raw.folder_id !== null && !isPositiveSafeInteger(raw.folder_id)) {
    throw new Error('INVALID_TRASH_RESPONSE: Invalid file folder_id');
  }
  if (typeof raw.encrypted_fdk !== 'string' || raw.encrypted_fdk.length === 0) {
    throw new Error('INVALID_TRASH_RESPONSE: Invalid file encrypted_fdk');
  }
  if (raw.storage_provider !== 'local' && raw.storage_provider !== 'google_drive') {
    throw new Error('INVALID_TRASH_RESPONSE: Invalid file storage_provider');
  }
  if (!('external_storage_id' in raw) || raw.external_storage_id === undefined) {
    throw new Error('INVALID_TRASH_RESPONSE: Missing file external_storage_id');
  }
  if (raw.external_storage_id !== null && !isPositiveSafeInteger(raw.external_storage_id)) {
    throw new Error('INVALID_TRASH_RESPONSE: Invalid file external_storage_id');
  }

  return {
    id: raw.id,
    folder_id: raw.folder_id,
    encrypted_name: raw.encrypted_name,
    size_bytes: raw.size_bytes,
    encrypted_fdk: raw.encrypted_fdk,
    storage_provider: raw.storage_provider,
    external_storage_id: raw.external_storage_id,
    ...(typeof raw.deleted_at === 'string' ? { deleted_at: raw.deleted_at } : {}),
    ...(typeof raw.is_trash_root === 'boolean' ? { is_trash_root: raw.is_trash_root } : {}),
    ...(typeof raw.updated_at === 'string' ? { updated_at: raw.updated_at } : {}),
    mime_type: typeof raw.mime_type === 'string' ? raw.mime_type : undefined,
  };
}

export function createDriveApi(deps: DriveApiDependencies = {}): DriveApi {
  const authSession = deps.authSession ?? defaultAuthSession;
  const apiClient = deps.apiClient ?? authSession.getApiClient();

  async function fetchTree(options: FetchTreeOptions = {}): Promise<TreeResponse> {
    const queryParams: string[] = [];

    if (options.since) queryParams.push('since=' + encodeURIComponent(options.since));
    if (options.until) queryParams.push('until=' + encodeURIComponent(options.until));
    if (options.afterChange)
      queryParams.push('after_change=' + encodeURIComponent(options.afterChange));
    if (options.fileLimit !== undefined) {
      queryParams.push(`file_limit=${encodeURIComponent(options.fileLimit)}`);
    }

    if (options.afterId !== undefined) {
      queryParams.push(`after_id=${encodeURIComponent(options.afterId)}`);
    }

    if (options.folderScope !== undefined) queryParams.push('folder_scope=' + options.folderScope);
    if (options.afterFolderId !== undefined)
      queryParams.push('after_folder_id=' + options.afterFolderId);
    if (options.previewFolder !== undefined)
      queryParams.push(`preview_folder=${options.previewFolder}`);

    if (options.includeFolders !== undefined) {
      queryParams.push(`include_folders=${options.includeFolders ? 'true' : 'false'}`);
    }

    const queryString = queryParams.length > 0 ? `?${queryParams.join('&')}` : '';
    const endpoint = `/tree${queryString}`;

    const raw = await apiClient.get<Record<string, unknown>>(endpoint, {
      withCredentials: true,
      signal: options.signal,
    });

    if (!raw || typeof raw !== 'object') {
      throw new Error('INVALID_TREE_RESPONSE: Response must be a JSON object');
    }

    if (!Array.isArray(raw.folders)) {
      throw new Error('INVALID_TREE_RESPONSE: folders must be an array');
    }

    if (!Array.isArray(raw.files)) {
      throw new Error('INVALID_TREE_RESPONSE: files must be an array');
    }

    if (typeof raw.has_more !== 'boolean') {
      throw new Error('INVALID_TREE_RESPONSE: has_more must be a boolean');
    }

    const validFolders: DriveFolderDto[] = raw.folders.map(validateFolderDto);
    const validFiles: DriveFileDto[] = raw.files.map(validateFileDto);

    const folderIds = new Set<number>();
    for (const folder of validFolders) {
      if (folderIds.has(folder.id)) {
        throw new Error(`INVALID_TREE_RESPONSE: Duplicate folder id ${folder.id}`);
      }
      folderIds.add(folder.id);
    }

    const fileIds = new Set<number>();
    for (const file of validFiles) {
      if (fileIds.has(file.id)) {
        throw new Error(`INVALID_TREE_RESPONSE: Duplicate file id ${file.id}`);
      }
      fileIds.add(file.id);
    }

    const folderScope = raw.folder_scope;
    if (
      folderScope !== undefined &&
      (!isNonNegativeSafeInteger(folderScope) || folderScope !== options.folderScope)
    )
      throw Error('INVALID_TREE_RESPONSE: invalid folder scope');
    if (
      raw.folder_missing !== undefined &&
      (raw.folder_missing !== true ||
        !folderScope ||
        raw.has_more ||
        raw.delta ||
        validFiles.length ||
        validFolders.length)
    )
      throw Error('INVALID_TREE_RESPONSE: invalid missing folder');
    let scopeCursor: TreeResponse['scopeCursor'];
    if (folderScope !== undefined && raw.has_more && !raw.delta) {
      const cursor = raw.scope_cursor as Record<string, unknown> | undefined;
      const prevFile = options.afterId ?? 0,
        prevFolder = options.afterFolderId ?? 0;
      if (
        !cursor ||
        !isNonNegativeSafeInteger(cursor.files) ||
        !isNonNegativeSafeInteger(cursor.folders) ||
        cursor.files < prevFile ||
        cursor.folders < prevFolder ||
        (cursor.files === prevFile && cursor.folders === prevFolder)
      )
        throw Error('INVALID_TREE_RESPONSE: invalid folder cursor');
      scopeCursor = { files: cursor.files, folders: cursor.folders };
    } else if (raw.scope_cursor !== undefined)
      throw Error('INVALID_TREE_RESPONSE: unexpected cursor');

    const revision =
      typeof raw.revision === 'string' && raw.revision.length <= 64 ? raw.revision : undefined;
    const changed = (ids: unknown): number[] => {
      if (
        !Array.isArray(ids) ||
        ids.length > 500 ||
        !ids.every(isPositiveSafeInteger) ||
        ids.some((id, i) => i > 0 && id <= ids[i - 1]!)
      )
        throw new Error('INVALID_TREE_RESPONSE: invalid changed ids');
      return ids;
    };
    if (
      raw.delta !== undefined &&
      (raw.delta !== true ||
        !revision ||
        !options.since ||
        (options.until !== undefined && options.until !== revision) ||
        folderScope !== options.folderScope ||
        raw.preview_files !== undefined)
    )
      throw new Error('INVALID_TREE_RESPONSE: invalid delta');
    const delta = raw.delta
      ? { files: changed(raw.changed_files), folders: changed(raw.changed_folders) }
      : undefined;
    let deltaCursor: string | undefined;
    if (delta) {
      const files = new Set(delta.files),
        folders = new Set(delta.folders);
      if (
        files.size + folders.size > 500 ||
        validFiles.some((file) => !files.has(file.id)) ||
        validFolders.some((folder) => !folders.has(folder.id))
      )
        throw new Error('INVALID_TREE_RESPONSE: invalid delta contents');
      if (raw.has_more) {
        const last = folders.size ? '1.' + delta.folders.at(-1) : '0.' + delta.files.at(-1);
        if (!(files.size + folders.size) || last !== raw.delta_cursor)
          throw new Error('INVALID_TREE_RESPONSE: invalid delta cursor');
        deltaCursor = last;
      }
    }
    if (!deltaCursor && raw.delta_cursor !== undefined)
      throw new Error('INVALID_TREE_RESPONSE: unexpected delta cursor');
    return {
      ...(folderScope !== undefined ? { folderScope } : {}),
      ...(scopeCursor ? { scopeCursor } : {}),
      ...(raw.folder_missing ? { folderMissing: true } : {}),
      ...(revision ? { revision } : {}),
      ...(delta ? { delta } : {}),
      ...(deltaCursor ? { deltaCursor } : {}),
      ...(Array.isArray(raw.preview_files)
        ? { previewFiles: raw.preview_files.map(validateFileDto) }
        : {}),
      folders: validFolders,
      files: validFiles,
      has_more: raw.has_more,
    };
  }

  async function createFolder(request: CreateFolderRequest): Promise<CreateFolderResponse> {
    const body = {
      encrypted_name: request.encryptedName,
      name_hash: request.nameHash,
      parent_id: request.parentId,
      ...(request.encryptedIcon ? { encrypted_icon: request.encryptedIcon } : {}),
    };

    const res = await apiClient.post<Record<string, unknown>>('/folders', body, {
      withCredentials: true,
      signal: request.signal,
    });

    const id = res?.id;
    if (!isPositiveSafeInteger(id)) {
      throw new Error('Invalid server response: missing created folder id');
    }

    const message = typeof res?.message === 'string' ? res.message : undefined;

    return {
      id,
      message,
      ...(typeof res.created_at === 'string' ? { created_at: res.created_at } : {}),
    };
  }

  async function fetchQuota(signal?: AbortSignal): Promise<QuotaResponse> {
    const raw = await apiClient.get<Record<string, unknown>>('/users/me/quota', {
      withCredentials: true,
      signal,
    });
    if (!raw || typeof raw !== 'object') {
      throw new Error('INVALID_QUOTA_RESPONSE: Response must be a JSON object');
    }
    for (const field of ['used_bytes', 'max_bytes'] as const) {
      if (!isNonNegativeSafeInteger(raw[field])) {
        throw new Error(`INVALID_QUOTA_RESPONSE: Invalid ${field}`);
      }
    }
    for (const field of [
      'gdrive_used_bytes',
      'gdrive_max_bytes',
      'used_files',
      'max_files',
    ] as const) {
      if (raw[field] !== undefined && !isNonNegativeSafeInteger(raw[field])) {
        throw new Error(`INVALID_QUOTA_RESPONSE: Invalid ${field}`);
      }
    }
    return {
      used_bytes: raw.used_bytes as number,
      max_bytes: raw.max_bytes as number,
      used_files: raw.used_files as number | undefined,
      max_files: raw.max_files as number | undefined,
      gdrive_used_bytes: raw.gdrive_used_bytes as number | undefined,
      gdrive_max_bytes: raw.gdrive_max_bytes as number | undefined,
    };
  }

  function validateStorageTarget(item: unknown, index: number): StorageTargetDto {
    if (!item || typeof item !== 'object') {
      throw new Error(`INVALID_STORAGE_TARGETS_RESPONSE: Invalid target at index ${index}`);
    }
    const raw = item as Record<string, unknown>;
    if (typeof raw.key !== 'string' || raw.key.length === 0) {
      throw new Error(`INVALID_STORAGE_TARGETS_RESPONSE: Invalid key at index ${index}`);
    }
    if (raw.provider !== 'local' && raw.provider !== 'google_drive') {
      throw new Error(`INVALID_STORAGE_TARGETS_RESPONSE: Invalid provider at index ${index}`);
    }
    if (typeof raw.label !== 'string') {
      throw new Error(`INVALID_STORAGE_TARGETS_RESPONSE: Invalid label at index ${index}`);
    }
    if (raw.external_storage_id !== null && !isPositiveSafeInteger(raw.external_storage_id)) {
      throw new Error(
        `INVALID_STORAGE_TARGETS_RESPONSE: Invalid external_storage_id at index ${index}`,
      );
    }
    for (const field of ['used_bytes', 'max_bytes', 'available_bytes'] as const) {
      if (raw[field] !== null && !isNonNegativeSafeInteger(raw[field])) {
        throw new Error(`INVALID_STORAGE_TARGETS_RESPONSE: Invalid ${field} at index ${index}`);
      }
    }
    if (!isNonNegativeSafeInteger(raw.nanika_used_bytes)) {
      throw new Error(
        `INVALID_STORAGE_TARGETS_RESPONSE: Invalid nanika_used_bytes at index ${index}`,
      );
    }
    if (raw.status !== 'ready' && raw.status !== 'unavailable' && raw.status !== 'unlinking') {
      throw new Error(`INVALID_STORAGE_TARGETS_RESPONSE: Invalid status at index ${index}`);
    }

    return {
      key: raw.key,
      provider: raw.provider,
      label: raw.label,
      external_storage_id: raw.external_storage_id as number | null,
      account_email: typeof raw.account_email === 'string' ? raw.account_email : undefined,
      account_picture: normalizeAccountPicture(raw.account_picture),
      used_bytes: raw.used_bytes as number | null,
      max_bytes: raw.max_bytes as number | null,
      available_bytes: raw.available_bytes as number | null,
      nanika_used_bytes: raw.nanika_used_bytes,
      status: raw.status,
    };
  }

  async function fetchStorageTargets(signal?: AbortSignal): Promise<StorageTargetDto[]> {
    const raw = await apiClient.get<Record<string, unknown>>('/api/storage/targets', {
      withCredentials: true,
      signal,
    });
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.targets)) {
      throw new Error('INVALID_STORAGE_TARGETS_RESPONSE: Expected targets array');
    }
    return raw.targets.map(validateStorageTarget);
  }

  function validatePinnedFolder(item: unknown, index: number): PinnedFolderDto {
    if (!item || typeof item !== 'object') {
      throw new Error(`INVALID_PINNED_FOLDERS_RESPONSE: Invalid folder at index ${index}`);
    }
    const raw = item as Record<string, unknown>;
    if (!isPositiveSafeInteger(raw.folder_id)) {
      throw new Error(`INVALID_PINNED_FOLDERS_RESPONSE: Invalid folder_id at index ${index}`);
    }
    if (!isNonNegativeSafeInteger(raw.position)) {
      throw new Error(`INVALID_PINNED_FOLDERS_RESPONSE: Invalid position at index ${index}`);
    }
    return { folder_id: raw.folder_id, position: raw.position };
  }

  async function fetchPinnedFolders(signal?: AbortSignal): Promise<PinnedFolderDto[]> {
    const raw = await apiClient.get<Record<string, unknown>>('/folders/pinned', {
      withCredentials: true,
      signal,
    });
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.folders)) {
      throw new Error('INVALID_PINNED_FOLDERS_RESPONSE: Expected folders array');
    }
    return raw.folders.map(validatePinnedFolder);
  }

  async function pinFolder(folderId: number, signal?: AbortSignal): Promise<void> {
    await apiClient.put(`/folders/${folderId}/pin`, null, { withCredentials: true, signal });
  }

  async function unpinFolder(folderId: number, signal?: AbortSignal): Promise<void> {
    await apiClient.delete(`/folders/${folderId}/pin`, { withCredentials: true, signal });
  }

  async function mutateBatch(body: CatalogBatch, signal: AbortSignal) {
    const result = await apiClient.post<{
      items: { id: number; kind: string; updated_at?: string }[];
    }>('/tree/batch', body, { withCredentials: true, signal });
    if (
      !Array.isArray(result?.items) ||
      result.items.length !== body.items.length ||
      body.items.some(
        (item, i) => item.kind !== result.items[i]?.kind || item.id !== result.items[i]?.id,
      )
    )
      throw new Error('Resposta de lote inválida. Atualize a lista.');
    return result.items;
  }

  async function updateFile(fileId: number, request: UpdateFileRequest) {
    const body: Record<string, unknown> = {};
    if (request.encryptedName !== undefined) body['encrypted_name'] = request.encryptedName;
    if (request.nameHash !== undefined) body['name_hash'] = request.nameHash;
    if (request.previousEncryptedName !== undefined)
      body['previous_encrypted_name'] = request.previousEncryptedName;
    if (request.encryptedNameFdk !== undefined)
      body['encrypted_name_fdk'] = request.encryptedNameFdk;
    if (request.folderId !== undefined) body['folder_id'] = request.folderId;
    return apiClient.put<{ updated_at?: string }>(`/files/${fileId}`, body, {
      withCredentials: true,
      signal: request.signal,
    });
  }

  async function updateFolder(folderId: number, request: UpdateFolderRequest) {
    const body: Record<string, unknown> = {};
    if (request.encryptedName !== undefined) body['encrypted_name'] = request.encryptedName;
    if (request.nameHash !== undefined) body['name_hash'] = request.nameHash;
    if (request.previousEncryptedName !== undefined)
      body['previous_encrypted_name'] = request.previousEncryptedName;
    if (request.parentId !== undefined) body['parent_id'] = request.parentId;
    if (request.encryptedIcon !== undefined) body['encrypted_icon'] = request.encryptedIcon;
    return apiClient.put<{ updated_at?: string }>(`/folders/${folderId}`, body, {
      withCredentials: true,
      signal: request.signal,
    });
  }

  async function trashFile(fileId: number, signal?: AbortSignal): Promise<void> {
    await apiClient.delete(`/files/${fileId}`, { withCredentials: true, signal });
  }

  async function trashFolder(folderId: number, signal?: AbortSignal): Promise<void> {
    await apiClient.delete(`/folders/${folderId}?protect_uploads=1`, {
      withCredentials: true,
      signal,
    });
  }

  async function batchTrashFiles(fileIds: readonly number[], signal?: AbortSignal): Promise<void> {
    if (fileIds.length === 0) return;
    await apiClient.request('/files/batch-delete', {
      method: 'DELETE',
      body: { file_ids: [...fileIds] },
      withCredentials: true,
      signal,
    });
  }

  async function batchTrashFolders(
    folderIds: readonly number[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (folderIds.length === 0) return;
    await apiClient.request('/folders/batch-delete?protect_uploads=1', {
      method: 'DELETE',
      body: { folder_ids: [...folderIds] },
      withCredentials: true,
      signal,
    });
  }

  async function fetchTrash(
    signal?: AbortSignal,
    page?: { cursor?: TrashCursor; preview?: number },
  ): Promise<TrashResponse> {
    const query = page?.cursor
      ? `?after_file=${page.cursor.file}&after_folder=${page.cursor.folder}`
      : page?.preview !== undefined
        ? `?page_size=100&preview_folder=${page.preview}`
        : '';
    const raw = await apiClient.get<Record<string, unknown>>('/trash' + query, {
      withCredentials: true,
      signal,
    });
    if (!raw || typeof raw !== 'object') {
      throw new Error('INVALID_TRASH_RESPONSE: Response must be a JSON object');
    }
    if (!Array.isArray(raw.folders) || !Array.isArray(raw.files)) {
      throw new Error('INVALID_TRASH_RESPONSE: folders and files must be arrays');
    }
    const file = raw.next_file ?? 0,
      folder = raw.next_folder ?? 0;
    if (
      !isNonNegativeSafeInteger(file) ||
      !isNonNegativeSafeInteger(folder) ||
      (page?.cursor &&
        ((file && (!page.cursor.file || file <= page.cursor.file)) ||
          (folder && (!page.cursor.folder || folder <= page.cursor.folder))))
    )
      throw new Error('INVALID_TRASH_RESPONSE: invalid cursor');
    if (
      (file && !raw.files.some((item) => item?.id === file)) ||
      (folder && !raw.folders.some((item) => item?.id === folder))
    )
      throw new Error('INVALID_TRASH_RESPONSE: cursor missing from page');
    return {
      ...(file || folder ? { next: { file, folder } } : {}),
      folders: raw.folders.map(validateFolderDto),
      files: raw.files.map(validateTrashFileDto),
    };
  }

  async function restoreFile(
    fileId: number,
    signal?: AbortSignal,
    name?: RestoreName,
  ): Promise<void> {
    const body = name
      ? {
          encrypted_name: name.encryptedName,
          name_hash: name.nameHash,
          ...(name.encryptedNameFdk !== undefined && { encrypted_name_fdk: name.encryptedNameFdk }),
        }
      : {};
    await apiClient.post(`/files/${fileId}/restore`, body, { withCredentials: true, signal });
  }

  async function restoreFolder(
    folderId: number,
    signal?: AbortSignal,
    name?: RestoreName,
  ): Promise<void> {
    const body = name ? { encrypted_name: name.encryptedName, name_hash: name.nameHash } : {};
    await apiClient.post(`/folders/${folderId}/restore`, body, { withCredentials: true, signal });
  }

  async function hardDeleteFile(fileId: number, signal?: AbortSignal): Promise<void> {
    await apiClient.delete(`/trash/files/${fileId}`, { withCredentials: true, signal });
  }

  async function hardDeleteFolder(folderId: number, signal?: AbortSignal): Promise<void> {
    await apiClient.delete(`/trash/folders/${folderId}`, { withCredentials: true, signal });
  }

  async function batchPermanentDeleteFiles(
    fileIds: readonly number[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (fileIds.length === 0) return;
    await apiClient.request('/trash/files/batch-delete', {
      method: 'DELETE',
      body: { file_ids: [...fileIds] },
      withCredentials: true,
      signal,
    });
  }

  async function batchPermanentDeleteFolders(
    folderIds: readonly number[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (folderIds.length === 0) return;
    await apiClient.request('/trash/folders/batch-delete', {
      method: 'DELETE',
      body: { folder_ids: [...folderIds] },
      withCredentials: true,
      signal,
    });
  }

  async function emptyTrash(signal?: AbortSignal): Promise<void> {
    await apiClient.delete('/trash/empty', { withCredentials: true, signal });
  }

  async function getTrashRetention(signal?: AbortSignal): Promise<{ days: number }> {
    return apiClient.get<{ days: number }>('/users/me/trash-retention', {
      withCredentials: true,
      bypassLogout: true,
      signal,
    });
  }

  async function setTrashRetention(days: number): Promise<{ days: number }> {
    return apiClient.put<{ days: number }>(
      '/users/me/trash-retention',
      { days },
      { withCredentials: true },
    );
  }

  async function getLinkedGoogleAccounts(signal?: AbortSignal): Promise<LinkedGoogleAccountDto[]> {
    const response = await apiClient.get<{ accounts?: LinkedGoogleAccountDto[] }>(
      '/api/storage/google/accounts',
      { withCredentials: true, bypassLogout: true, signal },
    );
    return (response.accounts ?? []).map((account) => ({
      ...account,
      account_picture: normalizeAccountPicture(account.account_picture),
    }));
  }

  async function generateGoogleState(
    signal?: AbortSignal,
    accountId?: number,
  ): Promise<{ state: string }> {
    const path = '/api/storage/google/generate-state';
    const query = accountId === undefined ? '' : `?account_id=${accountId}`;
    return apiClient.get<{ state: string }>(path + query, {
      withCredentials: true,
      bypassLogout: true,
      signal,
    });
  }

  async function linkGoogleDrive(code: string, state: string): Promise<void> {
    await apiClient.post(
      '/api/storage/google/link',
      { auth_code: code, state },
      { withCredentials: true, bypassLogout: true },
    );
  }

  async function unlinkGoogleAccount(accountId: number, force = false): Promise<void> {
    await apiClient.delete(
      `/api/storage/google/accounts/${accountId}${force ? '?force=true' : ''}`,
      { withCredentials: true, bypassLogout: true },
    );
  }

  async function getExternalDownloadCredentials(
    fileId: number,
    signal?: AbortSignal,
    refresh = false,
  ): Promise<ExternalDownloadCredentials> {
    return apiClient.get<ExternalDownloadCredentials>(
      `/files/${fileId}/download${refresh ? '?refresh=true' : ''}`,
      {
        withCredentials: true,
        bypassLogout: true,
        ...(signal ? { signal } : {}),
      },
    );
  }

  async function createExternalUploadSession(fileId: number): Promise<ExternalUploadSession> {
    return apiClient.post<ExternalUploadSession>(
      `/files/${fileId}/external-upload-session`,
      {},
      { withCredentials: true, bypassLogout: true },
    );
  }

  async function finalizeExternalUpload(fileId: number, externalFileId: string): Promise<void> {
    await apiClient.post(
      `/files/${fileId}/finalize-external`,
      { external_file_id: externalFileId },
      { withCredentials: true, bypassLogout: true },
    );
  }

  async function fetchStorageTree(
    provider: 'local' | 'google_drive',
    externalStorageId: number | null,
    folderId: number | null,
    limit: number,
    offset: number,
    signal?: AbortSignal,
  ): Promise<StorageTreeResponse> {
    const params = new URLSearchParams({
      provider,
      file_limit: String(limit),
      file_offset: String(offset),
    });
    if (externalStorageId !== null) params.set('external_storage_id', String(externalStorageId));
    if (folderId !== null) params.set('folder_id', String(folderId));
    const raw = await apiClient.get<Record<string, unknown>>(
      `/api/storage/tree?${params.toString()}`,
      {
        withCredentials: true,
        bypassLogout: true,
        signal,
      },
    );
    if (!raw || typeof raw !== 'object') {
      throw new Error('INVALID_STORAGE_TREE_RESPONSE: Response must be a JSON object');
    }
    if (
      !Array.isArray(raw.folders) ||
      !Array.isArray(raw.files) ||
      typeof raw.has_more !== 'boolean'
    ) {
      throw new Error('INVALID_STORAGE_TREE_RESPONSE: Invalid tree payload');
    }
    return {
      folders: raw.folders.map(validateFolderDto),
      files: raw.files.map(validateFileDto),
      has_more: raw.has_more,
    };
  }

  async function startStorageMove(
    fileId: number,
    target: { provider: 'local' | 'google_drive'; externalStorageId: number | null },
  ): Promise<StorageMoveJobDto> {
    return apiClient.post<StorageMoveJobDto>(
      `/files/${fileId}/storage-moves`,
      {
        target_provider: target.provider,
        ...(target.externalStorageId === null
          ? {}
          : { target_external_storage_id: target.externalStorageId }),
      },
      { withCredentials: true },
    );
  }

  async function getActiveStorageMoves(
    signal?: AbortSignal,
  ): Promise<{ moves: StorageMoveJobDto[] }> {
    return apiClient.get<{ moves: StorageMoveJobDto[] }>('/storage-moves/active', {
      withCredentials: true,
      bypassLogout: true,
      signal,
    });
  }

  async function getStorageMove(moveId: number, signal?: AbortSignal): Promise<StorageMoveJobDto> {
    return apiClient.get<StorageMoveJobDto>(`/storage-moves/${moveId}`, {
      withCredentials: true,
      signal,
    });
  }

  async function pauseStorageMove(moveId: number): Promise<StorageMoveJobDto> {
    return apiClient.post<StorageMoveJobDto>(
      `/storage-moves/${moveId}/pause`,
      {},
      {
        withCredentials: true,
      },
    );
  }

  async function resumeStorageMove(moveId: number): Promise<StorageMoveJobDto> {
    return apiClient.post<StorageMoveJobDto>(
      `/storage-moves/${moveId}/resume`,
      {},
      {
        withCredentials: true,
      },
    );
  }

  async function cancelStorageMove(
    moveId: number,
    items: readonly { item_id: number; target_external_file_id: string }[] = [],
  ): Promise<StorageMoveJobDto> {
    return apiClient.request<StorageMoveJobDto>(`/storage-moves/${moveId}`, {
      method: 'DELETE',
      body: items.length > 0 ? { items } : undefined,
      withCredentials: true,
    });
  }

  async function clearStorageMove(moveId: number): Promise<void> {
    try {
      await apiClient.delete(`/storage-moves/${moveId}/clear`, { withCredentials: true });
    } catch (error) {
      if (
        !(error instanceof ApiError) ||
        error.status !== 404 ||
        (error.data as { error_code?: string } | null)?.error_code !== 'STORAGE_MOVE_NOT_FOUND'
      )
        throw error;
    }
  }

  async function reportStorageMoveFailure(
    moveId: number,
    errorCode: string,
    stage: string,
    retryable: boolean,
    items: readonly { item_id: number; target_external_file_id: string }[] = [],
  ): Promise<StorageMoveJobDto> {
    return apiClient.post<StorageMoveJobDto>(
      `/storage-moves/${moveId}/failure`,
      {
        error_code: errorCode,
        stage,
        retryable,
        ...(items.length > 0 ? { items } : {}),
      },
      { withCredentials: true },
    );
  }

  async function reportStorageMoveProgress(
    moveId: number,
    itemId: number,
    transferredBytes: number,
  ): Promise<StorageMoveJobDto> {
    return apiClient.post<StorageMoveJobDto>(
      `/storage-moves/${moveId}/progress`,
      { item_id: itemId, transferred_bytes: transferredBytes },
      { withCredentials: true },
    );
  }

  async function getStorageMoveSource(
    moveId: number,
    itemId: number,
  ): Promise<{
    provider: 'google_drive';
    external_file_id: string;
    external_storage_id: number;
    access_token: string;
    size_bytes: number;
  }> {
    return apiClient.get(`/storage-moves/${moveId}/items/${itemId}/source`, {
      withCredentials: true,
    });
  }

  async function downloadStorageMoveSourceRange(
    moveId: number,
    itemId: number,
    start: number,
    end: number,
    signal?: AbortSignal,
  ): Promise<Blob> {
    const token = authSession.getToken();
    const headers: Record<string, string> = { Range: `bytes=${start}-${end}` };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(
      `${appConfig.apiUrl}/storage-moves/${moveId}/items/${itemId}/source`,
      { headers, credentials: 'include', redirect: 'error', signal },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.blob();
  }

  async function getStorageMoveUploadedChunks(
    moveId: number,
    itemId: number,
  ): Promise<{ uploaded_chunks: number[] }> {
    return apiClient.get(`/storage-moves/${moveId}/items/${itemId}/uploaded-chunks`, {
      withCredentials: true,
    });
  }

  async function uploadStorageMoveChunk(
    moveId: number,
    itemId: number,
    chunkIndex: number,
    chunk: Blob,
    signal?: AbortSignal,
  ): Promise<{ transferred_bytes: number }> {
    const token = authSession.getToken();
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(
      `${await getUploadApiUrl()}/storage-moves/${moveId}/items/${itemId}/chunks/${chunkIndex}`,
      { method: 'PUT', headers, body: chunk, credentials: 'include', redirect: 'error', signal },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json() as Promise<{ transferred_bytes: number }>;
  }

  async function markStorageMoveTargetUploaded(
    moveId: number,
    itemId: number,
    targetExternalFileId?: string,
  ): Promise<StorageMoveJobDto> {
    return apiClient.post<StorageMoveJobDto>(
      `/storage-moves/${moveId}/items/${itemId}/target-uploaded`,
      targetExternalFileId ? { target_external_file_id: targetExternalFileId } : {},
      { withCredentials: true },
    );
  }

  async function reconcileStorageMove(moveId: number): Promise<StorageMoveJobDto> {
    return apiClient.post<StorageMoveJobDto>(
      `/storage-moves/${moveId}/reconcile`,
      {},
      {
        withCredentials: true,
      },
    );
  }

  async function createStorageMoveGoogleSession(
    moveId: number,
    itemId: number,
  ): Promise<{ session_uri: string; access_token: string }> {
    return apiClient.post(
      `/storage-moves/${moveId}/items/${itemId}/google-session`,
      {},
      {
        withCredentials: true,
      },
    );
  }

  async function completeStorageMove(moveId: number): Promise<StorageMoveJobDto> {
    return apiClient.post<StorageMoveJobDto>(
      `/storage-moves/${moveId}/complete`,
      {},
      {
        withCredentials: true,
      },
    );
  }

  async function cancelExternalUpload(fileId: number): Promise<void> {
    await apiClient.post(
      `/files/${fileId}/external-upload-cancel`,
      {},
      { withCredentials: true, bypassLogout: true },
    );
  }

  return {
    fetchTree,
    createFolder,
    fetchQuota,
    fetchStorageTargets,
    fetchPinnedFolders,
    pinFolder,
    unpinFolder,
    mutateBatch,
    updateFile,
    updateFolder,
    trashFile,
    trashFolder,
    batchTrashFiles,
    batchTrashFolders,
    fetchTrash,
    restoreFile,
    restoreFolder,
    hardDeleteFile,
    hardDeleteFolder,
    batchPermanentDeleteFiles,
    batchPermanentDeleteFolders,
    emptyTrash,
    getTrashRetention,
    setTrashRetention,
    fetchStorageTree,
    startStorageMove,
    getActiveStorageMoves,
    getStorageMove,
    pauseStorageMove,
    resumeStorageMove,
    cancelStorageMove,
    clearStorageMove,
    reportStorageMoveFailure,
    reportStorageMoveProgress,
    getStorageMoveSource,
    downloadStorageMoveSourceRange,
    getStorageMoveUploadedChunks,
    uploadStorageMoveChunk,
    markStorageMoveTargetUploaded,
    reconcileStorageMove,
    createStorageMoveGoogleSession,
    completeStorageMove,
    getLinkedGoogleAccounts,
    generateGoogleState,
    linkGoogleDrive,
    unlinkGoogleAccount,
    getExternalDownloadCredentials,
    createExternalUploadSession,
    finalizeExternalUpload,
    cancelExternalUpload,
  };
}

export const driveApi = createDriveApi();
