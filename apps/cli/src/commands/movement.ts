import type { PostTransactionInput } from '@monedero/contract';
import type { Occurrence } from '../api.ts';
import { type Command, dateOption, normalize, parse, pick, required, UsageError } from '../cli.ts';
import { today } from '../dates.ts';
import { formatAtoms, parseAmountToAtoms } from '../money.ts';
import { type Catalog, type Choice, loadCatalog, record } from '../movements.ts';
import { emit } from '../output.ts';

// What every movement command shares: its common flags, turning names into
// accounts, and the report it prints.

export const COMMON_OPTIONS = {
  amount: { type: 'string' }, date: { type: 'string' }, description: { type: 'string' }, key: { type: 'string' },
} as const;

export const COMMON_HELP = `  --amount       "1200.50", "$350", or a sum such as "1200+350-50"
  --date         YYYY-MM-DD (default: today)
  --description  free text (a default describes the movement)
  --key          idempotency key: running again with the same key never records twice
  --json         the result as JSON`;

export function amountOption(value: string | undefined, usage: string): bigint {
  const text = required(value, '--amount', usage);
  const atoms = parseAmountToAtoms(text);
  if (atoms === undefined || atoms <= 0n) throw new UsageError(`--amount must be a positive amount, got "${text}"`);
  return atoms;
}

export const choose = <T extends { names: string[] }>(choices: T[], wanted: string, what: string) => pick(choices, wanted, (c) => c.names, what);

/** The choice named by a flag, or the only one there is when the flag is left out. */
export function chooseOrOnly<T extends Choice>(choices: T[], wanted: string | undefined, what: string, flag: string): T {
  if (wanted !== undefined) return choose(choices, wanted, what);
  if (choices.length === 1) return choices[0]!;
  throw new UsageError(`Give ${flag}: there is more than one ${what} (${choices.map((c) => c.label).join(', ')})`);
}

export interface MovementReport {
  transactionId: string;
  created: boolean;
  type: PostTransactionInput['type'];
  date: string;
  description: string;
  amountAtoms: bigint;
  /** The accounts involved, by name: e.g. { from: 'Debit', to: 'Savings' }. */
  details: Record<string, string>;
}

export const renderMovement = (r: MovementReport) =>
  `\n  ${r.created ? 'Recorded' : 'Already recorded'}: ${r.description}, ${formatAtoms(r.amountAtoms)} (${
    Object.entries(r.details).map(([key, value]) => `${key} ${value}`).join(', ')}, ${r.date})\n`;

/** Parses the common flags, builds the request with the catalog, sends it, and prints the report. */
export async function runMovement<const O extends Record<string, { type: 'string' | 'boolean' }>>(
  args: string[], output: { json: boolean }, usage: string, options: O,
  build: (input: {
    values: Record<keyof O | keyof typeof COMMON_OPTIONS, string | boolean | undefined>;
    catalog: Catalog; amountAtoms: bigint; date: string;
  }) => Promise<{ request: PostTransactionInput; details: Record<string, string> }>,
): Promise<void> {
  const values = parse(args, { ...COMMON_OPTIONS, ...options }, usage).values as Record<string, string | boolean | undefined>;
  const amountAtoms = amountOption(text(values.amount), usage);
  const date = dateOption(text(values.date), '--date') ?? today();
  const catalog = await loadCatalog();
  const { request, details } = await build({ values: values as never, catalog, amountAtoms, date });
  const result = await record(request);
  emit({ ...result, type: request.type, date, description: request.description, amountAtoms, details } satisfies MovementReport, output, renderMovement);
}

/** The open occurrence of a fixed charge, by concept: the one due nearest the date (open is sorted by distance). */
export function fixedChargeNamed(open: Occurrence[], wanted: string): Occurrence {
  const match = open.find((o) => normalize(o.concept) === normalize(wanted));
  if (match) return match;
  const concepts = [...new Set(open.map((o) => o.concept))];
  throw new UsageError(concepts.length === 0
    ? 'No fixed charge is waiting to be paid near that date'
    : `No fixed charge "${wanted}" waiting near that date. Choose one of: ${concepts.join(', ')}`);
}

/** A string flag from runMovement's values. */
export const text = (value: string | boolean | undefined) => (typeof value === 'string' ? value : undefined);

/** Help that starts with a subcommand: `monedero income add …`. */
export function subcommand(name: string, usage: string, run: (args: string[], output: { json: boolean }) => Promise<void>): Command {
  return {
    usage,
    async run(args, output) {
      if (args[0] !== name) throw new UsageError(usage);
      return run(args.slice(1), output);
    },
  };
}
