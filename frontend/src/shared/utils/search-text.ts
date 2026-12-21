export function normalizeSearchText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, (mark) => (/\p{Diacritic}/u.test(mark) ? '' : mark))
    .toLocaleLowerCase();
}

export function driveNameKey(name: string): string {
  return name.trim().normalize('NFC').toLowerCase();
}
