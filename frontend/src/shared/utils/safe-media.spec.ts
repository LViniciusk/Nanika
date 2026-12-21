import { describe, expect, it } from 'vitest';
import {
  SAFE_RASTER_IMAGE_MIMES,
  hasUnsafeFilenameChars,
  isSafeAvatarUrl,
  isSafeThumbnailDataUrl,
  isSafeThumbnailDisplayUrl,
  isValidGoogleUploadSessionUrl,
  safeDownloadFilename,
  sanitizePreviewImageBlob,
} from './safe-media';

describe('safe-media utilities', () => {
  describe('sanitizePreviewImageBlob', () => {
    it('preserves allowlisted raster image MIME types', () => {
      for (const mime of SAFE_RASTER_IMAGE_MIMES) {
        const blob = new Blob(['img'], { type: mime });
        expect(sanitizePreviewImageBlob(blob)).toBe(blob);
      }
      const withCharset = new Blob(['img'], { type: 'image/png; charset=utf-8' });
      expect(sanitizePreviewImageBlob(withCharset)).toBe(withCharset);
    });

    it('downgrades active SVG and HTML MIME types to application/octet-stream', () => {
      const svg = new Blob(['<svg onload=alert(1)>'], { type: 'image/svg+xml' });
      const html = new Blob(['<script>alert(1)</script>'], { type: 'text/html' });
      const xhtml = new Blob(['<html/>'], { type: 'application/xhtml+xml' });

      expect(sanitizePreviewImageBlob(svg, 'icon.png').type).toBe('application/octet-stream');
      expect(sanitizePreviewImageBlob(html, 'page.jpg').type).toBe('application/octet-stream');
      expect(sanitizePreviewImageBlob(xhtml).type).toBe('application/octet-stream');
    });

    it('recovers safe raster MIME from filename only when MIME is empty or octet-stream', () => {
      const unknown = new Blob(['data'], { type: '' });
      const octet = new Blob(['data'], { type: 'application/octet-stream' });

      expect(sanitizePreviewImageBlob(unknown, 'photo.webp').type).toBe('image/webp');
      expect(sanitizePreviewImageBlob(octet, 'pic.JPG').type).toBe('image/jpeg');
      expect(sanitizePreviewImageBlob(unknown, 'vector.svg').type).toBe('application/octet-stream');
      expect(sanitizePreviewImageBlob(octet, 'noext')).toBe(octet);
    });
  });

  describe('thumbnail data/display URL validation & CSS escaping', () => {
    const validPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    it('accepts valid raster base64 data URLs and rejects SVG/JS/remote URLs', () => {
      expect(isSafeThumbnailDataUrl(validPng)).toBe(true);
      expect(isSafeThumbnailDataUrl('data:image/webp;base64,UklGRg==')).toBe(true);
      expect(isSafeThumbnailDataUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false);
      expect(isSafeThumbnailDataUrl('https://evil.example/beacon.png')).toBe(false);
      expect(isSafeThumbnailDataUrl('javascript:alert(1)')).toBe(false);
      expect(isSafeThumbnailDataUrl('')).toBe(false);
      expect(isSafeThumbnailDataUrl(null)).toBe(false);
    });

    it('accepts safe data, blob, and same-origin relative API URLs for display', () => {
      expect(isSafeThumbnailDisplayUrl(validPng)).toBe(true);
      expect(isSafeThumbnailDisplayUrl('blob:http://localhost:5173/1234-5678')).toBe(true);
      expect(isSafeThumbnailDisplayUrl('/backend/pubshare/items/42/thumbnail')).toBe(true);

      expect(isSafeThumbnailDisplayUrl('//evil.example/a.png')).toBe(false);
      expect(isSafeThumbnailDisplayUrl('https://evil.example/track.png')).toBe(false);
      expect(isSafeThumbnailDisplayUrl('blob:http://x/y")background:red')).toBe(false);
      expect(isSafeThumbnailDisplayUrl('/backend/item?x=")url(https://evil)')).toBe(false);
    });
  });

  describe('avatar URL validation', () => {
    it('allows https, /backend/ relative paths, and safe raster data URLs', () => {
      expect(isSafeAvatarUrl('https://lh3.googleusercontent.com/avatar.png')).toBe(true);
      expect(isSafeAvatarUrl('/backend/users/1/avatar.png')).toBe(true);
      expect(isSafeAvatarUrl('data:image/png;base64,AAAA')).toBe(true);

      expect(isSafeAvatarUrl('javascript:alert(1)')).toBe(false);
      expect(isSafeAvatarUrl('http://insecure.example/avatar.png')).toBe(false);
      expect(isSafeAvatarUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false);
      expect(isSafeAvatarUrl('/other/path.png')).toBe(false);
      expect(isSafeAvatarUrl(`https://example.com/${'a'.repeat(2100)}`)).toBe(false);
    });
  });

  describe('filename & Google upload session URL validation', () => {
    it.each([
      ['CON', '_CON'],
      ['com1.txt', '_com1.txt'],
      ['P LPT1', 'P LPT1'],
      ['PRN', '_PRN'],
      ['nul.aux.txt', '_nul.aux.txt'],
      ['AUX.txt', '_AUX.txt'],
      ['LPT².txt', '_LPT².txt'],
      ['CONOUT$', '_CONOUT$'],
      ['COM10.txt', 'COM10.txt'],
      ['ação-😀.', 'ação-😀'],
      ['#?% ç.txt', '#_% ç.txt'],
    ])('exports %s as a Windows-compatible name', (name, expected) => {
      expect(safeDownloadFilename(name)).toBe(expected);
    });
    it('detects C0/C1 control characters and Unicode bidi overrides', () => {
      expect(hasUnsafeFilenameChars('relatorio-final.pdf')).toBe(false);
      expect(hasUnsafeFilenameChars('foto açúcar 🚀.png')).toBe(false);
      expect(hasUnsafeFilenameChars('invoice\u202Efdp.exe')).toBe(true);
      expect(hasUnsafeFilenameChars('bad\u2066name.txt')).toBe(true);
      expect(hasUnsafeFilenameChars('null\0byte.txt')).toBe(true);
      expect(hasUnsafeFilenameChars('ctrl\x1fname.txt')).toBe(true);
    });

    it('restricts Google upload session_uri to https://www.googleapis.com/upload/drive/', () => {
      expect(
        isValidGoogleUploadSessionUrl(
          'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc',
        ),
      ).toBe(true);

      expect(isValidGoogleUploadSessionUrl('http://www.googleapis.com/upload/drive/v3/files')).toBe(
        false,
      );
      expect(isValidGoogleUploadSessionUrl('https://evil.example/upload/drive/v3/files')).toBe(
        false,
      );
      expect(isValidGoogleUploadSessionUrl('https://www.googleapis.com/drive/v3/files')).toBe(
        false,
      );
      for (const authority of ['other@www.googleapis.com', 'www.googleapis.com:444']) {
        expect(isValidGoogleUploadSessionUrl(`https://${authority}/upload/drive/v3/files`)).toBe(
          false,
        );
      }
      expect(isValidGoogleUploadSessionUrl('not-a-url')).toBe(false);
    });
  });
});
