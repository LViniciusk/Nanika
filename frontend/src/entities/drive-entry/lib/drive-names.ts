import { hasUnsafeFilenameChars } from '@/shared/utils/safe-media';

export function normalizeDriveName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('O nome não pode ser vazio.');
  if (trimmed === '.' || trimmed === '..') throw new Error('O nome não pode ser "." ou "..".');
  if (trimmed.endsWith('.')) throw new Error('O nome não pode terminar com ponto.');
  if (name.includes('/') || name.includes('\\') || hasUnsafeFilenameChars(name)) {
    throw new Error('O nome contém caracteres inválidos.');
  }
  if ([...trimmed].length > 255) throw new Error('O nome deve ter no máximo 255 caracteres.');
  return trimmed;
}

export function driveNameKey(name: string): string {
  return name.trim().normalize('NFC').toLowerCase();
}
