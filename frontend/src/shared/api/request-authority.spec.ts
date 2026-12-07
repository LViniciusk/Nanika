import { describe, expect, it } from 'vitest';
import { isUrlWithinBase } from './request-authority';

describe('isUrlWithinBase', () => {
  const browserOrigin = 'https://app.example.test';

  it('accepts an exact base and descendants with a relative base', () => {
    expect(isUrlWithinBase('/backend', '/backend', browserOrigin)).toBe(true);
    expect(isUrlWithinBase('/backend/files/1', '/backend', browserOrigin)).toBe(true);
  });

  it('accepts trailing slash, query, and hash variations', () => {
    expect(isUrlWithinBase('/backend/', '/backend', browserOrigin)).toBe(true);
    expect(isUrlWithinBase('/backend/files/1?x=1#part', '/backend/', browserOrigin)).toBe(true);
  });

  it('rejects path-prefix lookalikes', () => {
    expect(isUrlWithinBase('/backend-evil/files', '/backend', browserOrigin)).toBe(false);
    expect(isUrlWithinBase('/backends/files', '/backend', browserOrigin)).toBe(false);
  });

  it('requires the exact origin for absolute bases', () => {
    const base = 'https://upload.example.test/backend';
    expect(isUrlWithinBase('https://upload.example.test/backend/files', base, browserOrigin)).toBe(
      true,
    );
    expect(
      isUrlWithinBase(
        'https://upload.example.test.attacker.test/backend/files',
        base,
        browserOrigin,
      ),
    ).toBe(false);
    expect(isUrlWithinBase('https://evil.test/backend/files', base, browserOrigin)).toBe(false);
    expect(isUrlWithinBase('http://upload.example.test/backend/files', base, browserOrigin)).toBe(
      false,
    );
    expect(
      isUrlWithinBase('https://upload.example.test:8443/backend/files', base, browserOrigin),
    ).toBe(false);
  });

  it('fails closed for malformed URLs', () => {
    expect(isUrlWithinBase('://not-a-url', '/backend', browserOrigin)).toBe(false);
    expect(isUrlWithinBase('javascript:alert(1)', '/backend', browserOrigin)).toBe(false);
  });

  it('fails closed when browserOrigin is undefined and location is unavailable', () => {
    const originalLocation = globalThis.location;
    try {
      // @ts-expect-error - simulating environment without location
      delete globalThis.location;
      expect(isUrlWithinBase('/backend', '/backend')).toBe(false);
      expect(isUrlWithinBase('/backend/files/1', '/backend')).toBe(false);
    } finally {
      globalThis.location = originalLocation;
    }
  });

  it('fails closed when explicit origin is empty string or invalid', () => {
    expect(isUrlWithinBase('/backend', '/backend', '')).toBe(false);
    expect(isUrlWithinBase('/backend', '/backend', 'not-an-origin')).toBe(false);
  });

  it('fails closed when configuredBase is empty, whitespace, or relative root', () => {
    expect(isUrlWithinBase('/backend', '', browserOrigin)).toBe(false);
    expect(isUrlWithinBase('/backend', '   ', browserOrigin)).toBe(false);
    expect(isUrlWithinBase('/backend', '/', browserOrigin)).toBe(false);
    expect(isUrlWithinBase('/login', '/backend', browserOrigin)).toBe(false);
    expect(isUrlWithinBase('/api/auth/refresh', '/backend', browserOrigin)).toBe(false);
    expect(isUrlWithinBase('/backend/login', '/backend', browserOrigin)).toBe(true);
    expect(isUrlWithinBase('/backend/api/auth/refresh', '/backend', browserOrigin)).toBe(true);
  });

  it('uses browser location origin when available and parameter is omitted', () => {
    if (typeof globalThis !== 'undefined' && globalThis.location?.origin) {
      expect(isUrlWithinBase('/backend', '/backend')).toBe(true);
    }
  });
});
