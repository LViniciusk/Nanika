import manifest from '../../assets/papirus/icons.manifest.json';

export interface FolderPalette {
  back: string;
  paper: string;
  front: string;
  emblem: string;
}

const rawPlacesSvg = import.meta.glob('../../assets/papirus/places/*.svg', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const rawMimetypesUrl = import.meta.glob('../../assets/papirus/mimetypes/*.svg', {
  query: '?url',
  import: 'default',
  eager: true,
}) as Record<string, string>;

function buildLookup(globResult: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(globResult)) {
    const slash = key.lastIndexOf('/');
    const filename = slash >= 0 ? key.slice(slash + 1) : key;
    out[filename] = val;
  }
  return out;
}

export const PAPIRUS_PLACE_RAW: Readonly<Record<string, string>> = Object.freeze(
  buildLookup(rawPlacesSvg),
);

export const PAPIRUS_MIMETYPE_URLS: Readonly<Record<string, string>> = Object.freeze(
  buildLookup(rawMimetypesUrl),
);

export const PAPIRUS_FOLDER_PALETTES: Readonly<Record<string, FolderPalette>> = Object.freeze(
  manifest.folder_palettes as Record<string, FolderPalette>,
);

export const PAPIRUS_FOLDER_COLORS: readonly string[] = Object.freeze(
  Object.keys(PAPIRUS_FOLDER_PALETTES),
);

const COLOR_SET = new Set(PAPIRUS_FOLDER_COLORS);
const BASE_PALETTE = PAPIRUS_FOLDER_PALETTES.violet ?? null;
const recolorCache = new Map<string, string>();

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function svgToDataUrl(svgText: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgText)}`;
}

export function recolorPlaceSvg(filename: string, colorName = 'yellow'): string {
  const raw = PAPIRUS_PLACE_RAW[filename];
  if (!raw) return '';
  const targetColor = COLOR_SET.has(colorName) ? colorName : 'yellow';
  const cacheKey = `${filename}:${targetColor}`;
  const cached = recolorCache.get(cacheKey);
  if (cached) return cached;

  let output = raw;
  const target = PAPIRUS_FOLDER_PALETTES[targetColor];
  if (BASE_PALETTE && target && targetColor !== 'violet') {
    const replacements: Array<[string, string]> = [
      [BASE_PALETTE.back, target.back],
      [BASE_PALETTE.front, target.front],
      [BASE_PALETTE.emblem, target.emblem],
    ];
    if (BASE_PALETTE.paper && target.paper && BASE_PALETTE.paper !== target.paper) {
      replacements.push([BASE_PALETTE.paper, target.paper]);
    }
    const pattern = new RegExp(
      replacements.map(([src]) => escapeRegexLiteral(src)).join('|'),
      'gi',
    );
    const map = new Map(replacements.map(([src, dst]) => [src.toLowerCase(), dst]));
    output = raw.replace(pattern, (matched) => map.get(matched.toLowerCase()) || matched);
  }

  const url = svgToDataUrl(output);
  recolorCache.set(cacheKey, url);
  return url;
}

const EXT_TO_MIMETYPE: Readonly<Record<string, string>> = Object.freeze({
  pdf: 'application-pdf.svg',
  doc: 'application-msword.svg',
  docx: 'application-msword.svg',
  odt: 'application-msword.svg',
  xls: 'application-msexcel.svg',
  xlsx: 'application-msexcel.svg',
  ods: 'application-msexcel.svg',
  ppt: 'application-mspowerpoint.svg',
  pptx: 'application-mspowerpoint.svg',
  odp: 'application-mspowerpoint.svg',
  rtf: 'application-rtf.svg',
  epub: 'application-epub+zip.svg',
  md: 'text-markdown.svg',
  markdown: 'text-markdown.svg',
  csv: 'text-csv.svg',
  tsv: 'text-csv.svg',
  txt: 'text-plain.svg',
  log: 'text-plain.svg',
  ini: 'text-plain.svg',
  conf: 'text-plain.svg',
  cfg: 'text-plain.svg',
  env: 'text-plain.svg',
  properties: 'text-plain.svg',
  gitignore: 'text-plain.svg',
  dockerignore: 'text-plain.svg',
  editorconfig: 'text-plain.svg',
  lock: 'text-plain.svg',
  html: 'text-html.svg',
  htm: 'text-html.svg',
  css: 'text-css.svg',
  scss: 'text-css.svg',
  less: 'text-css.svg',
  js: 'application-javascript.svg',
  mjs: 'application-javascript.svg',
  cjs: 'application-javascript.svg',
  jsx: 'application-javascript.svg',
  ts: 'application-javascript.svg',
  tsx: 'application-javascript.svg',
  json: 'application-json.svg',
  jsonl: 'application-json.svg',
  yaml: 'application-yaml.svg',
  yml: 'application-yaml.svg',
  toml: 'application-toml.svg',
  xml: 'text-xml.svg',
  sql: 'application-sql.svg',
  db: 'application-sql.svg',
  sqlite: 'application-sql.svg',
  c: 'text-x-csrc.svg',
  h: 'text-x-csrc.svg',
  cpp: 'text-x-c++src.svg',
  hpp: 'text-x-c++src.svg',
  cc: 'text-x-c++src.svg',
  cxx: 'text-x-c++src.svg',
  cs: 'text-x-c++src.svg',
  py: 'text-x-python.svg',
  rs: 'text-x-rust.svg',
  go: 'text-x-go.svg',
  java: 'application-java.svg',
  kt: 'application-java.svg',
  cmake: 'text-x-cmake.svg',
  vue: 'text-x-vue.svg',
  svelte: 'text-x-vue.svg',
  sh: 'application-x-shellscript.svg',
  bash: 'application-x-shellscript.svg',
  zsh: 'application-x-shellscript.svg',
  ps1: 'application-x-shellscript.svg',
  bat: 'application-x-shellscript.svg',
  cmd: 'application-x-shellscript.svg',
  diff: 'text-x-patch.svg',
  patch: 'text-x-patch.svg',
  svg: 'image-svg+xml.svg',
  png: 'image-x-generic.svg',
  jpg: 'image-x-generic.svg',
  jpeg: 'image-x-generic.svg',
  gif: 'image-x-generic.svg',
  webp: 'image-x-generic.svg',
  avif: 'image-x-generic.svg',
  bmp: 'image-x-generic.svg',
  mp4: 'video-x-generic.svg',
  webm: 'video-x-generic.svg',
  mkv: 'video-x-generic.svg',
  mov: 'video-x-generic.svg',
  avi: 'video-x-generic.svg',
  m4v: 'video-x-generic.svg',
  ogv: 'video-x-generic.svg',
  mpg: 'video-x-generic.svg',
  mpeg: 'video-x-generic.svg',
  mp3: 'audio-x-generic.svg',
  wav: 'audio-x-generic.svg',
  ogg: 'audio-x-generic.svg',
  oga: 'audio-x-generic.svg',
  flac: 'audio-x-generic.svg',
  m4a: 'audio-x-generic.svg',
  aac: 'audio-x-generic.svg',
  opus: 'audio-x-generic.svg',
  zip: 'application-zip.svg',
  rar: 'application-zip.svg',
  tar: 'application-zip.svg',
  gz: 'application-zip.svg',
  bz2: 'application-zip.svg',
  xz: 'application-zip.svg',
  iso: 'application-zip.svg',
  '7z': 'application-7zip.svg',
  deb: 'application-vnd.debian.binary-package.svg',
  rpm: 'application-x-rpm.svg',
  pem: 'application-certificate.svg',
  crt: 'application-certificate.svg',
  ttf: 'font-x-generic.svg',
  otf: 'font-x-generic.svg',
  woff: 'font-x-generic.svg',
  woff2: 'font-x-generic.svg',
  exe: 'application-x-executable.svg',
  msi: 'application-x-executable.svg',
  appimage: 'application-x-executable.svg',
});

const FILETYPE_TO_MIMETYPE: Readonly<Record<string, string>> = Object.freeze({
  image: 'image-x-generic.svg',
  video: 'video-x-generic.svg',
  audio: 'audio-x-generic.svg',
  pdf: 'application-pdf.svg',
  doc: 'application-msword.svg',
  text: 'text-plain.svg',
  spreadsheet: 'application-msexcel.svg',
  archive: 'application-zip.svg',
  default: 'application-octet-stream.svg',
  unknown: 'application-octet-stream.svg',
});

function extractExtension(rawName: string): string {
  const base = rawName.split(/[\\/]/).at(-1)?.toLowerCase() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1);
}

export interface FolderIconCatalogItem {
  key: string;
  file: string;
  label: string;
}

export const PAPIRUS_FOLDER_ICONS: readonly FolderIconCatalogItem[] = Object.freeze([
  { key: 'folder', file: 'folder.svg', label: 'Padrão' },
  { key: 'folder-documents', file: 'folder-documents.svg', label: 'Documentos' },
  { key: 'folder-pictures', file: 'folder-pictures.svg', label: 'Imagens' },
  { key: 'folder-videos', file: 'folder-videos.svg', label: 'Vídeos' },
  { key: 'folder-music', file: 'folder-music.svg', label: 'Música' },
  { key: 'folder-download', file: 'folder-download.svg', label: 'Downloads' },
  { key: 'folder-projects', file: 'folder-projects.svg', label: 'Projetos' },
  { key: 'folder-code', file: 'folder-code.svg', label: 'Código' },
  { key: 'folder-development', file: 'folder-development.svg', label: 'Desenvolvimento' },
  { key: 'folder-git', file: 'folder-git.svg', label: 'Git' },
  { key: 'folder-books', file: 'folder-books.svg', label: 'Livros' },
  { key: 'folder-notes', file: 'folder-notes.svg', label: 'Notas' },
  { key: 'folder-games', file: 'folder-games.svg', label: 'Jogos' },
  { key: 'folder-favorites', file: 'folder-favorites.svg', label: 'Favoritos' },
  { key: 'folder-important', file: 'folder-important.svg', label: 'Importante' },
  { key: 'folder-backup', file: 'folder-backup.svg', label: 'Backup' },
  { key: 'folder-tar', file: 'folder-tar.svg', label: 'Arquivos' },
  { key: 'folder-cloud', file: 'folder-cloud.svg', label: 'Nuvem' },
  { key: 'folder-sync', file: 'folder-sync.svg', label: 'Sincronização' },
  { key: 'folder-google-drive', file: 'folder-google-drive.svg', label: 'Google Drive' },
  { key: 'folder-private', file: 'folder-private.svg', label: 'Privado' },
  { key: 'folder-locked', file: 'folder-locked.svg', label: 'Cadeado' },
]);

const FOLDER_ICON_BY_KEY = new Map(PAPIRUS_FOLDER_ICONS.map((item) => [item.key, item]));

export interface ParsedFolderIconPreset {
  iconKey: string;
  color: string;
}

export function parseFolderIconPreset(preset?: string | null): ParsedFolderIconPreset {
  const trimmed = preset?.trim() ?? '';
  if (!trimmed) {
    return { iconKey: 'folder', color: '' };
  }
  const colonIdx = trimmed.indexOf(':');
  const rawIcon = (colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed).trim();
  const rawColor = (colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : '').trim();

  const iconKey = FOLDER_ICON_BY_KEY.has(rawIcon) ? rawIcon : 'folder';
  const color = COLOR_SET.has(rawColor) ? rawColor : '';
  return { iconKey, color };
}

export function formatFolderIconPreset(iconKey: string, color?: string): string {
  const resolvedIcon = FOLDER_ICON_BY_KEY.has(iconKey) ? iconKey : 'folder';
  const resolvedColor = color && COLOR_SET.has(color) ? color : '';
  if (resolvedIcon === 'folder' && !resolvedColor) {
    return '';
  }
  if (!resolvedColor) {
    return resolvedIcon;
  }
  return `${resolvedIcon}:${resolvedColor}`;
}

export interface ResolvePapirusIconOptions {
  fileType: string;
  fileName?: string;
  open?: boolean;
  folderColor?: string;
  folderIcon?: string | null;
}

export interface ResolvedPapirusIcon {
  url: string;
  iconKey: string;
}

function mimetypeResult(filename: string): ResolvedPapirusIcon {
  const key = filename.replace(/\.svg$/i, '');
  return {
    url:
      PAPIRUS_MIMETYPE_URLS[filename] ??
      PAPIRUS_MIMETYPE_URLS['application-octet-stream.svg'] ??
      '',
    iconKey: key,
  };
}

export function resolvePapirusIcon(options: ResolvePapirusIconOptions): ResolvedPapirusIcon {
  const { fileType, fileName = '', open = false, folderColor = 'yellow', folderIcon } = options;

  // Locked vault entries intentionally mask whether an item is a folder or known file type.
  if (fileType === 'unknown') {
    return mimetypeResult('application-octet-stream.svg');
  }

  if (fileType === 'folder') {
    const parsed = parseFolderIconPreset(folderIcon);
    const placeFile =
      open && parsed.iconKey === 'folder'
        ? 'folder-open.svg'
        : PAPIRUS_PLACE_RAW[`${parsed.iconKey}.svg`]
          ? `${parsed.iconKey}.svg`
          : 'folder.svg';
    const effectiveColor = parsed.color || folderColor;
    return {
      url: recolorPlaceSvg(placeFile, effectiveColor),
      iconKey: open && parsed.iconKey === 'folder' ? 'folder-open' : parsed.iconKey,
    };
  }

  const base = fileName.split(/[\\/]/).at(-1)?.toLowerCase() ?? '';
  if (base === 'makefile' || base === 'cmakelists.txt') {
    return mimetypeResult(base === 'cmakelists.txt' ? 'text-x-cmake.svg' : 'text-x-makefile.svg');
  }
  if (base === 'readme' || base === 'readme.md' || base === 'readme.txt') {
    return mimetypeResult('text-x-readme.svg');
  }
  if (base === 'license' || base === 'license.md' || base === 'copying') {
    return mimetypeResult('text-x-copying.svg');
  }

  const ext = extractExtension(base);
  const extFile = ext ? EXT_TO_MIMETYPE[ext] : undefined;
  if (extFile && PAPIRUS_MIMETYPE_URLS[extFile]) {
    return mimetypeResult(extFile);
  }

  const fallbackFile = FILETYPE_TO_MIMETYPE[fileType] ?? 'application-octet-stream.svg';
  return mimetypeResult(fallbackFile);
}
