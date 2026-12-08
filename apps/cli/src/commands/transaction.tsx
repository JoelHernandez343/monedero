import { api, type TransactionDetail } from '../api.ts';
import { type Command, dateOption, parse, positiveIntOption, required, UsageError } from '../cli.ts';
import { formatAtoms } from '../money.ts';
import { corrected, expenseCategories, loadCatalog, openFixedCharges } from '../movements.ts';
import { emit } from '../output.ts';
import { renderTable } from '../ui/table.tsx';
import { amountOption, choose, fixedChargeNamed } from './movement.ts';

const usage = `Usage:
  monedero transaction show <id> [--json]
      A transaction with its lines (ids: monedero transactions).
  monedero transaction reverse <id> [--json]
      Undoes it with a mirror on the same date, marked as a reversal; what it paid
      (an MSI installment, a fixed charge) is pending again.
  monedero transaction correct <id> [--amount AMOUNT] [--date YYYY-MM-DD] [--description TEXT] [--json]
      Reverses it and records the corrected version. A new amount fits a two-line
      movement; anything richer is reversed and recorded again by hand.
  monedero transaction edit <id> [--description TEXT] [--note TEXT] [--category NAME [--line N]]
                                 [--cycle YYYY-MM-DD] [--pays CONCEPT] [--json]
      Changes what only describes it, without a reversal: description, note, the
      category of a line, or the statement a card payment applies to (--cycle:
      the statement's closing date), or link it to the fixed charge it paid (--pays).`;

/** A timestamp in the person's time zone: YYYY-MM-DD HH:MM. */
const localTime = (iso: string) => {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

export const renderTransaction = (t: TransactionDetail) => [
  '',
  `  ${t.description}`,
  `  ${t.transaction_type} · ${t.effective_date} · ${t.id}`,
  ...(t.reversal_of_id ? [`  Reversal of ${t.reversal_of_id}`] : []),
  ...(t.reversed_by_id ? [`  Reversed by ${t.reversed_by_id}`] : []),
  ...(t.fulfills_occurrence_id ? [`  Pays scheduled occurrence ${t.fulfills_occurrence_id}`] : []),
  ...(t.edited_at ? [`  Edited ${localTime(t.edited_at)}`] : []),
  ...(t.note ? [`  Note: ${t.note}`] : []),
  renderTable({
    rows: t.entries,
    columns: [
      { header: 'Line', width: 4, align: 'right', value: (e) => String(e.line_no) },
      { header: 'Account', width: 34, value: (e) => e.ledger_account_code },
      { header: 'Amount', width: 14, align: 'right', value: (e) => formatAtoms(e.amount_atoms) },
      { header: 'Category', width: 36, value: (e) => e.category_id ?? '' },
      { header: 'Card cycle', width: 36, value: (e) => e.card_cycle_id ?? '' },
    ],
  }),
].join('\n');

async function edit(id: string, args: string[], output: { json: boolean }) {
  const { values } = parse(args, {
    description: { type: 'string' }, note: { type: 'string' }, category: { type: 'string' }, line: { type: 'string' }, cycle: { type: 'string' },
    pays: { type: 'string' },
  }, usage);
  const original = await api.transaction(id);
  const lines = [];
  if (values.category) {
    const category = choose(expenseCategories(await loadCatalog()), values.category, 'category');
    const lineNo = positiveIntOption(values.line, '--line')
      ?? (() => {
        const categorized = original.entries.filter((e) => e.category_id || e.ledger_account_code.startsWith('expense:'));
        if (categorized.length !== 1) throw new UsageError(`This transaction has ${categorized.length} lines with a category; give --line`);
        return categorized[0]!.line_no;
      })();
    lines.push({ lineNo, categoryId: category.id });
  }
  const closesOn = dateOption(values.cycle, '--cycle');
  if (closesOn) {
    const cardLine = original.entries.find((e) => e.card_cycle_id);
    const card = (await api.accounts()).find((a) => a.ledger_account_id === cardLine?.ledger_account_id);
    if (original.transaction_type !== 'CARD_PAYMENT' || !cardLine || !card) throw new UsageError('--cycle only moves a card payment to another statement');
    const cycle = (await api.cardCycles(card.id)).find((c) => c.closes_on === closesOn);
    if (!cycle) throw new UsageError(`${card.stable_name} has no cycle closing on ${closesOn}`);
    lines.push({ lineNo: cardLine.line_no, cardCycleId: cycle.id });
  }
  const pays = values.pays
    ? fixedChargeNamed(openFixedCharges(await api.occurrences({ state: 'SCHEDULED' }), original.effective_date, 45), values.pays)
    : undefined;
  const changes = {
    ...(pays ? { fulfillsOccurrenceId: pays.id } : {}),
    ...(values.description ? { description: values.description } : {}),
    ...(values.note !== undefined ? { note: values.note || null } : {}),
    lines,
  };
  if (!changes.description && changes.note === undefined && !pays && lines.length === 0) throw new UsageError(`Nothing to change\n\n${usage}`);
  emit(await api.editTransaction(id, changes), output, renderTransaction);
}

async function correct(id: string, args: string[], output: { json: boolean }) {
  const { values } = parse(args, { amount: { type: 'string' }, date: { type: 'string' }, description: { type: 'string' } }, usage);
  const change = {
    amountAtoms: values.amount === undefined ? undefined : amountOption(values.amount, usage),
    date: dateOption(values.date, '--date'),
    description: values.description,
  };
  if (Object.values(change).every((value) => value === undefined)) throw new UsageError(`Give --amount, --date, or --description\n\n${usage}`);
  const original = await api.transaction(id);
  const result = await api.correctTransaction(id, { transaction: corrected(original, change) });
  emit(result, output, (r) => `\n  Reversed ${id} (reversal ${r.reversalId})\n  ${r.created ? 'Recorded' : 'Already recorded'} the corrected version: ${r.transactionId}\n`);
}

export const transaction: Command = {
  usage,
  async run([action, id, ...args], output) {
    if (!action || !['show', 'reverse', 'correct', 'edit'].includes(action)) throw new UsageError(usage);
    const transactionId = required(id, 'the transaction id (see: monedero transactions)', usage);
    switch (action) {
      case 'show':
        parse(args, {}, usage);
        return emit(await api.transaction(transactionId), output, renderTransaction);
      case 'reverse': {
        parse(args, {}, usage);
        const result = await api.reverseTransaction(transactionId);
        return emit(result, output, (r) => `\n  ${r.created ? 'Reversed' : 'Already reversed'}: ${transactionId} (reversal ${r.transactionId})\n`);
      }
      case 'correct':
        return correct(transactionId, args, output);
      default:
        return edit(transactionId, args, output);
    }
  },
};
