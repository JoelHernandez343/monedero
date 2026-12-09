import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { planBalanceImport, type PlanTransaction } from '../src/import/plan.ts';
import type { BalanceWorkbook, CellInput, DebtRow } from '../src/workbook/balance-workbook.ts';

// The fictional versioned example, never your own workbook.json. It loads on
// first use, so setting this before planBalanceImport is enough.
process.env.MONEDERO_WORKBOOK = fileURLToPath(new URL('../../../data/workbook.example.json', import.meta.url));

const empty = (address: string): CellInput => ({ address, value: null });
const cell = (address: string, value: number, formula?: string): CellInput => ({ address, value, ...(formula ? { formula } : {}) });

function debtRow(row: number, period: string, cells: Partial<DebtRow['cells']>, subtotalDebt: number): DebtRow {
  const all = Object.fromEntries((['C', 'D', 'E', 'F', 'G', 'H', 'M'] as const)
    .map((col) => [col, cells[col] ?? empty(`debt!${col}${row}`)])) as DebtRow['cells'];
  return { row, period, account: 'A', cells: all, subtotalDebt, projected: 0 };
}

/** Two cycles of card A, a 3-installment MSI plan, two fixed charges, and two fortnights. */
const workbook: BalanceWorkbook = {
  debt: [
    debtRow(2, '2026-01-05', { C: cell('debt!C2', 130.5, '100+50.5-20'), F: cell('debt!F2', 300, 'deferred!$H$2') }, 430.5),
    debtRow(3, '2026-02-05', { C: cell('debt!C3', 10), F: cell('debt!F3', 300, 'sum(deferred!$H$2:$H$2)') }, 310),
  ],
  deferred: [{ row: 2, periods: 3, start: '2026-01-01', concept: 'TV', account: 'A', status: 'ongoing', amount: 900, perPeriod: 300 }],
  fixed: [
    { row: 2, concept: 'Streaming', card: 'A', amount: 299, day: 12, shared: 149.5, status: 'ongoing', autoPay: true },
    { row: 3, concept: 'YouTube', card: 'Someone else\'s card', amount: 319, day: 9, shared: null, status: 'ongoing', autoPay: false },
  ],
  balance: [
    {
      row: 2, date: '2026-01-15', comment: null,
      cells: {
        B: cell('balance!B2', 1000), C: cell('balance!C2', 100), D: cell('balance!D2', 0),
        E: cell('balance!E2', -50, '-50'), F: cell('balance!F2', -430.5, '-debt!$N2'),
        G: cell('balance!G2', 419.5), H: cell('balance!H2', 519.5),
      },
    },
    {
      row: 3, date: '2026-01-30', comment: null,
      cells: {
        B: cell('balance!B3', 2519.5, 'C2+G2+D2+2000'), C: cell('balance!C3', 150), D: cell('balance!D3', 0),
        E: empty('balance!E3'), F: empty('balance!F3'), G: cell('balance!G3', 2369.5), H: cell('balance!H3', 2519.5),
      },
    },
  ],
  resolve: (ref) => ({ 'deferred!H2': 300, 'debt!N2': 430.5, 'balance!C2': 100, 'balance!G2': 419.5, 'balance!D2': 0 })[ref]!,
};

const plan = planBalanceImport(workbook, '2026-12-31');
const byKey = (key: string) => plan.transactions.find((tx) => tx.key === `workbook:balance:${key}`);
const amountOn = (tx: PlanTransaction | undefined, code: string) =>
  tx?.lines.find((line) => 'code' in line.account && line.account.code === code)?.amountAtoms;

describe('planBalanceImport', () => {
  test('creates the card and its cycles from the debt rows, each starting after its row date', () => {
    expect(plan.cards.map((c) => [c.name, c.closingDay])).toEqual([['Card A', 5]]);
    // A row's date is the previous closing: the cycle closes on the next row's date.
    expect(plan.cycles[0]).toEqual({ card: 'Card A', startsOn: '2026-01-06', closesOn: '2026-02-05', dueOn: '2026-02-25' });
    // The last row closes a month later, on the card's closing day.
    expect(plan.cycles[1]).toEqual({ card: 'Card A', startsOn: '2026-02-06', closesOn: '2026-03-05', dueOn: '2026-03-25' });
  });

  test('dates the charges of a cycle on its closing, or on the cutoff while it is open', () => {
    expect(byKey('debt!C2#1')!.effectiveDate).toBe('2026-02-05');
    expect(planBalanceImport(workbook, '2026-02-20').transactions.find((tx) => tx.key === 'workbook:balance:debt!C3#1')!.effectiveDate)
      .toBe('2026-02-20');
  });

  test('splits a spending formula into one purchase per amount, keeping signs', () => {
    expect(['debt!C2#1', 'debt!C2#2', 'debt!C2#3'].map((key) => amountOn(byKey(key), 'expense:general')))
      .toEqual([1_000_000n, 505_000n, -200_000n]);
    expect(byKey('debt!C2#1')!.lines[0]!.category).toBe('GENERAL');
  });

  test('links MSI installments to their plan in period order', () => {
    expect(byKey('debt!F2#1')!.fulfills).toEqual({ scheduleKey: 'workbook:balance:deferred!A2', sequenceNo: 1 });
    expect(byKey('debt!F3#1')!.fulfills!.sequenceNo).toBe(2);
    const tv = plan.schedules.find((s) => s.concept === 'TV')!;
    // The third installment was due before the cutoff and never referenced: skipped, not pending.
    expect(tv.occurrences.map((o) => o.state)).toEqual(['SCHEDULED', 'SCHEDULED', 'SKIPPED']);
  });

  test('imports fixed charges of own cards only, with a half share', () => {
    const streaming = plan.schedules.find((s) => s.concept === 'Streaming')!;
    expect(streaming.recurring).toMatchObject({ sharedWithParty: 'Sam', shareNumerator: 1, shareDenominator: 2 });
    expect(plan.skipped.otherPeoplesFixedCharges).toBe(1);
  });

  test('links a card payment to the cycle the formula references', () => {
    const payment = byKey('balance!F2#1')!;
    expect(payment.lines[0]).toEqual({ account: { card: 'Card A' }, amountAtoms: 4_305_000n, cycle: { card: 'Card A', closesOn: '2026-02-05' } });
  });

  test('posts literal amounts in the debit formula as income and carries the rest', () => {
    expect(amountOn(byKey('balance!B3#1'), 'asset:cash:debit:available')).toBe(20_000_000n);
    expect(byKey('balance!B3#carry')).toBeUndefined(); // C2+G2+D2 is exactly the previous saving & left
  });

  test('leaves the available envelope equal to the workbook Left (G)', () => {
    const available = plan.transactions
      .flatMap((tx) => tx.lines)
      .filter((line) => 'code' in line.account && line.account.code === 'asset:cash:debit:available')
      .reduce((sum, line) => sum + line.amountAtoms, 0n);
    expect(available).toBe(23_695_000n); // balance!G3 = 2,369.50
    expect(plan.warnings).toEqual([]);
  });
});
