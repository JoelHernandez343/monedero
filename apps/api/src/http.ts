import { z } from 'zod';

// Money travels as strings of integer atoms (1 MXN = 10,000 atoms): JSON numbers
// cannot hold every 64-bit integer, and JSON.stringify rejects bigint.
export const atoms = z
  .string()
  .regex(/^-?\d+$/, 'Must be an integer number of atoms, as a string')
  .transform((value) => BigInt(value));

export const positiveAtoms = atoms.refine((value) => value > 0n, 'Must be positive');

export const isoDate = z.iso.date();

export const money = (value: bigint | null | undefined): string => (value ?? 0n).toString();

export function slug(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}
