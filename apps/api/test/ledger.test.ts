import { describe, expect, test } from 'bun:test';
import { uuidv7 } from '../src/ids.ts';
import { imbalance } from '../src/ledger/post-transaction.ts';
import { chargeKey } from '../src/ledger/schedules.ts';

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
