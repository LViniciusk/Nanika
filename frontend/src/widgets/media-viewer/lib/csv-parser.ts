export const MAX_TABLE_PREVIEW_BYTES = 10 * 1024 * 1024;
export const TABLE_ROW_WINDOW_STEP = 200;

export type TableDelimiter = ',' | ';' | '\t';

export function detectTableDelimiter(fileName: string, text: string): TableDelimiter {
  if (/\.tsv$/i.test(fileName.trim())) return '\t';
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  let commaCount = 0;
  let semiCount = 0;
  let tabCount = 0;
  let inQuotes = false;

  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ',') commaCount++;
      else if (ch === ';') semiCount++;
      else if (ch === '\t') tabCount++;
    }
  }

  if (tabCount > commaCount && tabCount >= semiCount && tabCount > 0) return '\t';
  if (semiCount > commaCount && semiCount > 0) return ';';
  return ',';
}

export function parseDelimitedText(source: string, delimiter: TableDelimiter): string[][] {
  const cleaned = source.startsWith('\ufeff') ? source.slice(1) : source;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (cleaned[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  while (rows.length > 0) {
    const last = rows[rows.length - 1]!;
    if (last.length === 1 && last[0] === '') {
      rows.pop();
    } else {
      break;
    }
  }

  return rows;
}

export function sortTableRows(
  rows: string[][],
  columnIndex: number,
  direction: 'asc' | 'desc',
): string[][] {
  const factor = direction === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const rawA = (a[columnIndex] ?? '').trim();
    const rawB = (b[columnIndex] ?? '').trim();

    if (rawA === '' && rawB === '') return 0;
    if (rawA === '') return 1;
    if (rawB === '') return -1;

    const numA = Number(rawA);
    const numB = Number(rawB);
    if (!Number.isNaN(numA) && !Number.isNaN(numB) && rawA !== '' && rawB !== '') {
      return (numA - numB) * factor;
    }
    return rawA.localeCompare(rawB, undefined, { numeric: true, sensitivity: 'base' }) * factor;
  });
}
