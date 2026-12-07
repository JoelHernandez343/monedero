import { describe, expect, test } from 'bun:test';
import { addMonths, today } from '../src/dates.ts';

describe('today', () => {
  test('uses the local date, not UTC', () => {
    // 22:00 local on Dec 6 is already Dec 7 in UTC west of Greenwich.
    const evening = new Date(2026, 11, 6, 22, 0);
    expect(today(evening)).toBe('2026-12-06');
  });
});

describe('addMonths', () => {
  test('clamps to the last day of shorter months', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
  });
});
