import { describe, expect, it } from 'bun:test';
import { ACCOUNT, type ImportPlan } from '../src/import/plan.ts';
import type { CardDefinition } from '../src/import/config.ts';
import { planStatementsOverlay } from '../src/import/statements-plan.ts';
import { parseCreditCardStatements, type CreditCardStatementFile } from '../src/import/statements-reader.ts';

const CARD_DEFS: CardDefinition[] = [
  { name: 'Card A', limitMxn: 10000, paymentWindowDays: 20, workbookNames: ['A'], statementsFile: 'bank/card_a.json' },
  { name: 'Card B', limitMxn: 20000, paymentWindowDays: 20, workbookNames: ['B'], statementsFile: 'bank/card_b.json' },
];

function makeMoney(mxn: number) {
  return { mxn, atoms: String(Math.round(mxn * 100) * 100) };
}

function sampleStatementFile(): CreditCardStatementFile {
  return parseCreditCardStatements({
    schemaVersion: 1,
    bank: 'acme',
    account: 'card_a',
    accountType: 'credit_card',
    currency: 'MXN',
    statements: [
      {
        sourceFile: '2026_02.pdf',
        periodStart: '2026-01-04',
        periodEnd: '2026-02-04',
        dueDate: '2026-02-24',
        summary: {
          previousBalance: makeMoney(0),
          paymentToAvoidInterest: makeMoney(750),
          creditLimit: makeMoney(10000),
        },
        transactions: [
          { operationDate: '2026-01-10', postingDate: '2026-01-11', description: 'TACO SHOP', kind: 'charge', amount: makeMoney(200) },
          { operationDate: '2026-01-12', postingDate: '2026-01-13', description: 'ONLINE STORE', kind: 'charge', amount: makeMoney(300) },
          { operationDate: '2026-01-15', postingDate: '2026-01-16', description: 'LAPTOP MSI', kind: 'installment_charge', amount: makeMoney(400), installment: { current: 2, total: 6 } },
          { operationDate: '2026-01-20', postingDate: '2026-01-21', description: 'ONLINE STORE', kind: 'refund', amount: makeMoney(-150) },
          { operationDate: '2026-01-25', postingDate: '2026-01-26', description: 'PAGO INTERBANCARIO', kind: 'payment', amount: makeMoney(-500) },
        ],
        reconciliation: { ok: true, warnings: [] },
      },
      {
        sourceFile: '2026_03.pdf',
        periodStart: '2026-02-05',
        periodEnd: '2026-03-03',
        dueDate: '2026-03-23',
        summary: {
          previousBalance: makeMoney(750),
          paymentToAvoidInterest: makeMoney(120),
          creditLimit: makeMoney(10000),
        },
        transactions: [
          { operationDate: '2026-02-10', postingDate: null, description: 'METROBUS', category: 'Transporte', kind: 'charge', amount: makeMoney(120) },
        ],
        reconciliation: { ok: true, warnings: [] },
      },
    ],
  });
}

function baseWorkbookPlan(): ImportPlan {
  return {
    cards: [{ name: 'Card A', aliases: ['A'], limitAtoms: 100_000_000n, closingDay: 3, paymentWindowDays: 20 }],
    cycles: [
      { card: 'Card A', startsOn: '2025-12-04', closesOn: '2026-01-03', dueOn: '2026-01-23' },
      { card: 'Card A', startsOn: '2026-01-04', closesOn: '2026-02-03', dueOn: '2026-02-23' },
    ],
    schedules: [],
    transactions: [
      // Older cycle with no statement JSON -> must stay untouched
      {
        key: 'workbook:balance:debt!C2#1',
        type: 'PURCHASE',
        effectiveDate: '2026-01-03',
        description: 'General spending, imported',
        lines: [
          { account: ACCOUNT.expense, amountAtoms: 5_000_000n, category: 'GENERAL' },
          { account: { card: 'Card A' }, amountAtoms: -5_000_000n, cycle: { card: 'Card A', closesOn: '2026-01-03' } },
        ],
      },
      // Cycle 2026-02-03 (matches statement 2026-02-04 within ±5 days)
      {
        key: 'workbook:balance:debt!E3#1',
        type: 'PURCHASE',
        effectiveDate: '2026-02-03',
        description: 'Food, imported',
        lines: [
          { account: ACCOUNT.expense, amountAtoms: 2_000_000n, category: 'FOOD' },
          { account: { card: 'Card A' }, amountAtoms: -2_000_000n, cycle: { card: 'Card A', closesOn: '2026-02-03' } },
        ],
      },
      {
        key: 'workbook:balance:debt!H3#1',
        type: 'PURCHASE',
        effectiveDate: '2026-02-03',
        description: 'Purchase owed to you, imported',
        lines: [
          { account: { code: 'asset:receivable:sam' }, amountAtoms: 3_000_000n },
          { account: { card: 'Card A' }, amountAtoms: -3_000_000n, cycle: { card: 'Card A', closesOn: '2026-02-03' } },
        ],
      },
      {
        key: 'workbook:balance:debt!F3#1',
        type: 'PURCHASE',
        effectiveDate: '2026-02-03',
        description: 'MSI Laptop (2/6)',
        lines: [
          { account: ACCOUNT.expense, amountAtoms: 4_000_000n, category: 'MSI' },
          { account: { card: 'Card A' }, amountAtoms: -4_000_000n, cycle: { card: 'Card A', closesOn: '2026-02-03' } },
        ],
        fulfills: { scheduleKey: 'workbook:balance:deferred!A2', sequenceNo: 2 },
      },
      // Card payment pointing at the old workbook closing date 2026-02-03 -> must remap to 2026-02-04
      {
        key: 'workbook:balance:balance!F5#1',
        type: 'CARD_PAYMENT',
        effectiveDate: '2026-02-15',
        description: 'Payment to Card A',
        lines: [
          { account: { card: 'Card A' }, amountAtoms: 7_500_000n, cycle: { card: 'Card A', closesOn: '2026-02-03' } },
          { account: { code: 'asset:cash:debit:available' }, amountAtoms: -7_500_000n },
        ],
      },
    ],
    warnings: [],
    skipped: { futureDebtRows: 0, futureBalanceRows: 0, otherPeoplesFixedCharges: 0 },
  };
}

describe('planStatementsOverlay', () => {
  it('replaces matched cycles with real statement data, inherits workbook hints, remaps payments, and adds newer cycles', () => {
    const file = sampleStatementFile();
    const { plan, report } = planStatementsOverlay(
      baseWorkbookPlan(),
      new Map([['Card A', file]]),
      CARD_DEFS,
      '2026-03-31',
      'asset:receivable:sam',
    );

    expect(report.cyclesReplaced).toBe(1);
    expect(report.cyclesAdded).toBe(1);
    expect(report.cyclesKeptFromWorkbook).toBe(1);
    expect(report.matchedCategories).toBe(1);
    expect(report.matchedReceivables).toBe(1);
    expect(report.matchedInstallments).toBe(1);
    // Workbook debt was 200+300+400 = 900; statement net is 200+300+400-150 = 750 -> diff -150
    expect(report.cycleDiffs).toEqual([
      {
        card: 'Card A',
        closesOn: '2026-02-04',
        statementNetAtoms: 7_500_000n,
        workbookNetAtoms: 9_000_000n,
        diffAtoms: -1_500_000n,
        reason: 'unmatched_charges',
      },
    ]);

    // 3 cycles total: old workbook 2026-01-03 + replaced 2026-02-04 + new 2026-03-03
    expect(plan.cycles.map((c) => c.closesOn)).toEqual(['2026-01-03', '2026-02-04', '2026-03-03']);

    // Card payment remapped from 2026-02-03 -> 2026-02-04
    const payment = plan.transactions.find((t) => t.type === 'CARD_PAYMENT');
    expect(payment?.lines[0]?.cycle?.closesOn).toBe('2026-02-04');

    // Old workbook cycle tx preserved; replaced synthetic txs removed; payment line from statement skipped
    expect(plan.transactions.some((t) => t.key === 'workbook:balance:debt!C2#1')).toBe(true);
    expect(plan.transactions.some((t) => t.key === 'workbook:balance:debt!E3#1')).toBe(false);

    const taco = plan.transactions.find((t) => t.description === 'TACO SHOP');
    expect(taco?.effectiveDate).toBe('2026-01-10');
    expect(taco?.lines[0]?.category).toBe('FOOD');
    expect(taco?.lines[1]?.externalRef).toBe('stmt:acme:card_a:2026-02-04#1');

    const shared = plan.transactions.find((t) => t.description === 'ONLINE STORE' && t.type === 'PURCHASE');
    expect(shared?.lines[0]?.account).toEqual({ code: 'asset:receivable:sam' });

    const msi = plan.transactions.find((t) => t.description === 'LAPTOP MSI (2/6)');
    expect(msi?.fulfills).toEqual({ scheduleKey: 'workbook:balance:deferred!A2', sequenceNo: 2 });

    const refund = plan.transactions.find((t) => t.type === 'REFUND');
    expect(refund?.lines[0]?.amountAtoms).toBe(1_500_000n);

    // Newer cycle beyond workbook uses Nu/fallback category mapping
    const metro = plan.transactions.find((t) => t.description === 'METROBUS');
    expect(metro?.lines[0]?.category).toBe('TRANSPORT');
    expect(metro?.lines[1]?.cycle?.closesOn).toBe('2026-03-03');
  });
});
