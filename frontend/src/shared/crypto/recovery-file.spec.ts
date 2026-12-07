import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  buildSecurityPhraseRecoveryText,
  downloadSecurityPhraseRecoveryFile,
} from './recovery-file';

describe('recovery-file', () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    URL.createObjectURL = vi.fn();
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
  });

  it('builds security phrase recovery text with exact template and CRLF endings', () => {
    const phrase = 'minha frase secreta de teste';
    const text = buildSecurityPhraseRecoveryText(phrase);

    expect(text).toContain('=== NANIKA RECOVERY ===');
    expect(text).toContain(`Sua Frase de Segurança: ${phrase}`);
    expect(text).toContain('Aviso: o Nanika usa arquitetura Zero-Knowledge.');
    expect(text).toContain('O Nanika não consegue recuperar esta frase caso ela seja perdida.');

    // Strict CRLF line endings
    expect(text.includes('\r\n')).toBe(true);
    const lines = text.split('\r\n');
    expect(lines.length).toBe(8);
    expect(lines[0]).toBe('=== NANIKA RECOVERY ===');
    expect(lines[1]).toBe('');
    expect(lines[2]).toBe('Guarde esta frase em um local seguro, preferencialmente offline.');
    expect(lines[3]).toBe('');
    expect(lines[4]).toBe(`Sua Frase de Segurança: ${phrase}`);
    expect(lines[5]).toBe('');
    expect(lines[6]).toBe('Aviso: o Nanika usa arquitetura Zero-Knowledge.');
    expect(lines[7]).toBe('O Nanika não consegue recuperar esta frase caso ela seja perdida.');

    // Exclusions
    expect(text).not.toContain('Vault Key');
    expect(text).not.toContain('Master Key');
    expect(text).not.toContain('FDK');
    expect(text).not.toContain('JWT');
    expect(text).not.toContain('Google token');
  });

  it('includes Email (Salt) and encrypted Vault Verification when provided with CRLF endings', () => {
    const text = buildSecurityPhraseRecoveryText('minha frase secreta', {
      email: 'user@nanika.app',
      vaultVerification: 'encrypted_vault_verification_blob',
    });

    expect(text.includes('\r\n')).toBe(true);
    const lines = text.split('\r\n');
    expect(lines).toEqual([
      '=== NANIKA RECOVERY ===',
      '',
      'Guarde esta frase em um local seguro, preferencialmente offline.',
      '',
      'Sua Frase de Segurança: minha frase secreta',
      'Email (Salt): user@nanika.app',
      'Vault Verification: encrypted_vault_verification_blob',
      '',
      'Aviso: o Nanika usa arquitetura Zero-Knowledge.',
      'O Nanika não consegue recuperar esta frase caso ela seja perdida.',
    ]);

    expect(text).not.toContain('Vault Key');
    expect(text).not.toContain('Master Key');
    expect(text).not.toContain('FDK');
    expect(text).not.toContain('JWT');
    expect(text).not.toContain('Google token');
  });

  it('downloads recovery file with correct filename nanika-recovery.txt and revokes object URL', () => {
    const mockAnchor = {
      href: '',
      download: '',
      click: vi.fn(),
      remove: vi.fn(),
    };

    const createElementSpy = vi
      .spyOn(document, 'createElement')
      .mockReturnValue(mockAnchor as unknown as HTMLAnchorElement);
    const appendChildSpy = vi
      .spyOn(document.body, 'appendChild')
      .mockImplementation(() => mockAnchor as any);
    const createObjectURLSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:recovery-url');
    const revokeObjectURLSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    downloadSecurityPhraseRecoveryFile('frase para download');

    expect(createElementSpy).toHaveBeenCalledWith('a');
    expect(mockAnchor.download).toBe('nanika-recovery.txt');
    expect(mockAnchor.href).toBe('blob:recovery-url');
    expect(appendChildSpy).toHaveBeenCalledWith(mockAnchor);
    expect(mockAnchor.click).toHaveBeenCalled();
    expect(mockAnchor.remove).toHaveBeenCalled();
    expect(createObjectURLSpy).toHaveBeenCalled();
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:recovery-url');
  });

  it('guarantees URL revocation even if clicking the anchor fails', () => {
    const mockAnchor = {
      href: '',
      download: '',
      click: vi.fn().mockImplementation(() => {
        throw new Error('Click blocked by browser sandbox');
      }),
      remove: vi.fn(),
    };

    vi.spyOn(document, 'createElement').mockReturnValue(mockAnchor as unknown as HTMLAnchorElement);
    vi.spyOn(document.body, 'appendChild').mockImplementation(() => mockAnchor as any);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:recovery-failure');
    const revokeObjectURLSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    expect(() => downloadSecurityPhraseRecoveryFile('frase')).toThrow(
      'Click blocked by browser sandbox',
    );
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:recovery-failure');
    expect(mockAnchor.remove).toHaveBeenCalled();
  });

  it('guarantees URL revocation even if document.createElement fails', () => {
    vi.spyOn(document, 'createElement').mockImplementation(() => {
      throw new Error('DOM allocation failure');
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:create-element-failure');
    const revokeObjectURLSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    expect(() => downloadSecurityPhraseRecoveryFile('frase')).toThrow('DOM allocation failure');
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:create-element-failure');
  });

  it('guarantees URL revocation even if appendChild fails', () => {
    const mockAnchor = {
      href: '',
      download: '',
      click: vi.fn(),
      remove: vi.fn(),
    };

    vi.spyOn(document, 'createElement').mockReturnValue(mockAnchor as unknown as HTMLAnchorElement);
    vi.spyOn(document.body, 'appendChild').mockImplementation(() => {
      throw new Error('appendChild blocked');
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:append-child-failure');
    const revokeObjectURLSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    expect(() => downloadSecurityPhraseRecoveryFile('frase')).toThrow('appendChild blocked');
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:append-child-failure');
    expect(mockAnchor.remove).toHaveBeenCalled();
  });

  it('guarantees URL revocation even if anchor.remove fails', () => {
    const mockAnchor = {
      href: '',
      download: '',
      click: vi.fn(),
      remove: vi.fn().mockImplementation(() => {
        throw new Error('remove failed');
      }),
    };

    vi.spyOn(document, 'createElement').mockReturnValue(mockAnchor as unknown as HTMLAnchorElement);
    vi.spyOn(document.body, 'appendChild').mockImplementation(() => mockAnchor as any);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:remove-failure');
    const revokeObjectURLSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    expect(() => downloadSecurityPhraseRecoveryFile('frase')).toThrow('remove failed');
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:remove-failure');
  });
});
