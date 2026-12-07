import { ref, watch } from 'vue';
import { PAPIRUS_FOLDER_COLORS, PAPIRUS_FOLDER_PALETTES } from './papirus';

const STORAGE_KEY = 'nanika.folderColor';
export const DEFAULT_FOLDER_COLOR = 'yellow';

const VALID_COLORS = new Set(PAPIRUS_FOLDER_COLORS);

function readSavedColor(): string {
  try {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
    return saved && VALID_COLORS.has(saved) ? saved : DEFAULT_FOLDER_COLOR;
  } catch {
    return DEFAULT_FOLDER_COLOR;
  }
}

export const folderColor = ref(readSavedColor());
let initialized = false;

export function initFolderColor(): string {
  if (!initialized) {
    initialized = true;
    watch(folderColor, (next) => {
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(STORAGE_KEY, next);
        }
      } catch {
        // Ignore storage errors in restricted environments.
      }
    });
  }
  return folderColor.value;
}

export function setFolderColor(next: string): string {
  const resolved = VALID_COLORS.has(next) ? next : DEFAULT_FOLDER_COLOR;
  folderColor.value = resolved;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, resolved);
    }
  } catch {
    // Ignore storage errors in restricted environments.
  }
  return resolved;
}

export function useFolderColor() {
  initFolderColor();
  return {
    folderColor,
    folderColors: PAPIRUS_FOLDER_COLORS,
    folderPalettes: PAPIRUS_FOLDER_PALETTES,
    setFolderColor,
  };
}
