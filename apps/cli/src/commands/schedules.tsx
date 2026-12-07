import { api, type ScheduleSummary } from '../api.ts';
import { type Command, parse } from '../cli.ts';
import { formatAtoms } from '../money.ts';
import { emit } from '../output.ts';
import { renderTable } from '../ui/table.tsx';

const usage = `Usage: monedero schedules [--json]

MSI plans with installments still to pay, and active fixed charges.`;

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

export const schedules: Command = {
  usage,
  async run(args, output) {
    parse(args, {}, usage);
    emit(await schedulesReport(), output, renderSchedules);
  },
};
