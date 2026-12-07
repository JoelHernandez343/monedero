import { describe, expect, test } from 'bun:test';
import { missingReferences } from '../src/import/execute.ts';
import type { ImportPlan } from '../src/import/plan.ts';

const plan: ImportPlan = {
  cards: [], cycles: [], warnings: [],
  skipped: { futureDebtRows: 0, futureBalanceRows: 0, otherPeoplesFixedCharges: 0 },
  transactions: [{
    key: 'k', type: 'PURCHASE', effectiveDate: '2026-01-05', description: 'Compra',
    lines: [
      { account: { code: 'expense:general' }, amountAtoms: 10n, category: 'FOOD' },
      { account: { code: 'asset:receivable:sam' }, amountAtoms: 5n },
      { account: { card: 'Tarjeta A' }, amountAtoms: -15n },
    ],
  }],
  schedules: [{
    key: 's', type: 'RECURRING', card: 'Tarjeta A', concept: 'Streaming', status: 'ACTIVE', startsOn: '2026-01-01',
    recurring: { expectedAtoms: 10n, autoPay: true, sharedWithParty: 'Sam' }, occurrences: [],
  }],
};

describe('missingReferences', () => {
  test('lists every account, category, and party the catalog lacks', () => {
    expect(missingReferences(plan, {
      accountCodes: new Set(['expense:general']), categoryCodes: new Set(), parties: new Set(),
    })).toEqual(['ledger account asset:receivable:sam', 'category FOOD', 'party Sam']);
  });

  test('is empty when the catalog has everything', () => {
    expect(missingReferences(plan, {
      accountCodes: new Set(['expense:general', 'asset:receivable:sam']), categoryCodes: new Set(['FOOD']), parties: new Set(['Sam']),
    })).toEqual([]);
  });
});
