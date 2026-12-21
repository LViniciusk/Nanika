const FDK_BASE64 = /^[A-Za-z0-9+/]{43}=$/;

export function isFdkBase64(value: string): boolean {
  return FDK_BASE64.test(value);
}

export function toBase64Url(value: string): string {
  return value.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function sharePasswordHeaders(password: string): Record<string, string> {
  if (!password) return {};
  const bytes = new TextEncoder().encode(password);
  return { 'X-Share-Password-UTF8': toBase64Url(btoa(String.fromCharCode(...bytes))) };
}

export function shareFragmentFromFdk(fdkBase64: string): string {
  if (!isFdkBase64(fdkBase64)) throw new Error('Chave de criptografia do arquivo inválida.');
  return toBase64Url(fdkBase64);
}

export function fdkBytesFromShareFragment(fragment: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(fragment)) {
    throw new Error('Chave do link ausente ou inválida.');
  }
  const base64 = fragment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error('Chave do link inválida.');
  }
  if (binary.length !== 32) throw new Error('Chave do link inválida.');
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function buildShareUrl(origin: string, shareId: string, fdkBase64: string): string {
  return `${origin}/share/${shareId}#${shareFragmentFromFdk(fdkBase64)}`;
}
