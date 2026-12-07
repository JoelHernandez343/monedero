import { z } from 'zod';

// Money travels as strings of integer atoms (1 MXN = 10,000 atoms): JSON numbers
// cannot hold every 64-bit integer, and JSON.stringify rejects bigint.
const ATOMS_PATTERN = /^-?\d+$/;

/** Atoms in a request: a string that the API reads as a bigint. */
export const atoms = z
  .string()
  .regex(ATOMS_PATTERN, 'Must be an integer number of atoms, as a string')
  .transform((value) => BigInt(value));

export const positiveAtoms = atoms.refine((value) => value > 0n, 'Must be positive');

/** Atoms in a response: kept as a string; clients convert with BigInt() when they compute. */
export const atomsText = z.string().regex(ATOMS_PATTERN);

export const isoDate = z.iso.date();
export const month = z.string().regex(/^\d{4}-\d{2}$/, 'Must be YYYY-MM');
export const id = z.uuid();

export const TRANSACTION_TYPES = [
  'PURCHASE', 'INCOME', 'YIELD', 'CARD_PAYMENT', 'REIMBURSEMENT',
  'CASH_EXPENSE', 'ENVELOPE_TRANSFER', 'REFUND', 'CORRECTION',
  'REWARD_REDEMPTION', 'OPENING_BALANCE', 'OBLIGATION_RECOGNITION',
] as const;
export const transactionType = z.enum(TRANSACTION_TYPES);
export type TransactionType = z.infer<typeof transactionType>;
