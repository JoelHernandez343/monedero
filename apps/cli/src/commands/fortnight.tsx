import { api, type BudgetMonth, type PendingReport } from '../api.ts';
import { budgetLines } from './budget.tsx';
import { type Command, dateOption, parse, positiveIntOption, UsageError } from '../cli.ts';
import { addDays, today } from '../dates.ts';
import { formatAtoms } from '../money.ts';
import { emit } from '../output.ts';

const usage = `Usage: monedero fortnight status [--date YYYY-MM-DD] [--days N] [--json]

What needs attention when a fortnight starts (default: today): statements to pay
before the next one (within --days, default 15), MSI installments due but not
charged (monedero schedules charge), automatic fixed charges to confirm once the
bank charged them (schedules confirm NAME), and fixed charges paid by hand that
are still open (expense add --pays NAME), and the month's budget: discretionary
spending so far, and whether the month's total passed the alert (budget set).
Then record it: income add, adjustment add, envelope move. The interactive mode
has a guided "Start a fortnight".`;

/** Pending items, after creating this period's fixed charge occurrences. */
/** What is pending, with the budget of the month the date is in, if there is one. */
export type FortnightReport = PendingReport & {
  budget: BudgetMonth | undefined;
  /** What you owe each person this fortnight, to pay in it. */
  settlements: { party: string; atoms: string }[];
};

export async function pendingReport(date: string, days = 15): Promise<FortnightReport> {
  await api.syncSchedules(addDays(date, days));
  const [pending, projection] = await Promise.all([api.pending(date, days), api.projection(date)]);
  const settlements = (projection.fortnights[0]?.parties ?? [])
    .filter((p) => BigInt(p.settle_atoms) > 0n)
    .map((p) => ({ party: p.party, atoms: p.settle_atoms }));
  return { ...pending, budget: projection.budgets.find((b) => b.month === date.slice(0, 7)), settlements };
}

/** The warnings as lines of text, shared with the interactive wizard. */
export function pendingLines(report: FortnightReport): string[] {
  const statements = report.statements.map((s) => `Statement of ${s.card} (closed ${s.closes_on}, due ${s.due_on}${s.due_on < report.as_of ? ', overdue' : ''}): ${formatAtoms(s.pending_atoms)} left`);
  const toCharge = report.to_charge.length > 0
    ? [`${report.to_charge.length} MSI installments due and not charged (${formatAtoms(report.to_charge.reduce((sum, o) => sum + BigInt(o.expected_atoms), 0n))}): run "Charge what is due"`]
    : [];
  const toConfirm = report.to_confirm.map((o) => `Automatic charge ${o.concept} (due ${o.due_on}, ${formatAtoms(o.expected_atoms)}) is not confirmed yet`);
  const byHand = report.to_pay_by_hand.map((o) => `Fixed charge ${o.concept} (due ${o.due_on}, ${formatAtoms(o.expected_atoms)}) is not paid yet`);
  const people = report.settlements.map((s) => `You owe ${s.party} ${formatAtoms(s.atoms)} this fortnight (settle ${s.party})`);
  return [...statements, ...toCharge, ...toConfirm, ...byHand, ...people, ...(report.budget ? budgetLines(report.budget) : [])];
}

export const renderPending = (report: FortnightReport) => {
  const lines = pendingLines(report);
  return ['', `  Fortnight of ${report.as_of} (statements due by ${report.until})`, '',
    ...(lines.length > 0 ? lines.map((line) => `  ⚠ ${line}`) : ['  Nothing pending']), ''].join('\n');
};

export const fortnight: Command = {
  usage,
  async run(args, output) {
    if (args[0] !== 'status') throw new UsageError(usage);
    const { values } = parse(args.slice(1), { date: { type: 'string' }, days: { type: 'string' } }, usage);
    emit(await pendingReport(dateOption(values.date, '--date') ?? today(), positiveIntOption(values.days, '--days')), output, renderPending);
  },
};
