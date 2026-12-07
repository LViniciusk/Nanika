const THUMBNAIL_MAX_DIMENSION = 480;
const THUMBNAIL_QUALITY = 0.65;

export async function generateThumbnail(file: File): Promise<string | null> {
  if (!file.type.startsWith('image/') && !file.type.startsWith('video/')) return null;
  if (file.type.startsWith('image/')) return generateImageThumbnail(file);
  return generateVideoThumbnail(file);
}

async function generateImageThumbnail(file: File): Promise<string | null> {
  if (typeof globalThis.createImageBitmap === 'function') {
    try {
      const bitmap = await globalThis.createImageBitmap(file);
      try {
        return renderThumbnail(bitmap, bitmap.width, bitmap.height);
      } finally {
        bitmap.close();
      }
    } catch {
      // Fall back to an <img> element for browsers with limited bitmap support.
    }
  }
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(
        renderThumbnail(
          image,
          image.naturalWidth || image.width,
          image.naturalHeight || image.height,
        ),
      );
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    image.src = url;
  });
}

export function generateVideoPrefixThumbnail(
  file: Blob,
  signal: AbortSignal,
): Promise<string | null> {
  return generateVideoThumbnail(file, { firstFrame: true, signal });
}

function generateVideoThumbnail(
  file: Blob,
  options?: { firstFrame: true; signal: AbortSignal },
): Promise<string | null> {
  if (options?.signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (value: string | null) => {
      if (finished) return;
      finished = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      options?.signal.removeEventListener('abort', cancel);
      video.onloadeddata = null;
      video.onseeked = null;
      video.onerror = null;
      video.pause?.();
      video.removeAttribute?.('src');
      video.load?.();
      URL.revokeObjectURL(url);
      resolve(value);
    };
    const cancel = () => finish(null);
    options?.signal.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(cancel, options?.firstFrame ? 3_000 : 8_000);
    video.muted = true;
    video.playsInline = true;
    video.preload = options?.firstFrame ? 'auto' : 'metadata';
    video.onloadeddata = () => {
      try {
        if (options?.firstFrame) {
          finish(renderThumbnail(video, video.videoWidth, video.videoHeight));
          return;
        }
        video.currentTime = Math.min(0.1, Math.max(0, video.duration || 0));
      } catch {
        finish(null);
      }
    };
    video.onseeked = () => finish(renderThumbnail(video, video.videoWidth, video.videoHeight));
    video.onerror = () => finish(null);
    video.src = url;
  });
}

function renderThumbnail(
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
): string | null {
  if (!sourceWidth || !sourceHeight) return null;
  const scale = Math.min(1, THUMBNAIL_MAX_DIMENSION / Math.max(sourceWidth, sourceHeight));
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  canvas.width = width;
  canvas.height = height;
  ctx.drawImage(source, 0, 0, width, height);
  try {
    return canvas.toDataURL('image/webp', THUMBNAIL_QUALITY);
  } catch {
    return null;
  }
}
