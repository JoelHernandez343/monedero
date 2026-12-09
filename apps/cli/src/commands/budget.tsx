import { api, type BudgetMonth } from '../api.ts';
import { type Command, monthOption, parse } from '../cli.ts';
import { addMonths, today } from '../dates.ts';
import { formatAtoms } from '../money.ts';
import { emit } from '../output.ts';
import { renderTable } from '../ui/table.tsx';
import { amountOption } from './movement.ts';

const usage = `Usage:
  monedero budget [--from YYYY-MM] [--to YYYY-MM] [--json]
      Month by month (default: the last 6 months): discretionary spending against
      the budget, and the month's total against the alert. A month holds the
      statements that close in it and the cash spent in it. Discretionary is
      everything but MSI, fixed charges, and what others owe.
  monedero budget set --spending AMOUNT --alert AMOUNT [--from YYYY-MM] [--json]
      The budget from a month on (default: this month); the same month again
      changes it. What is left of it each month is projected (monedero projection)
      and discarded once the month is over.`;

const month = (date: string) => date.slice(0, 7);

/** A month's lines for warnings: discretionary spending, and the total past the alert. */
export function budgetLines(b: BudgetMonth): string[] {
  const spent = `Discretionary spending of ${b.month}: ${formatAtoms(b.discretionary_spent_atoms)} of ${formatAtoms(b.discretionary_target_atoms)}`;
  const over = BigInt(b.discretionary_spent_atoms) > BigInt(b.discretionary_target_atoms);
  return [
    `${spent}${over ? ' (over the budget)' : `, ${formatAtoms(b.remaining_atoms)} left`}`,
    ...(b.over_alert ? [`Statements and spending of ${b.month}: ${formatAtoms(b.total_atoms)}, past ${formatAtoms(b.alert_atoms)}`] : []),
  ];
}

export const renderBudget = (months: BudgetMonth[]) => renderTable<BudgetMonth>({
  title: 'BUDGET BY MONTH (statements that close in it, cash spent in it)',
  rows: months,
  empty: 'No budget yet: monedero budget set --spending AMOUNT --alert AMOUNT',
  columns: [
    { header: 'Month', width: 7, value: (b) => b.month },
    { header: 'Discretionary', width: 13, align: 'right', value: (b) => formatAtoms(b.discretionary_spent_atoms),
      color: (b) => (BigInt(b.discretionary_spent_atoms) > BigInt(b.discretionary_target_atoms) ? 'red' : 'green') },
    { header: 'of', width: 11, align: 'right', value: (b) => formatAtoms(b.discretionary_target_atoms) },
    { header: 'Left', width: 11, align: 'right', value: (b) => formatAtoms(b.remaining_atoms) },
    { header: 'Total', width: 13, align: 'right', value: (b) => formatAtoms(b.total_atoms), color: (b) => (b.over_alert ? 'red' : undefined) },
    { header: 'Alert', width: 11, align: 'right', value: (b) => formatAtoms(b.alert_atoms) },
    { header: '', width: 7, value: (b) => (b.over_alert ? 'Over!' : ''), color: () => 'red' },
  ],
});

async function set(args: string[], output: { json: boolean }) {
  const { values } = parse(args, { spending: { type: 'string' }, alert: { type: 'string' }, from: { type: 'string' } }, usage);
  const startsOn = monthOption(values.from, '--from') ?? month(today());
  const discretionaryAtoms = amountOption(values.spending, usage);
  const alertAtoms = amountOption(values.alert, usage);
  const result = await api.setBudget({ startsOn, discretionaryAtoms: String(discretionaryAtoms), alertAtoms: String(alertAtoms) });
  emit(result, output, (r) => `\n  ${r.created ? 'Budget set' : 'Budget changed'} from ${startsOn}: ${formatAtoms(discretionaryAtoms)} discretionary a month, alert past ${formatAtoms(alertAtoms)}\n`);
}

export const budget: Command = {
  usage,
  async run(args, output) {
    if (args[0] === 'set') return set(args.slice(1), output);
    const { values } = parse(args, { from: { type: 'string' }, to: { type: 'string' } }, usage);
    const to = monthOption(values.to, '--to') ?? month(today());
    const from = monthOption(values.from, '--from') ?? month(addMonths(`${to}-01`, -5));
    emit(await api.budgetReport(from, to), output, renderBudget);
  },
};
