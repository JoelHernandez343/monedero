import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { executePlan, type ImportProgress, type ImportResult } from '../../import/execute.ts';
import { workbookConfig } from '../../import/config.ts';
import { planBalanceImport, type ImportPlan } from '../../import/plan.ts';
import { formatAtoms } from '../../money.ts';
import { readBalanceWorkbook } from '../../workbook/balance-workbook.ts';

/** Finds `name` in `dir`, ignoring case. */
export function findWorkbook(dir: string, name: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  const file = readdirSync(dir).find((entry) => entry.toLowerCase() === name.toLowerCase());
  return file ? join(dir, file) : undefined;
}

/** The balance workbook of an import folder, named as the workbook configuration says. */
export function balanceWorkbookPath(dir: string): string {
  const name = workbookConfig().files.balance;
  const path = findWorkbook(dir, name);
  if (!path) throw new Error(`No ${name} in ${dir}`);
  return path;
}

export async function loadPlan(dir: string, until: string): Promise<ImportPlan> {
  return planBalanceImport(await readBalanceWorkbook(balanceWorkbookPath(dir)), until);
}

/** What an import found in the workbook and, unless it was a dry run, what it created. */
export interface ImportReport {
  workbook: string;
  until: string;
  dryRun: boolean;
  plan: {
    cards: string[];
    cycles: number;
    installmentPlans: number;
    linkedInstallments: number;
    fixedCharges: number;
    transactions: number;
    transactionsByType: Record<string, number>;
    /** Sum of the positive lines of every transaction. */
    movementAtoms: bigint;
    skipped: ImportPlan['skipped'];
    warnings: ImportPlan['warnings'];
  };
  /** Other workbooks in the folder that a later importer will read. */
  pendingWorkbooks: string[];
  result?: ImportResult;
}

function planSummary(plan: ImportPlan): ImportReport['plan'] {
  const installments = plan.schedules.filter((s) => s.type === 'INSTALLMENT');
  return {
    cards: plan.cards.map((card) => card.name),
    cycles: plan.cycles.length,
    installmentPlans: installments.length,
    linkedInstallments: plan.transactions.filter((tx) => tx.fulfills).length,
    fixedCharges: plan.schedules.length - installments.length,
    transactions: plan.transactions.length,
    transactionsByType: Object.fromEntries([...Map.groupBy(plan.transactions, (tx) => tx.type)].map(([type, txs]) => [type, txs.length])),
    movementAtoms: plan.transactions
      .flatMap((tx) => tx.lines.map((line) => line.amountAtoms))
      .filter((atoms) => atoms > 0n)
      .reduce((sum, atoms) => sum + atoms, 0n),
    skipped: plan.skipped,
    warnings: plan.warnings,
  };
}

/** Plans the import of a workbook folder and, unless `dryRun`, sends it to the API. */
export async function importWorkbook(
  dir: string,
  options: { dryRun: boolean; until: string },
  onProgress: (progress: ImportProgress) => void = () => {},
): Promise<ImportReport> {
  const plan = await loadPlan(dir, options.until);
  const { files } = workbookConfig();
  const report: ImportReport = {
    workbook: files.balance,
    until: options.until,
    dryRun: options.dryRun,
    plan: planSummary(plan),
    pendingWorkbooks: files.pending.filter((name) => findWorkbook(dir, name)),
  };
  return options.dryRun ? report : { ...report, result: await executePlan(plan, onProgress) };
}

export function renderImport(report: ImportReport): string {
  const { plan, result } = report;
  const lines = [
    '',
    `${report.workbook} up to ${report.until}:`,
    `  Cards            ${plan.cards.length}  (${plan.cards.join(', ')})`,
    `  Cycles           ${plan.cycles}`,
    `  MSI              ${plan.installmentPlans} plans, ${plan.linkedInstallments} installments linked to a plan`,
    `  Fixed charges    ${plan.fixedCharges}  (${plan.skipped.otherPeoplesFixedCharges} of other people skipped)`,
    `  Transactions     ${plan.transactions}`,
    ...Object.entries(plan.transactionsByType).map(([type, count]) => `    ${type.padEnd(18)} ${String(count).padStart(5)}`),
    `  Skipped (after the cutoff date, so plans): ${plan.skipped.futureDebtRows} debt rows, ${plan.skipped.futureBalanceRows} fortnights`,
    ...(plan.warnings.length > 0
      ? ['', `  Warnings (${plan.warnings.length}):`, ...plan.warnings.map((w) => `    ${w.address.padEnd(14)} ${w.message}`)]
      : []),
    ...(report.pendingWorkbooks.length > 0 ? ['', `  ${report.pendingWorkbooks.join(' and ')}: not imported yet (a later importer will read them).`] : []),
    '',
    `  Total movement: ${formatAtoms(plan.movementAtoms)}`,
    '',
  ];
  if (!result) return [...lines, '--dry-run: nothing was sent to the API.', ''].join('\n');
  const kinds = ['cards', 'cycles', 'schedules', 'transactions'] as const;
  return [
    ...lines,
    ...kinds.map((kind) => `  ${kind.padEnd(13)} ${String(result.created[kind]).padStart(5)} new, ${String(result.existing[kind]).padStart(5)} already there`),
    ...(result.failures.length > 0
      ? ['', `  ${result.failures.length} transactions failed:`, ...result.failures.slice(0, 20).map((f) => `    ${f.key}: ${f.message}`)]
      : []),
    '',
  ].join('\n');
}
