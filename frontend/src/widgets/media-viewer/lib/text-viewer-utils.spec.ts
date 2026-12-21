import { describe, expect, it } from 'vitest';
import {
  decodeTextBytes,
  findTextMatches,
  isBinaryBytes,
  splitTextLines,
  tryFormatJson,
} from './text-viewer-utils';

describe('text-viewer-utils', () => {
  it('decodes valid UTF-8 with accents and emojis', () => {
    const bytes = new TextEncoder().encode('Olá mundo! 🚀\nSegunda linha');
    const decoded = decodeTextBytes(bytes);
    expect(decoded.isBinary).toBe(false);
    expect(decoded.text).toBe('Olá mundo! 🚀\nSegunda linha');
    expect(splitTextLines(decoded.text)).toEqual(['Olá mundo! 🚀', 'Segunda linha']);
  });

  it('detects binary content containing NUL bytes or excessive control bytes', () => {
    expect(isBinaryBytes(new Uint8Array([0x50, 0x4b, 0x00, 0x04]))).toBe(true);
    const decoded = decodeTextBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    expect(decoded.isBinary).toBe(true);
    expect(decoded.text).toBe('');
  });

  it('formats valid JSON and returns original text on invalid JSON', () => {
    const ok = tryFormatJson('{"a":1,"b":[2,3]}');
    expect(ok.valid).toBe(true);
    expect(ok.formatted).toContain('\n  "a": 1');

    const bad = tryFormatJson('{invalid');
    expect(bad.valid).toBe(false);
    expect(bad.formatted).toBe('{invalid');
  });

  it('finds exact offsets for every case-insensitive literal match', () => {
    const result = findTextMatches(['Alpha+alpha', 'Beta line', 'alpha two'], 'ALPHA');
    expect(result.count).toBe(3);
    expect(result.matches[0]).toEqual([
      { start: 0, end: 5, index: 0 },
      { start: 6, end: 11, index: 1 },
    ]);
    expect(result.matches[2]).toEqual([{ start: 0, end: 5, index: 2 }]);
    expect(findTextMatches(['a+b', 'aaab'], 'a+b').count).toBe(1);
    expect(findTextMatches(['Alpha'], '   ').count).toBe(0);
    expect(findTextMatches(['a'.repeat(1200)], 'a')).toMatchObject({ count: 1000, limited: true });
  });
});
