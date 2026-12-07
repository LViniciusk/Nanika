import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SchemaValidationError, parseWithSchema, safeParseWithSchema } from './parse-schema';

describe('parse-schema', () => {
  const sampleSchema = z.object({
    id: z.string().min(1),
    count: z.number().int().nonnegative(),
  });

  it('returns parsed data when input satisfies the schema', () => {
    const parsed = parseWithSchema(sampleSchema, { id: 'abc', count: 3 }, 'sample');
    expect(parsed).toEqual({ id: 'abc', count: 3 });
  });

  it('throws SchemaValidationError with path summaries and without echoing secret inputs', () => {
    const secretValue = 'super-secret-bearer-token-value';
    expect(() =>
      parseWithSchema(sampleSchema, { id: '', count: secretValue }, 'GET /sessions'),
    ).toThrow(SchemaValidationError);

    try {
      parseWithSchema(sampleSchema, { id: '', count: secretValue }, 'GET /sessions');
    } catch (error) {
      expect(error).toBeInstanceOf(SchemaValidationError);
      const err = error as SchemaValidationError;
      expect(err.context).toBe('GET /sessions');
      expect(err.issues.length).toBeGreaterThanOrEqual(2);
      expect(err.message).toContain('GET /sessions');
      expect(err.message).not.toContain(secretValue);
    }
  });

  it('exposes safeParseWithSchema without throwing on invalid data', () => {
    const failed = safeParseWithSchema(sampleSchema, { id: 123 });
    expect(failed.success).toBe(false);
    const passed = safeParseWithSchema(sampleSchema, { id: 'ok', count: 0 });
    expect(passed.success).toBe(true);
  });
});
