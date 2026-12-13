import { parseArgs, type ParseArgsConfig } from 'node:util';
import { isRealDate } from './dates.ts';

// Argument parsing shared by every command: strict (an unknown flag is an error,
// not silently ignored), with validators for the values the API expects.

export class UsageError extends Error {}

/** A command: its help text, and what it does with its own arguments. */
export interface Command {
  usage: string;
  run: (args: string[], output: { json: boolean }) => Promise<void>;
}

type Options = NonNullable<ParseArgsConfig['options']>;

export function parse<O extends Options>(args: string[], options: O, usage: string) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(`${(error as Error).message}\n\n${usage}`);
  }
}

/** A YYYY-MM-DD option that is also a real date (not 2026-02-30). */
export function dateOption(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) return undefined;
  if (!isRealDate(value)) throw new UsageError(`${flag} must be a date as YYYY-MM-DD, got "${value}"`);
  return value;
}

export function monthOption(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) return undefined;
  if (!/^\d{4}-\d{2}$/.test(value) || !isRealDate(`${value}-01`)) throw new UsageError(`${flag} must be a month as YYYY-MM, got "${value}"`);
  return value;
}

export function positiveIntOption(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new UsageError(`${flag} must be a positive whole number, got "${value}"`);
  return number;
}

/** A whole number option that may be 0, such as an offset. */
export function wholeNumberOption(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (value.trim() === '' || !Number.isInteger(number) || number < 0) throw new UsageError(`${flag} must be a whole number (0 or more), got "${value}"`);
  return number;
}

export function required<T>(value: T | undefined, what: string, usage: string): T {
  if (value === undefined) throw new UsageError(`Missing ${what}\n\n${usage}`);
  return value;
}

/** Lowercase without accents, to match names as people type them. */
export const normalize = (text: string) => text.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();

/** The one option whose names match `wanted`, or a usage error that lists the choices. */
export function pick<T>(options: T[], wanted: string, names: (option: T) => string[], what: string): T {
  const matches = options.filter((option) => names(option).some((name) => normalize(name) === normalize(wanted)));
  if (matches.length === 1) return matches[0]!;
  const choices = options.map((option) => names(option)[0]).join(', ');
  throw new UsageError(matches.length === 0
    ? `No ${what} "${wanted}". Choose one of: ${choices}`
    : `"${wanted}" matches several ${what}s. Choose one of: ${choices}`);
}
