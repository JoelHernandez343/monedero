import { describe, expect, test } from 'bun:test';
import { todayIn } from '../src/dates.ts';
import { batches, retryOnConflict } from '../src/db/writes.ts';
import { uuidv7 } from '../src/ids.ts';
import { imbalance } from '../src/ledger/post-transaction.ts';
import { newCycleDates } from '../src/ledger/card-cycles.ts';
import { chargeKey, installmentOccurrences, recurringDates } from '../src/ledger/schedules.ts';
import { cardShares } from '../src/ledger/cycle-totals.ts';

describe('imbalance', () => {
  test('is zero when debits equal credits', () => {
    // MXN 1,000 purchase: 450 groceries + 150 household + 400 owed by a friend.
    const entries = [4_500_000n, 1_500_000n, 4_000_000n, -10_000_000n].map((amountAtoms) => ({ amountAtoms }));
    expect(imbalance(entries)).toBe(0n);
  });

  test('reports the difference when unbalanced', () => {
    expect(imbalance([{ amountAtoms: 10_000_000n }, { amountAtoms: -9_999_999n }])).toBe(1n);
  });

  test('stays exact beyond Number.MAX_SAFE_INTEGER', () => {
    const big = 9_007_199_254_740_993n;
    expect(imbalance([{ amountAtoms: big }, { amountAtoms: -big }])).toBe(0n);
  });
});

describe('uuidv7', () => {
  test('keeps increasing within the same millisecond', () => {
    const ids = Array.from({ length: 5_000 }, () => uuidv7());
    expect(ids.every((id, i) => i === 0 || (ids[i - 1] ?? '') < id)).toBe(true);
  });

  test('has version 7 and the RFC 4122 variant', () => {
    expect(uuidv7()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test('sorts by creation time', () => {
    const earlier = uuidv7(Date.parse('2026-11-01T00:00:00Z'));
    const later = uuidv7(Date.parse('2026-11-02T00:00:00Z'));
    expect(earlier < later).toBe(true);
  });
});

describe('chargeKey', () => {
  test('keeps the original key on the first attempt', () => {
    expect(chargeKey('plan', 2, 0)).toBe('schedule:plan#2');
  });

  test('gives each attempt after a reversal its own key', () => {
    expect(chargeKey('plan', 2, 1)).toBe('schedule:plan#2/1');
    expect(chargeKey('plan', 2, 2)).toBe('schedule:plan#2/2');
  });
});

describe('recurringDates', () => {
  const rule = { starts_on: '2027-01-20', ends_on: null, cadence: 'MONTHLY', expected_day: 31 };

  test('starts on the first expected day on or after the start, clamped to the month', () => {
    expect(recurringDates(rule, undefined, '2027-04-30')).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
  });

  test('continues after the last occurrence and stops at the end of the rule', () => {
    expect(recurringDates({ ...rule, ends_on: '2027-05-15' }, '2027-03-31', '2027-12-31')).toEqual(['2027-04-30']);
  });

  test('starts a yearly rule on its expected day, this year or the next', () => {
    expect(recurringDates({ ...rule, cadence: 'YEARLY', expected_day: 25 }, undefined, '2028-12-31')).toEqual(['2027-01-25', '2028-01-25']);
    expect(recurringDates({ ...rule, cadence: 'YEARLY', expected_day: 10 }, undefined, '2028-12-31')).toEqual(['2028-01-10']);
  });
});

describe('newCycleDates', () => {
  const terms = { closingDay: 5, paymentWindowDays: 20 };

  test('spans a month up to the closing day, due after the payment window', () => {
    expect(newCycleDates([], terms, '2027-07-20')).toEqual({ starts_on: '2027-07-06', closes_on: '2027-08-05', due_on: '2027-08-25' });
  });

  test('fits between known cycles', () => {
    const known = [{ starts_on: '2027-06-06', closes_on: '2027-07-08', due_on: '2027-07-28' }];
    expect(newCycleDates(known, terms, '2027-07-20').starts_on).toBe('2027-07-09');
  });
});

describe('installmentOccurrences', () => {
  test('splits in whole cents and leaves the rest to the last', () => {
    // MXN 1,000 in 3: 333.33 + 333.33 + 333.34.
    expect(installmentOccurrences('2027-03-10', 10_000_000n, 3, 5).map((o) => o.expectedAtoms)).toEqual([3_333_300n, 3_333_300n, 3_333_400n]);
  });

  test('charges the first on the purchase date and the next on the first day of each following cycle', () => {
    expect(installmentOccurrences('2027-03-10', 10_000_000n, 3, 5).map((o) => o.dueOn)).toEqual(['2027-03-10', '2027-04-06', '2027-05-06']);
  });
});

describe('cardShares', () => {
  const line = (role: string, amount_atoms: bigint) => ({ role, amount_atoms });

  test('keeps the counterparts of a charge paid by the card alone', () => {
    const counterparts = [line('EXPENSE', 700n), line('RECEIVABLE', 300n)];
    expect(cardShares(-1_000n, counterparts)).toEqual(counterparts);
  });

  test('scales a mixed purchase to what the card paid, leaving the cash out', () => {
    // 100 of food: 60 on the card, 40 in cash.
    expect(cardShares(-600_000n, [line('EXPENSE', 1_000_000n), line('ENVELOPE_AVAILABLE', -400_000n)])).toEqual([line('EXPENSE', 600_000n)]);
    // The last line absorbs the rounding.
    expect(cardShares(-100n, [line('EXPENSE', 100n), line('EXPENSE', 100n), line('EXPENSE', 100n), line('ENVELOPE_AVAILABLE', -200n)]))
      .toEqual([line('EXPENSE', 33n), line('EXPENSE', 33n), line('EXPENSE', 34n)]);
  });

  test('keeps cash that the card paid into, such as a cash withdrawal', () => {
    const counterparts = [line('ENVELOPE_AVAILABLE', 500n)];
    expect(cardShares(-500n, counterparts)).toEqual(counterparts);
  });
});

describe('retryOnConflict', () => {
  const conflict = Object.assign(new Error('could not serialize access'), { code: '40001' });
  const failing = (times: number, error: Error) => {
    let calls = 0;
    const operation = async () => {
      calls++;
      if (calls <= times) throw error;
      return 'done';
    };
    return { operation, calls: () => calls };
  };

  test('runs a write again when it lost a concurrency conflict', async () => {
    const write = failing(2, conflict);
    expect(await retryOnConflict(write.operation)).toBe('done');
    expect(write.calls()).toBe(3);
  });

  test('gives up after four attempts', async () => {
    const write = failing(10, conflict);
    await expect(retryOnConflict(write.operation)).rejects.toThrow('serialize');
    expect(write.calls()).toBe(4);
  });

  test('never repeats other errors', async () => {
    const write = failing(1, new Error('unbalanced'));
    await expect(retryOnConflict(write.operation)).rejects.toThrow('unbalanced');
    expect(write.calls()).toBe(1);
  });
});

describe('batches', () => {
  test('splits rows into batches of at most the given size', () => {
    expect(batches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(batches([], 2)).toEqual([]);
  });
});

describe('todayIn', () => {
  test('is the date in the time zone, not in UTC', () => {
    // 03:00 UTC on the 9th is 9 p.m. on the 8th in Mexico City.
    expect(todayIn('America/Mexico_City', new Date('2026-12-09T03:00:00Z'))).toBe('2026-12-08');
    expect(todayIn('UTC', new Date('2026-12-09T03:00:00Z'))).toBe('2026-12-09');
  });
});
