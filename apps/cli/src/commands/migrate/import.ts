import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { executePlan, type ImportProgress, type ImportResult } from '../../import/execute.ts';
import { cards as cardDefinitions, workbookConfig } from '../../import/config.ts';
import { type CheckingOverlayReport, planCheckingOverlay } from '../../import/checking-plan.ts';
import { planBalanceImport, type ImportPlan } from '../../import/plan.ts';
import { type ParentsReport, planParentsImport } from '../../import/parents-plan.ts';
import { planStatementsOverlay, type StatementsOverlayReport } from '../../import/statements-plan.ts';
import { loadConfiguredStatements, readCheckingStatements } from '../../import/statements-reader.ts';
import { readParentsWorkbook } from '../../workbook/parents-workbook.ts';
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

/** The import plan of a folder: balance workbook, optional card & checking statement overlays, and parents workbook. */
export async function loadPlan(
  dir: string,
  until: string,
  statementsDir?: string,
): Promise<{
  plan: ImportPlan;
  statements: StatementsOverlayReport | undefined;
  checking: CheckingOverlayReport | undefined;
  parents: ParentsReport | undefined;
}> {
  const config = workbookConfig();
  let plan = planBalanceImport(await readBalanceWorkbook(balanceWorkbookPath(dir)), until);

  const resolvedStatementsDir = statementsDir ?? config.statementsDir;
  let statements: StatementsOverlayReport | undefined;
  let checking: CheckingOverlayReport | undefined;

  if (resolvedStatementsDir) {
    const loaded = loadConfiguredStatements(cardDefinitions(), resolvedStatementsDir);
    if (loaded.size > 0) {
      const overlaid = planStatementsOverlay(plan, loaded, cardDefinitions(), until, config.accounts.receivable);
      plan = overlaid.plan;
      statements = overlaid.report;
    }

    if (config.checkingStatements) {
      const checkingPath = resolve(resolvedStatementsDir, config.checkingStatements.file);
      if (existsSync(checkingPath)) {
        const overlaid = planCheckingOverlay(
          plan,
          readCheckingStatements(checkingPath),
          until,
          config.accounts.available,
          config.checkingStatements.bucketEnvelopes,
          cardDefinitions(),
        );
        plan = overlaid.plan;
        checking = overlaid.report;
      }
    }
  }

  const { parents, accounts } = config;
  const parentsPath = parents ? findWorkbook(dir, parents.file) : undefined;
  if (!parents || !parentsPath) return { plan, statements, checking, parents: undefined };
  const result = planParentsImport(await readParentsWorkbook(parentsPath), plan, until, parents, accounts.receivable, accounts.available);
  return { plan: result.plan, statements, checking, parents: result.report };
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
  /** What the statement JSON overlay replaced or added, when configured. */
  statements?: StatementsOverlayReport;
  /** What the checking statement JSON overlay replaced or added, when configured. */
  checking?: CheckingOverlayReport;
  /** What the parents workbook added, when it was imported. */
  parents?: ParentsReport;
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
  options: { dryRun: boolean; until: string; statementsDir?: string },
  onProgress: (progress: ImportProgress) => void = () => {},
): Promise<ImportReport> {
  const { plan, statements, checking, parents } = await loadPlan(dir, options.until, options.statementsDir);
  const { files } = workbookConfig();
  const report: ImportReport = {
    workbook: files.balance,
    until: options.until,
    dryRun: options.dryRun,
    plan: planSummary(plan),
    pendingWorkbooks: files.pending.filter((name) => findWorkbook(dir, name)),
    ...(statements ? { statements } : {}),
    ...(checking ? { checking } : {}),
    ...(parents ? { parents } : {}),
  };
  return options.dryRun ? report : { ...report, result: await executePlan(plan, onProgress) };
}

function checkingLines(c: CheckingOverlayReport): string[] {
  return [
    '',
    `  Checking statement: ${c.bank}/${c.account} (${c.months} months, ${c.periodStart} → ${c.periodEnd})`,
    `    Workbook cash rows replaced / kept               ${c.workbookCashReplaced} / ${c.workbookCashKept}`,
    `    Deposits / Withdrawals / Card payments matched   ${c.deposits} / ${c.withdrawals} / ${c.cardPaymentsMatched}`,
    `    Bucket envelope transfers                        ${String(c.envelopeTransfers).padStart(5)}`,
    `    Monthly yields                                   ${String(c.yields).padStart(5)} (${formatAtoms(c.totalYieldAtoms)})`,
  ];
}

function statementsLines(s: StatementsOverlayReport): string[] {
  return [
    '',
    `  Statement JSONs: ${s.cards.join(', ')}`,
    `    Cycles replaced from statements                  ${String(s.cyclesReplaced).padStart(5)}`,
    `    Cycles added beyond workbook                     ${String(s.cyclesAdded).padStart(5)}`,
    `    Cycles kept from workbook (no statement yet)     ${String(s.cyclesKeptFromWorkbook).padStart(5)}`,
    `    Statement transactions                           ${String(s.transactionsFromStatements).padStart(5)}`,
    `    Workbook hints matched (receivable / cat / MSI)  ${s.matchedReceivables} / ${s.matchedCategories} / ${s.matchedInstallments}`,
    ...(s.cycleDiffs.length > 0
      ? [
          `    Cycles differing from workbook debt (${s.cycleDiffs.length}):`,
          ...s.cycleDiffs.slice(0, 15).map((d) =>
            `      ${d.card.padEnd(18)} ${d.closesOn}  stmt ${formatAtoms(d.statementNetAtoms)} vs wb ${formatAtoms(d.workbookNetAtoms)} (diff ${formatAtoms(d.diffAtoms)})`),
        ]
      : []),
  ];
}

function parentsLines(p: ParentsReport): string[] {
  return [
    '',
    `  Parents workbook: ${p.sheets} sheets`,
    `    Purchases already on their account, recognized   ${String(p.recognized).padStart(5)}`,
    `    New: what they owe you                           ${String(p.recorded.theyOwe).padStart(5)}`,
    `    New: what you owe them                           ${String(p.recorded.youOwe).padStart(5)}`,
    `    Payments found in balance!E                      ${String(p.settlements).padStart(5)}`,
    `    Carry rows skipped (the balance carries them)    ${String(p.carriesSkipped).padStart(5)}`,
    ...(p.correctionAtoms !== null ? [`    Correction to be even: ${formatAtoms(p.correctionAtoms)}`] : []),
    ...(p.unlisted.length > 0 ? [`    On their account but on no sheet: ${p.unlisted.length} (${formatAtoms(p.unlisted.reduce((sum, u) => sum + u.atoms, 0n))}), see migrate compare`] : []),
  ];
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
    ...(report.statements ? statementsLines(report.statements) : []),
    ...(report.checking ? checkingLines(report.checking) : []),
    ...(report.parents ? parentsLines(report.parents) : []),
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
