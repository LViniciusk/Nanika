import { describe, expect, it } from 'vitest';
import { jwtClaimsSchema, sessionInfoListSchema, sessionsResponseSchema } from './session-schemas';

describe('session-schemas', () => {
  it('validates active session lists and normalizes optional sessions responses', () => {
    const valid = sessionInfoListSchema.parse([
      { id: 'jti-1', created_at: '2026-12-01T19:00:00Z', current: true },
      { id: 'jti-2', created_at: '2026-12-01T19:05:00Z', current: false },
    ]);
    expect(valid).toHaveLength(2);
    expect(sessionsResponseSchema.parse({})).toEqual({});
    expect(() =>
      sessionInfoListSchema.parse([{ id: '', created_at: '2026-12-01T19:00:00Z', current: true }]),
    ).toThrow();
  });

  it('normalizes valid JWT claims and rejects missing email or non-boolean init flags', () => {
    const parsed = jwtClaimsSchema.parse({
      email: '  user@nanika.test ',
      is_vault_initialized: 'true',
      user_id: 42,
      name: 999,
    });

    expect(parsed.email).toBe('user@nanika.test');
    expect(parsed.is_vault_initialized).toBe(true);
    expect(parsed.user_id).toBe('42');
    expect(parsed.name).toBe('');
    expect(parsed.jti).toBe('');
    expect(parsed.picture).toBe('');

    expect(jwtClaimsSchema.safeParse({ email: '  ', is_vault_initialized: true }).success).toBe(
      false,
    );
    expect(
      jwtClaimsSchema.safeParse({ email: 'user@nanika.test', is_vault_initialized: 'yes' }).success,
    ).toBe(false);
  });
});
