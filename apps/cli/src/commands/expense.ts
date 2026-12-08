import { required, UsageError } from '../cli.ts';
import { formatAtoms } from '../money.ts';
import { expense as buildExpense, expenseCategories, paymentSources, receivables } from '../movements.ts';
import { amountOption, choose, COMMON_HELP, runMovement, subcommand, text } from './movement.ts';

const usage = `Usage: monedero expense add --amount AMOUNT --account NAME (--category NAME | --owed-by NAME)
                            [--owed AMOUNT] [--date D] [--description TEXT] [--key KEY] [--json]

An expense paid with a card or a cash account. A card charge goes to the card
cycle of its date.
  --account      the card or cash account that paid, by name or ledger code
  --category     what it was, by name or code (e.g. FOOD)
  --owed-by      someone who will pay you back part or all of it
  --owed         how much of it they owe (default: all of it)
${COMMON_HELP}`;

export const expense = subcommand('add', usage, (args, output) => runMovement(args, output, usage, {
  account: { type: 'string' }, category: { type: 'string' }, 'owed-by': { type: 'string' }, owed: { type: 'string' },
}, async ({ values, catalog, amountAtoms, date }) => {
  const source = choose(paymentSources(catalog), required(text(values.account), '--account', usage), 'account');
  const owedBy = text(values['owed-by']);
  const owedAtoms = text(values.owed) === undefined ? amountAtoms : amountOption(text(values.owed), usage);
  if (text(values.owed) !== undefined && !owedBy) throw new UsageError(`--owed needs --owed-by\n\n${usage}`);
  const owed = owedBy ? { receivable: choose(receivables(catalog), owedBy, 'person who owes you'), amountAtoms: owedAtoms } : undefined;
  const categoryName = text(values.category);
  if (!categoryName && (!owed || owed.amountAtoms < amountAtoms)) throw new UsageError(`Missing --category\n\n${usage}`);
  const category = categoryName ? choose(expenseCategories(catalog), categoryName, 'category') : undefined;
  return {
    request: buildExpense(catalog, { date, description: text(values.description), key: text(values.key), amountAtoms, source, categoryId: category?.id, owed }),
    details: {
      on: source.label,
      ...(category ? { category: category.label } : {}),
      ...(owed ? { 'owed by': `${owed.receivable.label} (${owed.amountAtoms === amountAtoms ? 'all of it' : formatAtoms(owed.amountAtoms)})` } : {}),
    },
  };
}));
