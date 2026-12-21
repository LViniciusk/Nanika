import { describe, it, expect } from 'vitest';
import {
  buildShareUrl,
  fdkBytesFromShareFragment,
  isFdkBase64,
  shareFragmentFromFdk,
  toBase64Url,
} from './share';

const fdk = new Uint8Array(32).fill(7);
const fdkBase64 = btoa(String.fromCharCode(...fdk));

describe('share link helpers', () => {
  it('embeds the FDK in the URL fragment and reads it back', () => {
    expect(isFdkBase64(fdkBase64)).toBe(true);
    const fragment = shareFragmentFromFdk(fdkBase64);
    expect(fragment).toBe(toBase64Url(fdkBase64));
    expect(fdkBytesFromShareFragment(fragment)).toEqual(fdk);
    expect(buildShareUrl('https://nanika.test', 'abc', fdkBase64)).toBe(
      `https://nanika.test/share/abc#${fragment}`,
    );
  });

  it('rejects malformed keys and fragments', () => {
    expect(() => shareFragmentFromFdk('bad')).toThrow(/inválida/i);
    expect(() => fdkBytesFromShareFragment('')).toThrow(/ausente|inválida/i);
    expect(() => fdkBytesFromShareFragment('AAAA')).toThrow(/inválida/i);
  });
});
