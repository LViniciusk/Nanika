import { expect, it } from 'vitest';
import { normalizeDriveName } from './drive-names';

it('validates trailing dots after trimming edge whitespace and keeps dots inside names', () => {
  expect(normalizeDriveName('  ação.txt  ')).toBe('ação.txt');
  expect(() => normalizeDriveName('relatório.  ')).toThrow('terminar com ponto');
  expect(() => normalizeDriveName(' .. ')).toThrow('não pode ser');
});
