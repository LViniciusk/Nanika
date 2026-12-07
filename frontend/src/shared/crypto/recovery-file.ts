export interface SecurityPhraseRecoveryOptions {
  email?: string | null;
  vaultVerification?: string | null;
}

export function buildSecurityPhraseRecoveryText(
  phrase: string,
  options?: SecurityPhraseRecoveryOptions,
): string {
  const email = options?.email?.trim() || null;
  const vaultVerification = options?.vaultVerification?.trim() || null;
  const lines = [
    '=== NANIKA RECOVERY ===',
    '',
    'Guarde esta frase em um local seguro, preferencialmente offline.',
    '',
    `Sua Frase de Segurança: ${phrase}`,
  ];
  if (email) {
    lines.push(`Email (Salt): ${email}`);
  }
  if (vaultVerification) {
    lines.push(`Vault Verification: ${vaultVerification}`);
  }
  lines.push(
    '',
    'Aviso: o Nanika usa arquitetura Zero-Knowledge.',
    'O Nanika não consegue recuperar esta frase caso ela seja perdida.',
  );
  return lines.join('\r\n');
}

export function downloadSecurityPhraseRecoveryFile(
  phrase: string,
  options?: SecurityPhraseRecoveryOptions,
): void {
  const blob = new Blob([buildSecurityPhraseRecoveryText(phrase, options)], {
    type: 'text/plain;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  let anchor: HTMLAnchorElement | null = null;
  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'nanika-recovery.txt';
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    try {
      anchor?.remove();
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}
