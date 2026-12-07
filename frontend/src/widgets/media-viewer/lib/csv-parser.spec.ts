import { describe, expect, it } from 'vitest';
import { detectTableDelimiter, parseDelimitedText, sortTableRows } from './csv-parser';

describe('csv-parser', () => {
  it('parses RFC-4180 CSV with quoted commas, escaped quotes, newlines inside quotes, and BOM', () => {
    const input =
      '\ufeffnome,valor,observacao\r\n"Alice, A.",10,"linha 1\n""citado"""\r\nBruno,2,simples\r\n';
    expect(detectTableDelimiter('dados.csv', input)).toBe(',');
    expect(parseDelimitedText(input, ',')).toEqual([
      ['nome', 'valor', 'observacao'],
      ['Alice, A.', '10', 'linha 1\n"citado"'],
      ['Bruno', '2', 'simples'],
    ]);
  });

  it('detects semicolon CSV and TSV delimiters and sorts numerically or alphabetically', () => {
    expect(detectTableDelimiter('relatorio.csv', 'col1;col2\n1;2')).toBe(';');
    expect(detectTableDelimiter('planilha.tsv', 'a\tb\n1\t2')).toBe('\t');

    const rows = [
      ['Item 10', '100'],
      ['Item 2', '20'],
      ['Item 1', '3'],
    ];
    expect(sortTableRows(rows, 1, 'asc').map((r) => r[1])).toEqual(['3', '20', '100']);
    expect(sortTableRows(rows, 1, 'desc').map((r) => r[1])).toEqual(['100', '20', '3']);
  });
});
