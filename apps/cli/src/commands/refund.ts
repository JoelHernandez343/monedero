import { required } from '../cli.ts';
import { expenseCategories, paymentSources, refund as buildRefund } from '../movements.ts';
import { choose, COMMON_HELP, runMovement, subcommand, text } from './movement.ts';

const usage = `Usage: monedero refund add --account NAME --amount AMOUNT --category NAME
                           [--date D] [--description TEXT] [--key KEY] [--json]

Money returned for a purchase. On a card it lowers the cycle of its date.
  --account    the card or cash account it went back to
  --category   the category of the original purchase
${COMMON_HELP}`;

export const refund = subcommand('add', usage, (args, output) => runMovement(args, output, usage, {
  account: { type: 'string' }, category: { type: 'string' },
}, async ({ values, catalog, amountAtoms, date }) => {
  const to = choose(paymentSources(catalog), required(text(values.account), '--account', usage), 'account');
  const category = choose(expenseCategories(catalog), required(text(values.category), '--category', usage), 'category');
  return {
    request: buildRefund(catalog, { date, description: text(values.description), key: text(values.key), amountAtoms, to, categoryId: category.id }),
    details: { to: to.label, category: category.label },
  };
}));
