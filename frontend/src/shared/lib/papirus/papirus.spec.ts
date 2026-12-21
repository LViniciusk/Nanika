import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FOLDER_COLOR,
  formatFolderIconPreset,
  PAPIRUS_FOLDER_PALETTES,
  parseFolderIconPreset,
  recolorPlaceSvg,
  resolvePapirusIcon,
  setFolderColor,
} from './index';

describe('papirus icon integration', () => {
  it('recolors folder SVGs to target Papirus palettes as data URLs without XSS risk', () => {
    const violetUrl = recolorPlaceSvg('folder.svg', 'violet');
    const emeraldUrl = recolorPlaceSvg('folder.svg', 'teal');
    expect(violetUrl.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    expect(emeraldUrl.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    expect(emeraldUrl).not.toBe(violetUrl);

    const decoded = decodeURIComponent(emeraldUrl);
    expect(decoded).toContain(PAPIRUS_FOLDER_PALETTES.teal!.front);
    expect(decoded).not.toContain(PAPIRUS_FOLDER_PALETTES.violet!.front);
  });

  it('masks locked vault entries as application-octet-stream and maps extensions/categories accurately', () => {
    expect(resolvePapirusIcon({ fileType: 'unknown', fileName: 'secreto.pdf' }).iconKey).toBe(
      'application-octet-stream',
    );
    expect(resolvePapirusIcon({ fileType: 'folder', folderColor: 'blue' })).toMatchObject({
      iconKey: 'folder',
    });
    expect(resolvePapirusIcon({ fileType: 'text', fileName: 'README.md' }).iconKey).toBe(
      'text-x-readme',
    );
    expect(resolvePapirusIcon({ fileType: 'text', fileName: 'notas.md' }).iconKey).toBe(
      'text-markdown',
    );
    expect(resolvePapirusIcon({ fileType: 'spreadsheet', fileName: 'dados.csv' }).iconKey).toBe(
      'text-csv',
    );
    expect(resolvePapirusIcon({ fileType: 'archive', fileName: 'backup.zip' }).iconKey).toBe(
      'application-zip',
    );
    expect(resolvePapirusIcon({ fileType: 'text', fileName: 'App.vue' }).iconKey).toBe(
      'text-x-vue',
    );
  });

  it('persists valid folder color preferences and falls back safely on invalid values', () => {
    expect(DEFAULT_FOLDER_COLOR).toBe('yellow');
    const defaultFolder = resolvePapirusIcon({ fileType: 'folder' });
    expect(defaultFolder.iconKey).toBe('folder');
    expect(decodeURIComponent(defaultFolder.url)).toContain(PAPIRUS_FOLDER_PALETTES.yellow!.front);

    expect(setFolderColor('teal')).toBe('teal');
    expect(localStorage.getItem('nanika.folderColor')).toBe('teal');

    expect(setFolderColor('nao-existe')).toBe(DEFAULT_FOLDER_COLOR);
    expect(localStorage.getItem('nanika.folderColor')).toBe(DEFAULT_FOLDER_COLOR);
  });

  it('parses, formats, and resolves custom folder icon presets with fallback and lock masking', () => {
    expect(parseFolderIconPreset('')).toEqual({ iconKey: 'folder', color: '' });
    expect(parseFolderIconPreset('folder-code')).toEqual({ iconKey: 'folder-code', color: '' });
    expect(parseFolderIconPreset('folder-code:violet')).toEqual({
      iconKey: 'folder-code',
      color: 'violet',
    });
    expect(parseFolderIconPreset('invalid-icon:not-a-color')).toEqual({
      iconKey: 'folder',
      color: '',
    });

    expect(formatFolderIconPreset('folder', '')).toBe('');
    expect(formatFolderIconPreset('folder', 'teal')).toBe('folder:teal');
    expect(formatFolderIconPreset('folder-music', '')).toBe('folder-music');
    expect(formatFolderIconPreset('folder-music', 'magenta')).toBe('folder-music:magenta');

    const customOnly = resolvePapirusIcon({
      fileType: 'folder',
      folderColor: 'blue',
      folderIcon: 'folder-code',
    });
    expect(customOnly.iconKey).toBe('folder-code');
    expect(decodeURIComponent(customOnly.url)).toContain(PAPIRUS_FOLDER_PALETTES.blue!.front);

    const customWithColor = resolvePapirusIcon({
      fileType: 'folder',
      folderColor: 'blue',
      folderIcon: 'folder-pictures:magenta',
    });
    expect(customWithColor.iconKey).toBe('folder-pictures');
    expect(decodeURIComponent(customWithColor.url)).toContain(
      PAPIRUS_FOLDER_PALETTES.magenta!.front,
    );

    const lockedMasked = resolvePapirusIcon({
      fileType: 'unknown',
      folderIcon: 'folder-pictures:magenta',
    });
    expect(lockedMasked.iconKey).toBe('application-octet-stream');
  });
});
