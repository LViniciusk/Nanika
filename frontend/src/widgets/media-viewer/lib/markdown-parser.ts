export type MarkdownInline =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strong'; text: string }
  | { type: 'em'; text: string }
  | { type: 'link'; label: string; href: string | null }
  | { type: 'image'; alt: string; src?: string };

export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; inlines: MarkdownInline[] }
  | { type: 'paragraph'; inlines: MarkdownInline[] }
  | { type: 'code'; lang: string; code: string }
  | { type: 'blockquote'; inlines: MarkdownInline[] }
  | { type: 'list'; ordered: boolean; items: MarkdownInline[][] }
  | { type: 'hr' };

export function sanitizeMarkdownHref(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function isInlinePng(src: string): boolean {
  const prefix = 'data:image/png;base64,';
  if (
    src.length < prefix.length + 32 ||
    src.length > 512 * 1024 ||
    !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(src)
  )
    return false;
  const header = atob(src.slice(prefix.length, prefix.length + 32));
  if (header.length < 24 || header.slice(12, 16) !== 'IHDR') return false;
  const dimensions = new DataView(Uint8Array.from(header, (byte) => byte.charCodeAt(0)).buffer);
  const width = dimensions.getUint32(16);
  const height = dimensions.getUint32(20);
  return width > 0 && height > 0 && width <= 2048 && height <= 2048;
}

export function parseMarkdownInlines(text: string): MarkdownInline[] {
  const tokens: MarkdownInline[] = [];
  const pattern =
    /!\[([^\]]*)\]\(((?:[^()]|\([^()]*\))+)\)|\[([^\]]+)\]\(((?:[^()]|\([^()]*\))+)\)|`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|_([^_]+)_/g;

  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > cursor) {
      tokens.push({ type: 'text', text: text.slice(cursor, match.index) });
    }
    if (match[1] !== undefined) {
      const src = match[2]?.trim() ?? '';
      tokens.push({
        type: 'image',
        alt: match[1].trim() || 'imagem',
        ...(isInlinePng(src) ? { src } : {}),
      });
    } else if (match[3] !== undefined && match[4] !== undefined) {
      tokens.push({
        type: 'link',
        label: match[3],
        href: sanitizeMarkdownHref(match[4]),
      });
    } else if (match[5] !== undefined) {
      tokens.push({ type: 'code', text: match[5] });
    } else if (match[6] !== undefined || match[7] !== undefined) {
      tokens.push({ type: 'strong', text: match[6] ?? match[7] ?? '' });
    } else if (match[8] !== undefined || match[9] !== undefined) {
      tokens.push({ type: 'em', text: match[8] ?? match[9] ?? '' });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) {
    tokens.push({ type: 'text', text: text.slice(cursor) });
  }
  return tokens;
}

export function parseMarkdown(source: string): MarkdownBlock[] {
  const normalized = source.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    const fenceMatch = /^```([^\s`]*)\s*$/.exec(trimmed);
    if (fenceMatch) {
      const lang = fenceMatch[1] ?? '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test((lines[i] ?? '').trim())) {
        codeLines.push(lines[i] ?? '');
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({
        type: 'heading',
        level,
        inlines: parseMarkdownInlines(headingMatch[2] ?? ''),
      });
      i++;
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test((lines[i] ?? '').trim())) {
        quoteLines.push((lines[i] ?? '').trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({
        type: 'blockquote',
        inlines: parseMarkdownInlines(quoteLines.join(' ')),
      });
      continue;
    }

    const ulMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (ulMatch) {
      const items: MarkdownInline[][] = [];
      while (i < lines.length) {
        const matchItem = /^[-*+]\s+(.+)$/.exec((lines[i] ?? '').trim());
        if (!matchItem) break;
        items.push(parseMarkdownInlines(matchItem[1] ?? ''));
        i++;
      }
      blocks.push({ type: 'list', ordered: false, items });
      continue;
    }

    const olMatch = /^\d+\.\s+(.+)$/.exec(trimmed);
    if (olMatch) {
      const items: MarkdownInline[][] = [];
      while (i < lines.length) {
        const matchItem = /^\d+\.\s+(.+)$/.exec((lines[i] ?? '').trim());
        if (!matchItem) break;
        items.push(parseMarkdownInlines(matchItem[1] ?? ''));
        i++;
      }
      blocks.push({ type: 'list', ordered: true, items });
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const nextLine = lines[i] ?? '';
      const nextTrimmed = nextLine.trim();
      if (
        !nextTrimmed ||
        /^```/.test(nextTrimmed) ||
        /^(?:-{3,}|\*{3,}|_{3,})$/.test(nextTrimmed) ||
        /^(#{1,6})\s+/.test(nextTrimmed) ||
        /^>\s?/.test(nextTrimmed) ||
        /^[-*+]\s+/.test(nextTrimmed) ||
        /^\d+\.\s+/.test(nextTrimmed)
      ) {
        break;
      }
      paraLines.push(nextTrimmed);
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push({
        type: 'paragraph',
        inlines: parseMarkdownInlines(paraLines.join(' ')),
      });
    }
  }

  return blocks;
}
