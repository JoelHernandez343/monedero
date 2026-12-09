import { api, type Projection } from '../api.ts';
import { type Command, dateOption, parse, pick } from '../cli.ts';
import { today } from '../dates.ts';
import { formatAtoms } from '../money.ts';
import { emit } from '../output.ts';
import { renderTable } from '../ui/table.tsx';
import { renderBudget } from './budget.tsx';

const usage = `Usage: monedero projection [--date YYYY-MM-DD] [--until YYYY-MM-DD] [--scenarios none|active|NAME,...] [--json]

What is coming from a date (default: today) until the statement of the last MSI
installment is due (or --until): every statement still to pay, with what is
recorded plus the MSI installments and fixed charges that will land on it, and
every fortnight, from the salary that starts it to what is left after paying the
statements due right after it. Expected salaries come from income expect; what is
left of each month's budget (budget set) is paid with the month's last statement.
Simulations (monedero scenario) are added: every active one by default, none with
--scenarios none, or those named.`;

type Statement = Projection['cycles'][number];
type Fortnight = Projection['fortnights'][number];

/** The fortnight a statement is paid in, by its start date. */
export const paidIn = (projection: Projection, statement: Statement) =>
  projection.fortnights.find((f) => f.card_payments.some((p) => p.card === statement.card && p.closes_on === statement.closes_on))?.starts_on;

/** The simulations a projection added, by name. */
const simulationsIn = (projection: Projection) => [...new Set(projection.items.flatMap((i) => (i.scenario ? [i.scenario] : [])))];

export const renderProjection = (projection: Projection) => [
  ...(simulationsIn(projection).length > 0 ? ['', `  With simulations: ${simulationsIn(projection).join(', ')}`] : []),
  renderTable<Fortnight>({
    title: `FORTNIGHTS FROM ${projection.as_of} UNTIL ${projection.until}`,
    rows: projection.fortnights,
    empty: 'No fortnights: add the expected salary with income expect',
    columns: [
      { header: 'Starts', width: 10, value: (f) => f.starts_on },
      { header: 'Ends', width: 10, value: (f) => f.ends_on },
      { header: 'Opening', width: 13, align: 'right', value: (f) => formatAtoms(f.opening_atoms) },
      { header: 'Income', width: 12, align: 'right', value: (f) => formatAtoms(f.income_atoms) },
      { header: 'Card payments', width: 13, align: 'right', value: (f) => formatAtoms(f.card_payments_atoms) },
      { header: 'Budget', width: 10, align: 'right', value: (f) => formatAtoms(f.budget_atoms) },
      { header: 'People', width: 11, align: 'right', value: (f) => formatAtoms(f.settlements_atoms) },
      { header: 'Fixed', width: 10, align: 'right', value: (f) => formatAtoms(f.fixed_atoms) },
      { header: 'Left', width: 13, align: 'right', value: (f) => formatAtoms(f.left_atoms), color: (f) => (BigInt(f.left_atoms) < 0n ? 'red' : 'green') },
    ],
  }),
  renderTable<Statement>({
    title: 'STATEMENTS TO PAY (recorded + projected)',
    rows: projection.cycles,
    empty: 'Nothing to pay',
    columns: [
      { header: 'Card', width: 16, value: (c) => c.card },
      { header: 'Closes', width: 11, value: (c) => `${c.closes_on}${c.cycle_id ? '' : '*'}` },
      { header: 'Due', width: 10, value: (c) => c.due_on },
      { header: 'Recorded', width: 12, align: 'right', value: (c) => formatAtoms(c.recorded_atoms) },
      { header: 'MSI', width: 11, align: 'right', value: (c) => formatAtoms(c.installments_atoms) },
      { header: 'Fixed', width: 10, align: 'right', value: (c) => formatAtoms(c.fixed_atoms) },
      { header: 'Total', width: 12, align: 'right', value: (c) => formatAtoms(c.total_atoms) },
      { header: 'Simulated', width: 11, align: 'right', value: (c) => (BigInt(c.simulated_atoms) === 0n ? '' : formatAtoms(c.simulated_atoms)), color: () => 'magenta' },
      { header: 'Paid in', width: 10, value: (c) => paidIn(projection, c) ?? '—' },
    ],
  }),
  '  * a cycle that does not exist yet, estimated from the card\'s closing day',
  '',
  ...(projection.budgets.length > 0 ? [renderBudget(projection.budgets),
    '  Projected: each month\'s total adds what is still to come, and what is left of the budget.', ''] : []),
].join('\n');

/** --scenarios: none, active, or scenario names separated by commas (sent as ids). */
async function scenariosOption(value: string | undefined): Promise<string | undefined> {
  if (value === undefined || value === 'active' || value === 'none') return value;
  const all = await api.scenarios();
  return value.split(',').map((name) => pick(all, name.trim(), (s) => [s.name, s.id], 'scenario').id).join(',');
}

export const projection: Command = {
  usage,
  async run(args, output) {
    const { values } = parse(args, { date: { type: 'string' }, until: { type: 'string' }, scenarios: { type: 'string' } }, usage);
    const scenarios = await scenariosOption(values.scenarios);
    emit(await api.projection(dateOption(values.date, '--date') ?? today(), dateOption(values.until, '--until'), scenarios), output, renderProjection);
  },
};
