import { describe, expect, it } from 'bun:test';
import { ACCOUNT, type ImportPlan } from '../src/import/plan.ts';
import { planCheckingOverlay } from '../src/import/checking-plan.ts';
import { parseCheckingStatements } from '../src/import/statements-reader.ts';

function makeMoney(mxn: number) {
  return { mxn, atoms: String(Math.round(mxn * 100) * 100) };
}

function sampleCheckingFile() {
  return parseCheckingStatements({
    schemaVersion: 1,
    bank: 'acme',
    account: 'debit',
    accountType: 'checking',
    currency: 'MXN',
    statements: [
      {
        sourceFile: '2026_11.pdf',
        periodStart: '2026-11-01',
        periodEnd: '2026-11-30',
        statementDate: '2026-11-30',
        summary: {
          openingBalance: makeMoney(0),
          totalDeposits: makeMoney(20000),
          totalWithdrawals: makeMoney(5500),
          interestEarned: makeMoney(120.5),
          fees: makeMoney(0),
          closingBalance: makeMoney(14620.5),
        },
        transactions: [
          { date: '2026-11-15', description: 'Depósito SPEI Recibido de BANAMEX Transferencia entre cuentas personales', kind: 'deposit', amount: makeMoney(20000) },
          { date: '2026-11-16', description: 'Depósito en Cajita: savings_demo', kind: 'internal_transfer', amount: makeMoney(-4000), bucket: 'savings_demo' },
          { date: '2026-11-16', description: 'Depósito en Cajita: unmapped_box', kind: 'internal_transfer', amount: makeMoney(-1000), bucket: 'unmapped_box' },
          { date: '2026-11-20', description: 'Transferencia SPEI Enviado a BANAMEX', kind: 'withdrawal', amount: makeMoney(-5000) },
          { date: '2026-11-22', description: 'Transferencia SPEI a Amigo', kind: 'withdrawal', amount: makeMoney(-500) },
        ],
        reconciliation: { ok: true, warnings: [] },
      },
    ],
  });
}

function basePlan(): ImportPlan {
  return {
    cards: [{ name: 'Card A', aliases: ['A'], limitAtoms: 100_000_000n, closingDay: 3, paymentWindowDays: 20 }],
    cycles: [{ card: 'Card A', startsOn: '2026-10-04', closesOn: '2026-11-03', dueOn: '2026-11-23' }],
    schedules: [],
    transactions: [
      // Inside covered range (2026-11-01..2026-11-30): replaced by checking statement
      {
        key: 'workbook:balance:balance!B10#1',
        type: 'INCOME',
        effectiveDate: '2026-11-15',
        description: 'Income, imported',
        lines: [
          { account: { code: 'asset:cash:debit:available' }, amountAtoms: 200_000_000n },
          { account: ACCOUNT.salary, amountAtoms: -200_000_000n },
        ],
      },
      {
        key: 'workbook:balance:balance!F10#1',
        type: 'CARD_PAYMENT',
        effectiveDate: '2026-11-18',
        description: 'Payment to Card A',
        lines: [
          { account: { card: 'Card A' }, amountAtoms: 50_000_000n, cycle: { card: 'Card A', closesOn: '2026-11-03' } },
          { account: { code: 'asset:cash:debit:available' }, amountAtoms: -50_000_000n },
        ],
      },
      // After covered range (2026-12): kept from workbook
      {
        key: 'workbook:balance:balance!B11#1',
        type: 'INCOME',
        effectiveDate: '2026-12-15',
        description: 'December income, imported',
        lines: [
          { account: { code: 'asset:cash:debit:available' }, amountAtoms: 200_000_000n },
          { account: ACCOUNT.salary, amountAtoms: -200_000_000n },
        ],
      },
    ],
    warnings: [],
    skipped: { futureDebtRows: 0, futureBalanceRows: 0, otherPeoplesFixedCharges: 0 },
  };
}

describe('planCheckingOverlay', () => {
  it('replaces workbook cash rows in covered range with deposits, card payments, envelope transfers, and yields', () => {
    const { plan, report } = planCheckingOverlay(
      basePlan(),
      sampleCheckingFile(),
      '2026-12-31',
      'asset:cash:debit:available',
      { savings_demo: 'asset:cash:debit:savings' },
    );

    expect(report).toMatchObject({
      months: 1,
      workbookCashReplaced: 2,
      workbookCashKept: 1,
      deposits: 1,
      withdrawals: 1,
      cardPaymentsMatched: 1,
      envelopeTransfers: 1,
      yields: 1,
      totalYieldAtoms: 1_205_000n,
    });

    // December workbook row kept; November workbook rows replaced
    expect(plan.transactions.some((t) => t.key === 'workbook:balance:balance!B11#1')).toBe(true);
    expect(plan.transactions.some((t) => t.key === 'workbook:balance:balance!B10#1')).toBe(false);

    const salary = plan.transactions.find((t) => t.key === 'statement:acme:debit:2026-11-30#1');
    expect(salary?.type).toBe('INCOME');
    expect(salary?.lines[1]?.account).toEqual(ACCOUNT.salary);

    const envMove = plan.transactions.find((t) => t.type === 'ENVELOPE_TRANSFER');
    expect(envMove?.lines[0]).toEqual({ account: { code: 'asset:cash:debit:savings' }, amountAtoms: 40_000_000n });

    const cardPay = plan.transactions.find((t) => t.type === 'CARD_PAYMENT');
    expect(cardPay?.effectiveDate).toBe('2026-11-20');
    expect(cardPay?.lines[0]?.cycle).toEqual({ card: 'Card A', closesOn: '2026-11-03' });

    const yieldTx = plan.transactions.find((t) => t.type === 'YIELD');
    expect(yieldTx?.lines[0]?.amountAtoms).toBe(1_205_000n);
  });

  it('matches split card payments and mid-cycle prepayments using card paymentMatchers', () => {
    const file = parseCheckingStatements({
      schemaVersion: 1,
      bank: 'acme',
      account: 'debit',
      accountType: 'checking',
      currency: 'MXN',
      statements: [
        {
          sourceFile: '2026_11.pdf',
          periodStart: '2026-11-01',
          periodEnd: '2026-11-30',
          statementDate: '2026-11-30',
          summary: {
            openingBalance: makeMoney(10000),
            totalDeposits: makeMoney(0),
            totalWithdrawals: makeMoney(6000),
            closingBalance: makeMoney(4000),
          },
          transactions: [
            // Split payment #1 and #2 paying the closed 2026-11-03 cycle ($5,000 debt)
            { date: '2026-11-10', description: 'Transferencia SPEI A la cuenta 000000000000001111', kind: 'withdrawal', amount: makeMoney(-2000) },
            { date: '2026-11-12', description: 'Transferencia SPEI A la cuenta 000000000000001111', kind: 'withdrawal', amount: makeMoney(-3000) },
            // Mid-cycle prepayment after closed cycle is paid -> lands on open 2026-12-03 cycle
            { date: '2026-11-20', description: 'Transferencia SPEI A la cuenta 000000000000001111', kind: 'withdrawal', amount: makeMoney(-1000) },
          ],
          reconciliation: { ok: true, warnings: [] },
        },
      ],
    });

    const planWithDebt: ImportPlan = {
      cards: [{ name: 'Card A', aliases: ['A'], limitAtoms: 100_000_000n, closingDay: 3, paymentWindowDays: 20 }],
      cycles: [
        { card: 'Card A', startsOn: '2026-10-04', closesOn: '2026-11-03', dueOn: '2026-11-23' },
        { card: 'Card A', startsOn: '2026-11-04', closesOn: '2026-12-03', dueOn: '2026-12-23' },
      ],
      schedules: [],
      transactions: [
        {
          key: 'statement:acme:card_a:2026-11-03#1',
          type: 'PURCHASE',
          effectiveDate: '2026-10-15',
          description: 'Purchase',
          lines: [
            { account: ACCOUNT.expense, amountAtoms: 50_000_000n, category: 'GENERAL' },
            { account: { card: 'Card A' }, amountAtoms: -50_000_000n, cycle: { card: 'Card A', closesOn: '2026-11-03' } },
          ],
        },
      ],
      warnings: [],
      skipped: { futureDebtRows: 0, futureBalanceRows: 0, otherPeoplesFixedCharges: 0 },
    };

    const { plan, report } = planCheckingOverlay(
      planWithDebt,
      file,
      '2026-12-31',
      'asset:cash:debit:available',
      {},
      [{ name: 'Card A', limitMxn: 10000, paymentWindowDays: 20, workbookNames: ['A'], paymentMatchers: ['000000000000001111'] }],
    );

    expect(report?.cardPaymentsMatched).toBe(3);
    expect(report?.withdrawals).toBe(0);
    const payments = plan.transactions.filter((t) => t.type === 'CARD_PAYMENT');
    expect(payments.map((p) => p.lines[0]?.cycle?.closesOn)).toEqual(['2026-11-03', '2026-11-03', '2026-12-03']);
  });
});
