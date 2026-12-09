import { describe, expect, test } from 'bun:test';
import type { BudgetMonth } from '../src/api.ts';
import { budgetLines } from '../src/commands/budget.tsx';

const december: BudgetMonth = {
  month: '2026-12', discretionary_target_atoms: '70000000', discretionary_spent_atoms: '25000000', remaining_atoms: '45000000',
  total_atoms: '120000000', alert_atoms: '160000000', over_alert: false, pays_on: '2027-01-13',
};

describe('budgetLines', () => {
  test('says what is left of the discretionary budget', () => {
    expect(budgetLines(december)).toEqual(['Discretionary spending of 2026-12: $2,500.00 of $7,000.00, $4,500.00 left']);
  });

  test('warns over the budget and past the alert', () => {
    expect(budgetLines({ ...december, discretionary_spent_atoms: '90000000', remaining_atoms: '0', total_atoms: '200000000', over_alert: true })).toEqual([
      'Discretionary spending of 2026-12: $9,000.00 of $7,000.00 (over the budget)',
      'Statements and spending of 2026-12: $20,000.00, past $16,000.00',
    ]);
  });
});
