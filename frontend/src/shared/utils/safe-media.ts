export const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
]);

const RASTER_MIME_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
};

const MAX_THUMBNAIL_DATA_URL_LENGTH = 2 * 1024 * 1024;
const MAX_AVATAR_URL_LENGTH = 2048;

const SAFE_THUMBNAIL_DATA_URL_RE =
  /^data:image\/(?:webp|jpeg|png|gif|avif);base64,[A-Za-z0-9+/]+={0,2}$/i;
const SAFE_RELATIVE_URL_RE = /^\/(?!\/)[^\s"'()\\]+$/;
// Detects C0/C1 control characters and Unicode Bidirectional override/isolate formatting characters.
const UNSAFE_FILENAME_CHARS_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

export function sanitizePreviewImageBlob(blob: Blob, filename?: string): Blob {
  const baseMime = (blob.type.split(';')[0] ?? '').trim().toLowerCase();
  if (SAFE_RASTER_IMAGE_MIMES.has(baseMime)) {
    return blob;
  }

  if ((baseMime === '' || baseMime === 'application/octet-stream') && filename) {
    const cleanName = filename.trim().toLowerCase();
    const dotIndex = cleanName.lastIndexOf('.');
    const ext = dotIndex > 0 ? cleanName.slice(dotIndex + 1) : '';
    const mappedMime = RASTER_MIME_BY_EXTENSION[ext];
    if (mappedMime) {
      return new Blob([blob], { type: mappedMime });
    }
  }

  if (baseMime === 'application/octet-stream') {
    return blob;
  }

  return new Blob([blob], { type: 'application/octet-stream' });
}

export function isSafeThumbnailDataUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_THUMBNAIL_DATA_URL_LENGTH) return false;
  return SAFE_THUMBNAIL_DATA_URL_RE.test(value);
}

export function isSafeThumbnailDisplayUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (isSafeThumbnailDataUrl(trimmed as unknown)) return true;
  if (trimmed.startsWith('blob:') && !/[\s"'()\\]/.test(trimmed)) return true;
  return SAFE_RELATIVE_URL_RE.test(trimmed);
}

export function isSafeAvatarUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (isSafeThumbnailDataUrl(trimmed as unknown)) return true;
  if (trimmed.startsWith('/backend/') && SAFE_RELATIVE_URL_RE.test(trimmed)) return true;
  if (trimmed.length > MAX_AVATAR_URL_LENGTH) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function hasUnsafeFilenameChars(name: string): boolean {
  return UNSAFE_FILENAME_CHARS_RE.test(name);
}

export function safeDownloadFilename(name: string, fallback = 'arquivo'): string {
  const cleaned = Array.from(name.trim(), (character) =>
    UNSAFE_FILENAME_CHARS_RE.test(character) || /[/\\<>:"|?*]/.test(character) ? '_' : character,
  )
    .join('')
    .replace(/[. ]+$/, '');
  const filename = cleaned || fallback;
  const stem = filename.split('.', 1)[0]?.trimEnd() ?? '';
  return /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/i.test(stem)
    ? `_${filename}`
    : filename;
}

export function isValidGoogleUploadSessionUrl(url: string): boolean {
  if (typeof url !== 'string' || url.trim().length === 0) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      parsed.host === 'www.googleapis.com' &&
      !parsed.username &&
      !parsed.password &&
      !parsed.hash &&
      parsed.pathname.startsWith('/upload/drive/')
    );
  } catch {
    return false;
  }
}
