export const MAX_TEXT_PREVIEW_BYTES = 5 * 1024 * 1024;

export interface DecodedTextResult {
  text: string;
  isBinary: boolean;
}

export function isBinaryBytes(bytes: Uint8Array): boolean {
  const sampleLength = Math.min(bytes.length, 8192);
  if (sampleLength === 0) return false;
  let suspiciousControls = 0;
  for (let i = 0; i < sampleLength; i += 1) {
    const byte = bytes[i]!;
    if (byte === 0) return true;
    // Allow tab (9), LF (10), VT (11), FF (12), CR (13)
    if (byte < 32 && (byte < 9 || byte > 13)) {
      suspiciousControls += 1;
    }
  }
  return suspiciousControls / sampleLength > 0.1;
}

export function decodeTextBytes(bytes: Uint8Array): DecodedTextResult {
  if (isBinaryBytes(bytes)) {
    return { text: '', isBinary: true };
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  return { text, isBinary: false };
}

export function splitTextLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return normalized.split('\n');
}

export function tryFormatJson(text: string): { formatted: string; valid: boolean } {
  try {
    const parsed = JSON.parse(text);
    return { formatted: JSON.stringify(parsed, null, 2), valid: true };
  } catch {
    return { formatted: text, valid: false };
  }
}

export const MAX_TEXT_MATCHES = 1000;

export function findTextMatches(lines: readonly string[], query: string) {
  const needle = query.trim();
  const matches: { start: number; end: number; index: number }[][] = [];
  if (!needle) return { matches, count: 0, limited: false };
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  let count = 0;
  for (let line = 0; line < lines.length; line++) {
    for (const match of lines[line]!.matchAll(pattern)) {
      if (count === MAX_TEXT_MATCHES) return { matches, count, limited: true };
      (matches[line] ??= []).push({
        start: match.index,
        end: match.index + match[0].length,
        index: count++,
      });
    }
  }
  return { matches, count, limited: false };
}
