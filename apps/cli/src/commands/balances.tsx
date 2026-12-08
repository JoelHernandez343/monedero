import { api, type Balance } from '../api.ts';
import { type Command, dateOption, parse } from '../cli.ts';
import { formatAtoms } from '../money.ts';
import { emit } from '../output.ts';
import { renderTable } from '../ui/table.tsx';

const usage = `Usage: monedero balances [--as-of YYYY-MM-DD] [--json]

What you have and what you owe: non-zero balances of cash envelopes, cards, and
receivables. Card debt is shown as a positive amount owed.`;

export interface BalancesReport { asOf: string | null; balances: Balance[] }

export async function balancesReport(asOf?: string): Promise<BalancesReport> {
  const balances = await api.balances(asOf);
  const held = (b: Balance) => b.account_class === 'ASSET' || b.account_class === 'LIABILITY';
  return { asOf: asOf ?? null, balances: balances.filter((b) => held(b) && b.balance_atoms !== '0') };
}

const owed = (b: Balance) => (b.account_class === 'LIABILITY' ? -BigInt(b.balance_atoms) : BigInt(b.balance_atoms));

export const renderBalances = (report: BalancesReport) => renderTable({
  title: report.asOf ? `BALANCES AS OF ${report.asOf}` : 'BALANCES',
  rows: report.balances,
  columns: [
    { header: 'Account', width: 44, value: (b) => b.display_name ? `${b.display_name} (${b.code})` : b.code },
    { header: 'Balance', width: 16, align: 'right', value: (b) => formatAtoms(owed(b)) },
    { header: '', width: 10, value: (b) => (b.account_class === 'LIABILITY' ? 'owed' : b.role === 'RECEIVABLE' ? 'owed to you' : '') },
  ],
});

export const balances: Command = {
  usage,
  async run(args, output) {
    const { values } = parse(args, { 'as-of': { type: 'string' } }, usage);
    emit(await balancesReport(dateOption(values['as-of'], '--as-of')), output, renderBalances);
  },
};
