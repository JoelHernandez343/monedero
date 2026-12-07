import { api, type DebtReportRow } from '../api.ts';
import { type Command, dateOption, parse, pick, positiveIntOption, required, UsageError } from '../cli.ts';
import { formatAtoms } from '../money.ts';
import { emit } from '../output.ts';
import { renderTable } from '../ui/table.tsx';

const usage = `Usage:
  monedero cycles [<card>] [--limit N] [--json]
      Card cycles with their spending, payments, and what is pending. Without a
      card: the latest cycle of each card. With a card: its last N (default 12).
  monedero cycles edit <cycle-id> [--starts-on D] [--closes-on D] [--due-on D] [--json]
      Corrects a cycle's dates, e.g. from the statement (dates as YYYY-MM-DD).`;

export interface CyclesReport { card: string | null; cycles: DebtReportRow[] }

export async function cyclesReport(card: string | undefined, limit = 12): Promise<CyclesReport> {
  const rows = await api.debtReport();
  if (card === undefined) {
    const latest = [...Map.groupBy(rows, (row) => row.account)].map(([, cycles]) => cycles.at(-1)!);
    return { card: null, cycles: latest };
  }
  const cards = [...new Set(rows.map((row) => row.account))];
  const name = pick(cards, card, (c) => [c], 'card');
  return { card: name, cycles: rows.filter((row) => row.account === name).slice(-limit) };
}

const pendingColor = (row: DebtReportRow) => {
  const pending = BigInt(row.pending);
  return pending >= 100n ? 'yellow' : pending <= -100n ? 'magenta' : 'green';
};

export const renderCycles = (report: CyclesReport) => renderTable({
  title: report.card ? `CYCLES OF ${report.card.toUpperCase()}` : 'LATEST CYCLE OF EACH CARD',
  rows: report.cycles,
  columns: [
    ...(report.card ? [] : [{ header: 'Card', width: 18, value: (r: DebtReportRow) => r.account }]),
    { header: 'Closes', width: 10, value: (r) => r.closes_on },
    { header: 'Due', width: 10, value: (r) => r.due_on },
    { header: 'Spending', width: 12, align: 'right', value: (r) => formatAtoms(r.monthly_spending) },
    { header: 'MSI', width: 11, align: 'right', value: (r) => formatAtoms(r.deferred) },
    { header: 'Fixed', width: 10, align: 'right', value: (r) => formatAtoms(r.fixed) },
    { header: 'Owed to you', width: 11, align: 'right', value: (r) => formatAtoms(r.external) },
    { header: 'Debt', width: 12, align: 'right', value: (r) => formatAtoms(r.subtotal_debt) },
    { header: 'Paid', width: 12, align: 'right', value: (r) => formatAtoms(r.payments) },
    { header: 'Pending', width: 12, align: 'right', value: (r) => formatAtoms(r.pending), color: pendingColor },
    { header: 'Cycle id', width: 36, value: (r) => r.id },
  ],
});

async function edit(args: string[], output: { json: boolean }) {
  const { values, positionals } = parse(args, {
    'starts-on': { type: 'string' }, 'closes-on': { type: 'string' }, 'due-on': { type: 'string' },
  }, usage);
  const id = required(positionals[0], 'the cycle id (see: monedero cycles <card>)', usage);
  const changes = {
    startsOn: dateOption(values['starts-on'], '--starts-on'),
    closesOn: dateOption(values['closes-on'], '--closes-on'),
    dueOn: dateOption(values['due-on'], '--due-on'),
  };
  if (Object.values(changes).every((value) => value === undefined)) throw new UsageError(`Give at least one date to change\n\n${usage}`);
  const updated = await api.updateCycle(id, changes);
  emit(updated, output, (cycle) => [
    `\n  Cycle ${cycle.id}: ${cycle.starts_on} to ${cycle.closes_on}, due ${cycle.due_on}`,
    ...(cycle.entries_outside > 0 ? [`  ${cycle.entries_outside} lines of this cycle are dated outside it; they stay in it.`] : []),
    '',
  ].join('\n'));
}

export const cycles: Command = {
  usage,
  async run(args, output) {
    if (args[0] === 'edit') return edit(args.slice(1), output);
    const { values, positionals } = parse(args, { limit: { type: 'string' } }, usage);
    emit(await cyclesReport(positionals[0], positiveIntOption(values.limit, '--limit')), output, renderCycles);
  },
};
