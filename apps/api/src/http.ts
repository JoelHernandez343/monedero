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
