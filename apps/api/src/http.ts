import { zValidator } from '@hono/zod-validator';
import type { ValidationTargets } from 'hono';
import type { z } from 'zod';

/** What a route returns for a response schema of @monedero/contract: use with `satisfies`. */
export type Body<S extends z.ZodType> = z.input<S>;

/** Atoms as the contract sends them: a string. */
export const money = (value: bigint | null | undefined): string => (value ?? 0n).toString();

export function slug(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Validates part of a request with a contract schema. A bad request answers 400
 * with the same shape as every other error ({ error, message }), saying which
 * fields are wrong.
 */
export const validator = <T extends z.ZodType, Target extends keyof ValidationTargets>(target: Target, schema: T) =>
  zValidator(target, schema, (result, c) => {
    if (result.success) return undefined;
    const message = result.error.issues.map((issue) => `${issue.path.join('.') || target}: ${issue.message}`).join('; ');
    return c.json({ error: 'INVALID_REQUEST', message }, 400);
  });
