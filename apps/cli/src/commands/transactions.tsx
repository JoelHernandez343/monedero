import { api, type TransactionSummary } from '../api.ts';
import { type Command, dateOption, parse, positiveIntOption } from '../cli.ts';
import { formatAtoms } from '../money.ts';
import { emit } from '../output.ts';
import { renderTable } from '../ui/table.tsx';

const usage = `Usage: monedero transactions [--limit N] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json]

Latest transactions, newest first (default: 20).`;

export interface TransactionsReport { transactions: TransactionSummary[] }

export const renderTransactions = (report: TransactionsReport) => renderTable({
  title: 'TRANSACTIONS',
  rows: report.transactions,
  columns: [
    { header: 'Date', width: 10, value: (t) => t.effective_date },
    { header: 'Type', width: 17, value: (t) => t.transaction_type },
    { header: 'Amount', width: 13, align: 'right', value: (t) => formatAtoms(t.amount_atoms) },
    { header: 'Description', width: 60, value: (t) => t.description },
  ],
});

export const transactions: Command = {
  usage,
  async run(args, output) {
    const { values } = parse(args, { limit: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' } }, usage);
    const from = dateOption(values.from, '--from');
    const to = dateOption(values.to, '--to');
    const rows = await api.transactions({
      limit: positiveIntOption(values.limit, '--limit') ?? 20,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    });
    emit({ transactions: rows }, output, renderTransactions);
  },
};
