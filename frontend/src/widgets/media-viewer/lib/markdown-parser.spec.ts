import { describe, expect, it } from 'vitest';
import { parseMarkdown, sanitizeMarkdownHref } from './markdown-parser';

describe('markdown-parser', () => {
  it('allows only http and https href targets', () => {
    expect(sanitizeMarkdownHref('https://example.com/docs')).toBe('https://example.com/docs');
    expect(sanitizeMarkdownHref('http://localhost:8080/a')).toBe('http://localhost:8080/a');
    expect(sanitizeMarkdownHref('javascript:alert(1)')).toBeNull();
    expect(sanitizeMarkdownHref('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeMarkdownHref('/relative/path')).toBeNull();
  });

  it('parses headings, lists, blockquotes, fenced code, inline styles, and suppresses external images', () => {
    const blocks = parseMarkdown(
      [
        '# Título',
        '',
        'Texto com **negrito**, *itálico*, `código`, [link seguro](https://nanika.app), [xss](javascript:alert(1)) e ![foto](https://evil.test/track.png).',
        '',
        '- Item 1',
        '- Item 2',
        '',
        '> Citação importante',
        '',
        '```ts',
        'const x = 1;',
        '```',
      ].join('\n'),
    );

    expect(blocks).toEqual([
      { type: 'heading', level: 1, inlines: [{ type: 'text', text: 'Título' }] },
      {
        type: 'paragraph',
        inlines: [
          { type: 'text', text: 'Texto com ' },
          { type: 'strong', text: 'negrito' },
          { type: 'text', text: ', ' },
          { type: 'em', text: 'itálico' },
          { type: 'text', text: ', ' },
          { type: 'code', text: 'código' },
          { type: 'text', text: ', ' },
          { type: 'link', label: 'link seguro', href: 'https://nanika.app/' },
          { type: 'text', text: ', ' },
          { type: 'link', label: 'xss', href: null },
          { type: 'text', text: ' e ' },
          { type: 'image', alt: 'foto' },
          { type: 'text', text: '.' },
        ],
      },
      {
        type: 'list',
        ordered: false,
        items: [[{ type: 'text', text: 'Item 1' }], [{ type: 'text', text: 'Item 2' }]],
      },
      { type: 'blockquote', inlines: [{ type: 'text', text: 'Citação importante' }] },
      { type: 'code', lang: 'ts', code: 'const x = 1;' },
    ]);
  });
});
