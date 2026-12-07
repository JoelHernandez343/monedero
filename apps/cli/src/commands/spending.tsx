import { api, type Spending } from '../api.ts';
import { type Command, monthOption, parse } from '../cli.ts';
import { today } from '../dates.ts';
import { formatAtoms } from '../money.ts';
import { emit } from '../output.ts';
import { renderTable } from '../ui/table.tsx';

const usage = `Usage: monedero spending [--month YYYY-MM] [--json]

Spending by category in a month (default: this month).`;

export interface SpendingReport { month: string; totalAtoms: bigint; categories: Spending[] }

export async function spendingReport(month: string): Promise<SpendingReport> {
  const categories = await api.spending(month);
  return { month, totalAtoms: categories.reduce((sum, row) => sum + BigInt(row.spent_atoms), 0n), categories };
}

export const renderSpending = (report: SpendingReport) => [
  renderTable({
    title: `SPENDING IN ${report.month}`,
    rows: report.categories,
    empty: 'No spending this month',
    columns: [
      { header: 'Category', width: 26, value: (r) => r.display_name ?? 'No category' },
      { header: 'Spent', width: 14, align: 'right', value: (r) => formatAtoms(r.spent_atoms) },
      { header: '%', width: 5, align: 'right', value: (r) => (report.totalAtoms === 0n ? '' : `${BigInt(r.spent_atoms) * 100n / report.totalAtoms}%`) },
    ],
  }),
  `${'Total'.padEnd(26)}  ${formatAtoms(report.totalAtoms).padStart(14)}`,
].join('\n');

export const spending: Command = {
  usage,
  async run(args, output) {
    const { values } = parse(args, { month: { type: 'string' } }, usage);
    emit(await spendingReport(monthOption(values.month, '--month') ?? today().slice(0, 7)), output, renderSpending);
  },
};
