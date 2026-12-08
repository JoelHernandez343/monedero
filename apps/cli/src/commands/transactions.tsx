import { api, type TransactionSummary } from '../api.ts';
import { type Command, dateOption, parse, positiveIntOption } from '../cli.ts';
import { formatAtoms } from '../money.ts';
import { emit } from '../output.ts';
import { renderTable } from '../ui/table.tsx';

const usage = `Usage: monedero transactions [--limit N] [--offset N] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--all] [--json]

Latest transactions, newest first (default: 20). Reversed transactions and their
reversals cancel out and are hidden unless --all. To fix one: monedero transaction --help`;

export interface TransactionsReport { transactions: TransactionSummary[] }

export const renderTransactions = (report: TransactionsReport) => renderTable({
  title: 'TRANSACTIONS',
  rows: report.transactions,
  columns: [
    { header: 'Date', width: 10, value: (t) => t.effective_date },
    { header: 'Type', width: 17, value: (t) => t.transaction_type },
    { header: 'Amount', width: 13, align: 'right', value: (t) => formatAtoms(t.amount_atoms) },
    { header: '', width: 8, value: (t) => (t.reversal_of_id ? 'reversal' : t.reversed_by_id ? 'reversed' : ''), color: () => 'gray' },
    { header: 'Description', width: 50, value: (t) => t.description },
    { header: 'Id', width: 36, value: (t) => t.id },
  ],
});

export const transactions: Command = {
  usage,
  async run(args, output) {
    const { values } = parse(args, {
      limit: { type: 'string' }, offset: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, all: { type: 'boolean' },
    }, usage);
    const from = dateOption(values.from, '--from');
    const to = dateOption(values.to, '--to');
    const rows = await api.transactions({
      limit: positiveIntOption(values.limit, '--limit') ?? 20,
      offset: values.offset === undefined ? 0 : (positiveIntOption(values.offset, '--offset') ?? 0),
      includeReversed: values.all ?? false,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    });
    emit({ transactions: rows }, output, renderTransactions);
  },
};
