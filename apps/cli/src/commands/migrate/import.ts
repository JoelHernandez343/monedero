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

interface Palette {
  bold: (s: string) => string;
  dim: (s: string) => string;
  cyan: (s: string) => string;
  gray: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  red: (s: string) => string;
}

function makePalette(enabled: boolean): Palette {
  const wrap = (code: string) => (s: string) => (enabled ? `\u001b[${code}m${s}\u001b[0m` : s);
  return { bold: wrap('1'), dim: wrap('2'), cyan: wrap('36'), gray: wrap('90'), green: wrap('32'), yellow: wrap('33'), red: wrap('31') };
}

function padCell(visible: string, styled: string, width: number): string {
  return `${styled}${' '.repeat(Math.max(0, width - visible.length))}`;
}

function renderSummaryCard(report: ImportReport, c: Palette): string[] {
  const { plan } = report;
  const title = report.dryRun ? 'MIGRATE IMPORT (DRY RUN)' : 'MIGRATE IMPORT';
  const subtitle = `${report.workbook} up to ${report.until}:`;
  const columns = [
    { label: 'Cards', value: String(plan.cards.length), styled: c.bold(String(plan.cards.length)), width: 10 },
    { label: 'Cycles', value: String(plan.cycles), styled: c.bold(String(plan.cycles)), width: 10 },
    { label: 'Transactions', value: String(plan.transactions), styled: c.bold(String(plan.transactions)), width: 14 },
    { label: 'Total movement', value: formatAtoms(plan.movementAtoms), styled: c.bold(c.green(formatAtoms(plan.movementAtoms))), width: 18 },
  ];

  const divider = c.gray('│');
  const labelVisible = columns.map((col) => ` ${col.label.padEnd(col.width)} `).join('│');
  const labelStyled = columns.map((col) => ` ${padCell(col.label, c.dim(col.label), col.width)} `).join(divider);
  const valueVisible = columns.map((col) => ` ${col.value.padEnd(col.width)} `).join('│');
  const valueStyled = columns.map((col) => ` ${padCell(col.value, col.styled, col.width)} `).join(divider);

  const innerWidth = Math.max(title.length + 2, subtitle.length + 2, labelVisible.length, valueVisible.length);
  const border = (s: string) => c.cyan(s);

  return [
    border(`╭${'─'.repeat(innerWidth)}╮`),
    `${border('│')} ${padCell(title, c.bold(c.cyan(title)), innerWidth - 2)} ${border('│')}`,
    `${border('│')} ${padCell(subtitle, c.dim(subtitle), innerWidth - 2)} ${border('│')}`,
    `${border('│')}${padCell(labelVisible, labelStyled, innerWidth)}${border('│')}`,
    `${border('│')}${padCell(valueVisible, valueStyled, innerWidth)}${border('│')}`,
    border(`╰${'─'.repeat(innerWidth)}╯`),
  ];
}

function renderTreeSection(title: string, items: readonly string[], c: Palette): string[] {
  if (items.length === 0) return [];
  return [
    c.bold(c.cyan(title)),
    ...items.map((item, i) => `${c.gray(i === items.length - 1 ? '└──' : '├──')} ${item}`),
    '',
  ];
}

const DIFF_REASON_LABEL: Record<StatementsOverlayReport['cycleDiffs'][number]['reason'], string> = {
  rounding: 'rounding',
  adjacent_cycle: 'adjacent cycle',
  prepayment_carry: 'prepayment carry',
  unmatched_charges: 'unmatched charges',
};

function statementsSection(s: StatementsOverlayReport, c: Palette): string[] {
  const byReason = Object.groupBy(s.cycleDiffs, (d) => d.reason);
  const reasonSummary = (Object.keys(DIFF_REASON_LABEL) as (keyof typeof DIFF_REASON_LABEL)[])
    .filter((reason) => (byReason[reason]?.length ?? 0) > 0)
    .map((reason) => `${DIFF_REASON_LABEL[reason]}: ${byReason[reason]?.length ?? 0}`)
    .join(', ');

  const baseItems = [
    `${c.dim('cards:')}   ${s.cards.join(', ')}`,
    `${c.dim('cycles:')}  ${c.green(`${s.cyclesReplaced} replaced`)}, ${s.cyclesAdded} added, ${s.cyclesKeptFromWorkbook} kept from workbook`,
    `${c.dim('txs:')}     ${s.transactionsFromStatements} from statements ${c.dim(`(matched: ${s.matchedReceivables} receivable, ${s.matchedCategories} cat, ${s.matchedInstallments} MSI)`)}`,
  ];

  const diffItems = s.cycleDiffs.length > 0
    ? [
        `${c.yellow(`diffs (${s.cycleDiffs.length}):`)} ${c.dim(reasonSummary)}`,
        ...s.cycleDiffs.slice(0, 15).map((d) => {
          const tag = d.reason === 'unmatched_charges'
            ? c.yellow(`[${DIFF_REASON_LABEL[d.reason]}]`)
            : c.dim(`[${DIFF_REASON_LABEL[d.reason]}]`);
          return `  ${d.card.padEnd(16)} ${d.closesOn}  stmt ${formatAtoms(d.statementNetAtoms)} vs wb ${formatAtoms(d.workbookNetAtoms)} (${formatAtoms(d.diffAtoms)}) ${tag}`;
        }),
      ]
    : [`${c.green('✓ 0 cycle diffs vs workbook')}`];

  return renderTreeSection('Statement JSONs', [...baseItems, ...diffItems], c);
}

function checkingSection(ch: CheckingOverlayReport, c: Palette): string[] {
  return renderTreeSection(`Checking statement (${ch.bank}/${ch.account})`, [
    `${c.dim('period:')}    ${ch.periodStart} → ${ch.periodEnd} ${c.dim(`(${ch.months} months)`)}`,
    `${c.dim('workbook:')}  ${ch.workbookCashReplaced} cash rows replaced, ${ch.workbookCashKept} kept`,
    `${c.dim('movements:')} ${ch.deposits} deposits, ${ch.withdrawals} withdrawals, ${c.green(`${ch.cardPaymentsMatched} card payments`)}, ${ch.envelopeTransfers} envelope transfers`,
    `${c.dim('yields:')}    ${ch.yields} monthly (${c.green(formatAtoms(ch.totalYieldAtoms))})`,
  ], c);
}

function parentsSection(p: ParentsReport, c: Palette): string[] {
  return renderTreeSection(`Parents workbook (${p.sheets} sheets)`, [
    `${c.dim('recognized:')} ${p.recognized} purchases already on their account`,
    `${c.dim('new:')}        ${p.recorded.theyOwe} they owe you, ${p.recorded.youOwe} you owe them`,
    `${c.dim('settled:')}    ${p.settlements} payments matched, ${p.carriesSkipped} carry rows skipped`,
    ...(p.correctionAtoms !== null ? [`${c.dim('even adj:')}   ${formatAtoms(p.correctionAtoms)}`] : []),
    ...(p.unlisted.length > 0
      ? [`${c.yellow(`unlisted:   ${p.unlisted.length} (${formatAtoms(p.unlisted.reduce((sum, u) => sum + u.atoms, 0n))}), see migrate compare`)}`]
      : []),
  ], c);
}

export function renderImport(report: ImportReport, options: { color?: boolean } = {}): string {
  const useColor = options.color ?? (Boolean(process.stdout.isTTY) && !process.env.NO_COLOR);
  const c = makePalette(useColor);
  const { plan, result } = report;

  const txBreakdown = Object.entries(plan.transactionsByType)
    .map(([type, count]) => `${type.toLowerCase()}: ${count}`)
    .join(', ');

  const workbookSection = renderTreeSection('Workbook', [
    `${c.dim('cards:')}    ${plan.cards.join(', ')}`,
    `${c.dim('MSI:')}      ${plan.installmentPlans} plans, ${plan.linkedInstallments} installments linked`,
    `${c.dim('fixed:')}    ${plan.fixedCharges} charges ${c.dim(`(${plan.skipped.otherPeoplesFixedCharges} of other people skipped)`)}`,
    `${c.dim('tx types:')} ${txBreakdown}`,
    `${c.dim('skipped:')}  ${plan.skipped.futureDebtRows} future debt rows, ${plan.skipped.futureBalanceRows} future fortnights`,
    `${c.dim('movement:')} Total movement: ${formatAtoms(plan.movementAtoms)}`,
  ], c);

  const warningsSection = plan.warnings.length > 0
    ? renderTreeSection(`Warnings (${plan.warnings.length})`, plan.warnings.map((w) => `${c.yellow(w.address.padEnd(14))} ${w.message}`), c)
    : [];

  const pendingNote = report.pendingWorkbooks.length > 0
    ? [c.dim(`${report.pendingWorkbooks.join(' and ')}: not imported yet (a later importer will read them).`), '']
    : [];

  const footer = !result
    ? [c.dim('--dry-run: nothing was sent to the API.'), '']
    : [
        ...renderTreeSection('API Result', [
          ...(['cards', 'cycles', 'schedules', 'transactions'] as const).map(
            (kind) => `${kind.padEnd(13)} ${String(result.created[kind]).padStart(5)} new, ${String(result.existing[kind]).padStart(5)} already there`,
          ),
          ...result.failures.slice(0, 20).map((f) => `${c.red(`✗ ${f.key}:`)} ${f.message}`),
        ], c),
      ];

  return [
    '',
    ...renderSummaryCard(report, c),
    '',
    ...workbookSection,
    ...(report.statements ? statementsSection(report.statements, c) : []),
    ...(report.checking ? checkingSection(report.checking, c) : []),
    ...(report.parents ? parentsSection(report.parents, c) : []),
    ...warningsSection,
    ...pendingNote,
    ...footer,
  ].join('\n');
}
