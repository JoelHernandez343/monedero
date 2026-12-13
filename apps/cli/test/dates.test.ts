import { describe, expect, test } from 'bun:test';
import { addMonths, isRealDate, today } from '../src/dates.ts';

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

describe('addMonths with a day', () => {
  test('moves to that day of the month, clamped to its last day', () => {
    expect(addMonths('2026-02-28', 1, 30)).toBe('2026-03-30');
    expect(addMonths('2026-01-30', 1, 30)).toBe('2026-02-28');
  });
});

describe('isRealDate', () => {
  test('accepts real dates and rejects impossible ones without throwing', () => {
    expect(isRealDate('2028-02-29')).toBe(true);
    expect(['2027-02-29', '2026-13-01', '2026-00-10', '2026-1-01', ''].map(isRealDate)).toEqual([false, false, false, false, false]);
  });
});
