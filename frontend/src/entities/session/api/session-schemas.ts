import { z } from 'zod';

const stringBooleanSchema = z
  .union([z.boolean(), z.literal('true'), z.literal('false')])
  .transform((value) => value === true || value === 'true');

const userIdSchema = z
  .union([z.string(), z.number()])
  .optional()
  .transform((value) => (value === undefined ? '' : String(value)));

export const sessionInfoSchema = z.object({
  id: z.string().min(1),
  created_at: z.string(),
  current: z.boolean(),
  device_label: z.string().optional(),
});

export const sessionInfoListSchema = z.array(sessionInfoSchema);

export const sessionsResponseSchema = z.object({
  sessions: sessionInfoListSchema.optional(),
});

export const jwtClaimsSchema = z
  .object({
    email: z.string().trim().min(1, 'Token JWT inválido: campo email ausente ou vazio.'),
    is_vault_initialized: stringBooleanSchema,
    user_id: userIdSchema,
    jti: z
      .unknown()
      .optional()
      .transform((value) => (typeof value === 'string' ? value : '')),
    name: z
      .unknown()
      .optional()
      .transform((value) => (typeof value === 'string' ? value : '')),
    picture: z
      .unknown()
      .optional()
      .transform((value) => (typeof value === 'string' ? value : '')),
  })
  .passthrough();

export type ValidatedJwtClaims = z.infer<typeof jwtClaimsSchema>;
