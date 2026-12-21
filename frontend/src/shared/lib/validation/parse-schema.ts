import { z } from 'zod';

export interface SchemaIssueSummary {
  path: string;
  message: string;
}

/**
 * Error raised when runtime data fails a Zod schema contract without echoing
 * raw field values that may contain sensitive tokens or user data.
 */
export class SchemaValidationError extends Error {
  public readonly context: string;
  public readonly issues: readonly SchemaIssueSummary[];

  constructor(context: string, issues: readonly SchemaIssueSummary[]) {
    const details = issues
      .map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message))
      .join('; ');
    super(`Validação de esquema falhou (${context}): ${details}`);
    this.name = 'SchemaValidationError';
    this.context = context;
    this.issues = issues;
  }
}

function summarizeIssues(error: z.ZodError): SchemaIssueSummary[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
}

export function parseWithSchema<T>(schema: z.ZodType<T>, data: unknown, context = 'payload'): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new SchemaValidationError(context, summarizeIssues(result.error));
  }
  return result.data;
}

export function safeParseWithSchema<T>(schema: z.ZodType<T>, data: unknown) {
  return schema.safeParse(data);
}
