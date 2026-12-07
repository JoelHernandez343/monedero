import { describe, expect, test } from 'bun:test';
import { renderImport, type ImportReport } from '../src/commands/migrate/import.ts';
import { toJson } from '../src/output.ts';

const report: ImportReport = {
  workbook: 'balance.xlsx',
  until: '2026-01-31',
  dryRun: true,
  plan: {
    cards: ['Card A'],
    cycles: 2,
    installmentPlans: 1,
    linkedInstallments: 2,
    fixedCharges: 1,
    transactions: 3,
    transactionsByType: { PURCHASE: 2, INCOME: 1 },
    movementAtoms: 12_345_600n,
    skipped: { futureDebtRows: 0, futureBalanceRows: 1, otherPeoplesFixedCharges: 1 },
    warnings: [{ address: 'debt!C2', message: 'Formula not split' }],
  },
  pendingWorkbooks: [],
};

describe('toJson', () => {
  test('writes bigint amounts as strings of atoms', () => {
    expect(JSON.parse(toJson({ amount: 12_345_600n, nested: [{ atoms: -5n }] }))).toEqual({ amount: '12345600', nested: [{ atoms: '-5' }] });
  });

  test('keeps the whole import report', () => {
    const parsed = JSON.parse(toJson(report));
    expect(parsed.plan.movementAtoms).toBe('12345600');
    expect(parsed.plan.warnings).toEqual([{ address: 'debt!C2', message: 'Formula not split' }]);
    expect(parsed.result).toBeUndefined();
  });
});

describe('renderImport', () => {
  test('shows the plan and says a dry run sent nothing', () => {
    const text = renderImport(report);
    expect(text).toContain('balance.xlsx up to 2026-01-31:');
    expect(text).toContain('Total movement: $1,234.56');
    expect(text).toContain('debt!C2');
    expect(text).toContain('--dry-run: nothing was sent to the API.');
  });

  test('shows what an import created', () => {
    const text = renderImport({
      ...report,
      dryRun: false,
      result: {
        created: { cards: 1, cycles: 2, schedules: 2, transactions: 3 },
        existing: { cards: 0, cycles: 0, schedules: 0, transactions: 0 },
        failures: [],
      },
    });
    expect(text).toMatch(/transactions\s+3 new,\s+0 already there/);
    expect(text).not.toContain('--dry-run');
  });
});
