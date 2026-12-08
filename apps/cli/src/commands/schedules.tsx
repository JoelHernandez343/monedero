import { api, type ScheduleSummary } from '../api.ts';
import { type Command, dateOption, parse, pick, required } from '../cli.ts';
import { today } from '../dates.ts';
import { formatAtoms } from '../money.ts';
import { emit } from '../output.ts';
import { renderTable } from '../ui/table.tsx';

const usage = `Usage:
  monedero schedules [--json]
      MSI plans with installments still to pay, and active fixed charges.
  monedero schedules charge [--until YYYY-MM-DD] [--json]
      Charges what is due up to a date (default: today): MSI installments and
      automatic fixed charges. Running it again only charges what is new. Lists the
      fixed charges waiting to be paid by hand.
  monedero schedules cancel <concept> [--json]
      Cancels an MSI plan or a fixed charge: what is not paid yet is never charged.

New ones: monedero msi add, monedero fixed add`;

export interface SchedulesReport { installments: ScheduleSummary[]; fixedCharges: ScheduleSummary[] }

export async function schedulesReport(): Promise<SchedulesReport> {
  const all = await api.schedules();
  return {
    installments: all.filter((s) => s.schedule_type === 'INSTALLMENT' && s.pending > 0),
    fixedCharges: all.filter((s) => s.schedule_type === 'RECURRING' && s.status === 'ACTIVE'),
  };
}

export const renderSchedules = (report: SchedulesReport) => [
  renderTable({
    title: 'MSI WITH INSTALLMENTS TO PAY',
    rows: report.installments,
    empty: 'None',
    columns: [
      { header: 'Concept', width: 28, value: (s) => s.concept },
      { header: 'Card', width: 18, value: (s) => s.account },
      { header: 'Paid', width: 7, align: 'right', value: (s) => `${s.fulfilled}/${s.fulfilled + s.pending}` },
      { header: 'Left to pay', width: 13, align: 'right', value: (s) => formatAtoms(s.pending_atoms) },
      { header: 'Next', width: 10, value: (s) => s.next_due_on ?? '—' },
    ],
  }),
  renderTable({
    title: 'ACTIVE FIXED CHARGES',
    rows: report.fixedCharges,
    empty: 'None',
    columns: [
      { header: 'Concept', width: 28, value: (s) => s.concept },
      { header: 'Card', width: 18, value: (s) => s.account },
      { header: 'Amount', width: 13, align: 'right', value: (s) => formatAtoms(s.expected_amount_atoms ?? '0') },
    ],
  }),
].join('\n');

async function charge(args: string[], output: { json: boolean }) {
  const { values } = parse(args, { until: { type: 'string' } }, usage);
  const result = await api.chargeDue(dateOption(values.until, '--until') ?? today());
  emit(result, output, (r) => [
    '',
    `  Up to ${r.until}: ${r.charged.filter((c) => c.created).length} charged${r.generated > 0 ? `, ${r.generated} fixed charges scheduled` : ''}`,
    ...r.charged.filter((c) => c.created).map((c) => `    ${c.due_on}  ${c.concept.padEnd(32)} ${formatAtoms(c.amount_atoms).padStart(12)}`),
    ...(r.waiting.length > 0 ? ['', '  Waiting to be paid by hand (expense add --pays NAME):',
      ...r.waiting.map((o) => `    ${o.due_on}  ${o.concept.padEnd(32)} ${formatAtoms(o.expected_atoms).padStart(12)}`)] : []),
    '',
  ].join('\n'));
}

async function cancel(args: string[], output: { json: boolean }) {
  const { positionals } = parse(args, {}, usage);
  const all = (await api.schedules()).filter((s) => s.status === 'ACTIVE');
  const chosen = pick(all, required(positionals[0], 'the concept of the plan', usage), (s) => [s.concept, s.id], 'active plan');
  const result = await api.cancelSchedule(chosen.id);
  emit(result, output, (r) => `\n  Cancelled ${chosen.concept}: ${r.cancelledOccurrences} pending occurrences will not be charged\n`);
}

export const schedules: Command = {
  usage,
  async run(args, output) {
    if (args[0] === 'charge') return charge(args.slice(1), output);
    if (args[0] === 'cancel') return cancel(args.slice(1), output);
    parse(args, {}, usage);
    emit(await schedulesReport(), output, renderSchedules);
  },
};
