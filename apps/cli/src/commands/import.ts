import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { executePlan } from '../import/execute.ts';
import { workbookConfig } from '../import/config.ts';
import { planBalanceImport, type ImportPlan } from '../import/plan.ts';
import { formatAtoms } from '../money.ts';
import { readBalanceWorkbook } from '../workbook/balance-workbook.ts';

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

function describe(plan: ImportPlan): string {
  const byType = Map.groupBy(plan.transactions, (tx) => tx.type);
  const installments = plan.schedules.filter((s) => s.type === 'INSTALLMENT');
  const linked = plan.transactions.filter((tx) => tx.fulfills).length;
  const lines = [
    `  Tarjetas         ${plan.cards.length}  (${plan.cards.map((c) => c.name).join(', ')})`,
    `  Ciclos           ${plan.cycles.length}`,
    `  MSI              ${installments.length} planes, ${linked} mensualidades ligadas a un plan`,
    `  Cargos fijos     ${plan.schedules.length - installments.length}  (${plan.skipped.otherPeoplesFixedCharges} de otras personas omitidos)`,
    `  Transacciones    ${plan.transactions.length}`,
    ...[...byType].map(([type, txs]) => `    ${type.padEnd(18)} ${String(txs.length).padStart(5)}`),
    `  Omitidas (futuras, después de la fecha de corte): ${plan.skipped.futureDebtRows} filas de debt, ${plan.skipped.futureBalanceRows} quincenas`,
  ];
  if (plan.warnings.length > 0) {
    lines.push('', `  Avisos (${plan.warnings.length}):`, ...plan.warnings.map((w) => `    ${w.address.padEnd(14)} ${w.message}`));
  }
  return lines.join('\n');
}

export async function runImport(dir: string, options: { dryRun: boolean; until: string }): Promise<void> {
  const plan = await loadPlan(dir, options.until);
  const { files } = workbookConfig();
  const ignored = files.pending.filter((name) => findWorkbook(dir, name));
  console.log(`\n${files.balance} hasta ${options.until}:\n${describe(plan)}`);
  if (ignored.length > 0) console.log(`\n  ${ignored.join(' y ')}: se importarán en la siguiente vuelta.`);

  const total = plan.transactions.reduce((sum, tx) => sum + tx.lines.filter((l) => l.amountAtoms > 0n).reduce((s, l) => s + l.amountAtoms, 0n), 0n);
  console.log(`\n  Movimiento total: ${formatAtoms(total)}`);
  if (options.dryRun) {
    console.log('\n--dry-run: no se envió nada a la API.\n');
    return;
  }

  // Redraw one progress line per stage in a terminal; print each stage once when piped.
  let lastStage = '';
  const result = await executePlan(plan, ({ stage, done, total }) => {
    if (stage !== lastStage) {
      if (lastStage) process.stdout.write('\n');
      lastStage = stage;
      if (!process.stdout.isTTY) process.stdout.write(`  ${stage}: ${total}`);
    }
    if (process.stdout.isTTY) process.stdout.write(`\r  ${stage}: ${done}/${total}`);
  });
  process.stdout.write('\n\n');
  for (const kind of ['cards', 'cycles', 'schedules', 'transactions'] as const) {
    console.log(`  ${kind.padEnd(13)} ${String(result.created[kind]).padStart(5)} nuevos, ${String(result.existing[kind]).padStart(5)} ya existían`);
  }
  if (result.failures.length > 0) {
    console.log(`\n  ${result.failures.length} transacciones fallaron:`);
    for (const failure of result.failures.slice(0, 20)) console.log(`    ${failure.key}: ${failure.message}`);
    process.exitCode = 1;
  }
  console.log('');
}
