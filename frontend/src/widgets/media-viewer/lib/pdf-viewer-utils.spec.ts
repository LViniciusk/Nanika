import { describe, expect, it } from 'vitest';
import { fitPdfZoom, MAX_PDF_ZOOM } from './pdf-viewer-utils';

describe('fitPdfZoom', () => {
  it('fits a wide PDF on a narrow phone below the manual zoom minimum', () => {
    expect(fitPdfZoom(284, 800) * 800).toBeCloseTo(284);
    expect(fitPdfZoom(292, 1200) * 1200).toBeCloseTo(292);
    expect(fitPdfZoom(800, 100)).toBe(MAX_PDF_ZOOM);
  });
});
