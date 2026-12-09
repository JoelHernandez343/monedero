import { required, UsageError } from '../cli.ts';
import { api } from '../api.ts';
import { addDays } from '../dates.ts';
import { formatAtoms } from '../money.ts';
import { expense as buildExpense, expenseCategories, openFixedCharges, parseShare, paymentSources, receivables, shareOf, suggestFixedCharge } from '../movements.ts';
import { amountOption, choose, COMMON_HELP, fixedChargeNamed, runMovement, subcommand, text } from './movement.ts';

const usage = `Usage: monedero expense add --amount AMOUNT --account NAME (--category NAME | --owed-by NAME)
                            [--owed AMOUNT | --share 1/2] [--date D] [--description TEXT] [--key KEY] [--json]

An expense paid with a card or a cash account. A card charge goes to the card
cycle of its date.
  --account      the card or cash account that paid, by name or ledger code
  --category     what it was, by name or code (e.g. FOOD)
  --owed-by      someone who will pay you back part or all of it
  --owed         how much of it they owe (default: all of it)
  --share        or which part of it they owe, e.g. 1/2 for a purchase shared in halves
  --pays         the fixed charge it pays (by concept), e.g. a bill paid by hand
${COMMON_HELP}`;

export const expense = subcommand('add', usage, (args, output) => runMovement(args, output, usage, {
  account: { type: 'string' }, category: { type: 'string' }, 'owed-by': { type: 'string' }, owed: { type: 'string' }, pays: { type: 'string' },
  share: { type: 'string' },
}, async ({ values, catalog, amountAtoms, date }) => {
  // Fixed charges exist month by month: make sure this month's is there.
  await api.syncSchedules(addDays(date, 31));
  const open = openFixedCharges(await api.occurrences({ state: 'SCHEDULED' }), date, 45);
  const pays = text(values.pays) ? fixedChargeNamed(open, text(values.pays)!) : undefined;
  const suggestion = pays ? undefined : suggestFixedCharge(open, { date, amountAtoms, description: text(values.description) });
  const source = choose(paymentSources(catalog), required(text(values.account), '--account', usage), 'account');
  const owedBy = text(values['owed-by']);
  const shareText = text(values.share);
  if (shareText !== undefined && text(values.owed) !== undefined) throw new UsageError(`Give --owed or --share, not both\n\n${usage}`);
  const owedAtoms = shareText !== undefined ? shareOf(amountAtoms, parseShare(shareText))
    : text(values.owed) === undefined ? amountAtoms : amountOption(text(values.owed), usage);
  if ((text(values.owed) !== undefined || shareText !== undefined) && !owedBy) throw new UsageError(`--owed and --share need --owed-by\n\n${usage}`);
  const owed = owedBy ? { receivable: choose(receivables(catalog), owedBy, 'person who owes you'), amountAtoms: owedAtoms } : undefined;
  const categoryName = text(values.category);
  if (!categoryName && (!owed || owed.amountAtoms < amountAtoms)) throw new UsageError(`Missing --category\n\n${usage}`);
  const category = categoryName ? choose(expenseCategories(catalog), categoryName, 'category') : undefined;
  return {
    request: buildExpense(catalog, { date, description: text(values.description), key: text(values.key), amountAtoms, source, categoryId: category?.id, owed, paysOccurrenceId: pays?.id }),
    details: {
      on: source.label,
      ...(category ? { category: category.label } : {}),
      ...(owed ? { 'owed by': `${owed.receivable.label} (${owed.amountAtoms === amountAtoms ? 'all of it' : formatAtoms(owed.amountAtoms)})` } : {}),
      ...(pays ? { pays: `${pays.concept} due ${pays.due_on}` } : {}),
      ...(suggestion ? { tip: `looks like ${suggestion.concept} due ${suggestion.due_on}; link it with: transaction edit <id> --pays "${suggestion.concept}"` } : {}),
    },
  };
}));
