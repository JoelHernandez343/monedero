import { describe, expect, test } from 'bun:test';
import { dateOption, monthOption, parse, pick, positiveIntOption, UsageError } from '../src/cli.ts';

describe('argument validation', () => {
  test('accepts real dates and months only', () => {
    expect(dateOption('2026-02-28', '--date')).toBe('2026-02-28');
    expect(() => dateOption('2026-02-30', '--date')).toThrow(UsageError);
    expect(() => dateOption('2026-8-4', '--until')).toThrow('--until must be a date as YYYY-MM-DD');
    expect(monthOption('2026-12', '--month')).toBe('2026-12');
    expect(() => monthOption('2026-13', '--month')).toThrow(UsageError);
    expect(dateOption(undefined, '--date')).toBeUndefined();
  });

  test('accepts positive whole numbers only', () => {
    expect(positiveIntOption('12', '--limit')).toBe(12);
    expect(() => positiveIntOption('0', '--limit')).toThrow(UsageError);
    expect(() => positiveIntOption('1.5', '--limit')).toThrow(UsageError);
  });

  test('rejects flags a command does not have', () => {
    expect(() => parse(['--all'], { limit: { type: 'string' } }, 'usage')).toThrow(UsageError);
  });
});

describe('pick', () => {
  const cards = ['Card A', 'Card B', 'Débito'];
  const names = (card: string) => [card];

  test('matches names ignoring case and accents', () => {
    expect(pick(cards, 'card a', names, 'card')).toBe('Card A');
    expect(pick(cards, 'DEBITO', names, 'card')).toBe('Débito');
  });

  test('lists the choices when nothing matches', () => {
    expect(() => pick(cards, 'C', names, 'card')).toThrow('No card "C". Choose one of: Card A, Card B, Débito');
  });
});
