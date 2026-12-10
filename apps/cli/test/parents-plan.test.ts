import { describe, expect, test } from 'bun:test';
import { isCarry, planParentsImport, sheetPayment } from '../src/import/parents-plan.ts';
import type { ImportPlan, PlanTransaction } from '../src/import/plan.ts';
import { type ParentsItem, type ParentsSheet, sheetDates } from '../src/workbook/parents-workbook.ts';

// A fictional parents workbook: Sam owes you shares, you owe Sam an allowance.
const RECEIVABLE = 'asset:receivable:sam';
const AVAILABLE = 'asset:cash:debit:available';

const item = (side: ParentsItem['side'], concept: string, address: string, value: number, formula?: string): ParentsItem =>
  ({ side, concept, cell: { address, value, ...(formula ? { formula } : {}) } });
const sheet = (name: string, items: ParentsItem[]): ParentsSheet => ({ name, ...sheetDates(name)!, items });

const sheets = [
  sheet('150127', [item('THEY', 'Drill (half)', '150127!B5', 150), item('THEY', 'Streaming (half)', '150127!B6', 100), item('YOU', 'Allowance', '150127!D5', 1000)]),
  // Paid 1,000 for a net of 900: the next sheet carries the 100 they owe you.
  sheet('300127', [item('YOU', 'Allowance', '300127!D5', 1000), item('THEY', 'Lunch', '300127!B5', 100)]),
  sheet('140227', [item('THEY', 'Ajuste Quincena pasada', '140227!B5', 100), item('YOU', 'Allowance', '140227!D5', 1000)]),
];

const tx = (key: string, date: string, type: PlanTransaction['type'], lines: [string, bigint][]): PlanTransaction => ({
  key, type, effectiveDate: date, description: key, lines: lines.map(([code, amountAtoms]) => ({ account: { code }, amountAtoms })),
});
const balancePlan: ImportPlan = {
  cards: [], cycles: [], schedules: [], warnings: [], skipped: { futureDebtRows: 0, futureBalanceRows: 0, otherPeoplesFixedCharges: 0 },
  transactions: [
    // The drill was a card purchase the debt sheet already put on Sam's account.
    tx('workbook:balance:debt!H9#1', '2027-01-20', 'PURCHASE', [[RECEIVABLE, 1_500_000n], ['card', -1_500_000n]]),
    // Payments, as balance!E adjustments: 750 for 150127, and 1,000 for 300127 in two parts.
    tx('workbook:balance:balance!E5#1', '2027-01-15', 'CASH_EXPENSE', [['expense:general', 7_500_000n], [AVAILABLE, -7_500_000n]]),
    tx('workbook:balance:balance!E6#1', '2027-01-30', 'CASH_EXPENSE', [['expense:general', 6_000_000n], [AVAILABLE, -6_000_000n]]),
    tx('workbook:balance:balance!E6#2', '2027-01-30', 'CASH_EXPENSE', [['expense:general', 4_000_000n], [AVAILABLE, -4_000_000n]]),
    // 140227 owes 1,000 less the 100 carried.
    tx('workbook:balance:balance!E7#1', '2027-02-14', 'CASH_EXPENSE', [['expense:general', 9_000_000n], [AVAILABLE, -9_000_000n]]),
  ],
};
const config = { file: 'parents.xlsx', party: 'Sam', obligations: [{ concept: 'Allowance', amountMxn: 1000, days: [15, 31] }], evenOn: '2027-01-31' };
const { plan, report } = planParentsImport({ sheets, ignored: ['notes'] }, balancePlan, '2027-02-20', config, RECEIVABLE, AVAILABLE);
const byKey = (key: string) => plan.transactions.find((t) => t.key === key);
const amountOn = (t: PlanTransaction | undefined, code: string) => t?.lines.find((l) => 'code' in l.account && l.account.code === code)?.amountAtoms;

describe('sheetDates', () => {
  test('reads every way a sheet was named', () => {
    expect(sheetDates('301126')).toEqual({ startsOn: '2026-11-30', endsOn: null });
    expect(sheetDates('0611')).toEqual({ startsOn: '2023-11-06', endsOn: null });
    expect(sheetDates('60224')).toEqual({ startsOn: '2024-02-06', endsOn: null });
    expect(sheetDates('141026-301126')).toEqual({ startsOn: '2026-10-14', endsOn: '2026-11-30' });
    expect(sheetDates('0606_n_2006')).toEqual({ startsOn: '2023-06-06', endsOn: '2023-06-20' });
    expect(sheetDates('suburbua january')).toBeUndefined();
  });
});

describe('planParentsImport', () => {
  test('recognizes what the debt sheet already put on their account, named after the sheet', () => {
    expect(byKey('workbook:balance:debt!H9#1')?.description).toStartWith('Drill (half) · Sam owes you');
    expect(byKey('workbook:parents:150127!B5')).toBeUndefined();
    expect(report.recognized).toBe(1);
  });

  test('records the rest of what they owe out of your spending, and what you owe as an obligation', () => {
    expect(byKey('workbook:parents:150127!B6')?.lines.map((l) => [l.amountAtoms, l.category ?? null])).toEqual([[1_000_000n, null], [-1_000_000n, 'ADJUSTMENT']]);
    expect(byKey('workbook:parents:150127!D5')?.type).toBe('OBLIGATION_RECOGNITION');
    expect(amountOn(byKey('workbook:parents:150127!D5'), RECEIVABLE)).toBe(-10_000_000n);
  });

  test('pays what the next sheet carries, and skips the carry row itself', () => {
    expect(isCarry(sheets[2]!.items[0]!)).toBe(true);
    expect(sheetPayment(sheets[1]!, sheets[2])).toBe(10_000_000n); // net 900 + the 100 carried
    expect(byKey('workbook:parents:140227!B5')).toBeUndefined();
    expect(report.carriesSkipped).toBe(1);
  });

  test('turns the payment adjustments into settlements, even in two parts', () => {
    expect(['E5#1', 'E6#1', 'E6#2', 'E7#1'].map((cell) => byKey(`workbook:balance:balance!${cell}`)?.type))
      .toEqual(['SETTLEMENT', 'SETTLEMENT', 'SETTLEMENT', 'SETTLEMENT']);
    expect(amountOn(byKey('workbook:balance:balance!E5#1'), RECEIVABLE)).toBe(7_500_000n);
    expect(plan.warnings.map((w) => w.address)).toEqual(['parents!notes']);
  });

  test('corrects what is left on their account on the date you were even', () => {
    // After 300127 Sam owes the 100 carried; config.evenOn says you were even then.
    expect(report.correctionAtoms).toBe(-1_000_000n);
    expect(byKey('workbook:parents:even')?.effectiveDate).toBe('2027-01-31');
  });

  test('owes the configured obligations from the cutoff on', () => {
    expect(plan.schedules.map((s) => [s.concept, s.recurring?.expectedDay, s.recurring?.payeeParty, s.startsOn, s.cashAccount]))
      .toEqual([['Allowance', 15, 'Sam', '2027-02-21', AVAILABLE], ['Allowance', 31, 'Sam', '2027-02-21', AVAILABLE]]);
  });
});

describe('planParentsImport, harder cases', () => {
  const split = [
    sheet('150327', [item('THEY', 'Jacket (1/2)', '150327!B5', 500), item('YOU', 'Allowance', '150327!D5', 950)]),
    sheet('300327', [item('THEY', 'Jacket (2/2)', '300327!B5', 500), item('YOU', 'Allowance', '300327!D5', 1000), item('THEY', 'Lamp', '300327!B6', 300)]),
  ];
  const parts: ImportPlan = {
    ...balancePlan,
    transactions: [
      tx('workbook:balance:debt!H30#1', '2027-03-20', 'PURCHASE', [[RECEIVABLE, 10_000_000n], ['card', -10_000_000n]]),
      tx('workbook:balance:balance!E9#1', '2027-03-15', 'CASH_EXPENSE', [['expense:general', 4_500_000n], [AVAILABLE, -4_500_000n]]),
      // 300327 settled row by row: the allowance paid, the lamp and the jacket paid back.
      tx('workbook:balance:balance!E10#1', '2027-03-30', 'CASH_EXPENSE', [['expense:general', 10_000_000n], [AVAILABLE, -10_000_000n]]),
      tx('workbook:balance:balance!E10#2', '2027-03-30', 'INCOME', [[AVAILABLE, 3_000_000n], ['income:other', -3_000_000n]]),
      tx('workbook:balance:balance!E10#3', '2027-03-30', 'INCOME', [[AVAILABLE, 5_000_000n], ['income:other', -5_000_000n]]),
    ],
  };
  const result = planParentsImport({ sheets: split, ignored: [] }, parts, '2027-04-10', { file: config.file, party: config.party, obligations: [] }, RECEIVABLE, AVAILABLE);
  const key = (k: string) => result.plan.transactions.find((t) => t.key === k);

  test('recognizes a purchase the sheets charged in two parts', () => {
    expect(key('workbook:balance:debt!H30#1')?.description).toStartWith('Jacket (1/2) + Jacket (2/2)');
    expect(key('workbook:parents:150327!B5')).toBeUndefined();
    expect(key('workbook:parents:300327!B5')).toBeUndefined();
  });

  test('finds a payment settled row by row: what you paid, less what they paid back', () => {
    // 300327: you owe 1,000 and they owe 800, so its net is 200: paid as −1,000 + 300 + 500.
    expect(['E10#1', 'E10#2', 'E10#3'].map((cell) => key(`workbook:balance:balance!${cell}`)?.type)).toEqual(['SETTLEMENT', 'REIMBURSEMENT', 'REIMBURSEMENT']);
    expect(result.plan.warnings).toEqual([]);
  });
});
