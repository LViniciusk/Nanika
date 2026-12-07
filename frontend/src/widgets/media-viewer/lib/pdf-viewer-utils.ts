export const MAX_PDF_PREVIEW_BYTES = 50 * 1024 * 1024;
export const MIN_PDF_ZOOM = 0.5;
export const MAX_PDF_ZOOM = 3;
export const PDF_ZOOM_STEP = 0.25;

export type PdfRotation = 0 | 90 | 180 | 270;

export function clampPdfPage(page: number, totalPages: number): number {
  if (!Number.isFinite(totalPages) || totalPages <= 0) return 1;
  if (!Number.isFinite(page)) return 1;
  return Math.min(Math.max(Math.trunc(page), 1), Math.trunc(totalPages));
}

export function clampPdfZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  const clamped = Math.min(Math.max(zoom, MIN_PDF_ZOOM), MAX_PDF_ZOOM);
  return Math.round(clamped * 100) / 100;
}

export function fitPdfZoom(availableWidth: number, pageWidth: number): number {
  return availableWidth > 0 && pageWidth > 0
    ? Math.min(availableWidth / pageWidth, MAX_PDF_ZOOM)
    : 1;
}

export function normalizePdfRotation(deg: number): PdfRotation {
  const normalized = ((Math.trunc(deg) % 360) + 360) % 360;
  if (normalized === 90 || normalized === 180 || normalized === 270) {
    return normalized;
  }
  return 0;
}

export function mapPdfErrorToMessage(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error ?? '').toLowerCase();

  if (name === 'PasswordException' || message.includes('password')) {
    return 'Este PDF é protegido por senha. Baixe o arquivo para abri-lo externamente.';
  }
  if (
    name === 'InvalidPDFException' ||
    name === 'MissingPDFException' ||
    message.includes('invalid pdf') ||
    message.includes('corrupt')
  ) {
    return 'Não foi possível carregar este PDF (arquivo inválido ou corrompido).';
  }
  return 'Não foi possível renderizar o documento PDF.';
}
