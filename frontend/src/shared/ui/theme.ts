import { ref } from 'vue';

export type AppTheme = 'default' | 'light';

export const THEME_STORAGE_KEY = 'nanika.theme';

export const currentTheme = ref<AppTheme>('default');

function normalizeTheme(raw: unknown): AppTheme {
  return raw === 'light' ? 'light' : 'default';
}

export function applyTheme(theme: AppTheme): AppTheme {
  const next = normalizeTheme(theme);
  currentTheme.value = next;

  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-theme', next);
  }

  try {
    localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // Ignore storage failures in restricted privacy modes.
  }

  return next;
}

export function initTheme(): AppTheme {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(THEME_STORAGE_KEY);
  } catch {
    stored = null;
  }
  return applyTheme(normalizeTheme(stored));
}
