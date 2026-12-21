import { beforeEach, describe, expect, it } from 'vitest';
import { applyTheme, currentTheme, initTheme, THEME_STORAGE_KEY } from './theme';

describe('theme controller', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.setAttribute('data-theme', 'default');
  });

  it('defaults to dark ("default") when nothing is stored', () => {
    expect(initTheme()).toBe('default');
    expect(currentTheme.value).toBe('default');
    expect(document.documentElement.getAttribute('data-theme')).toBe('default');
  });

  it('restores a persisted light theme from localStorage', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'light');
    expect(initTheme()).toBe('light');
    expect(currentTheme.value).toBe('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });

  it('switches themes and persists selection', () => {
    expect(applyTheme('light')).toBe('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');

    expect(applyTheme('default')).toBe('default');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('default');
    expect(document.documentElement.getAttribute('data-theme')).toBe('default');
  });

  it('falls back to "default" when stored value is invalid', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'invalid-theme');
    expect(initTheme()).toBe('default');
    expect(currentTheme.value).toBe('default');
    expect(document.documentElement.getAttribute('data-theme')).toBe('default');
  });
});
