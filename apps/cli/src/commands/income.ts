import { cashAccounts, income as buildIncome, incomeSources } from '../movements.ts';
import { choose, chooseOrOnly, COMMON_HELP, runMovement, subcommand, text } from './movement.ts';

const usage = `Usage: monedero income add --amount AMOUNT [--to CASH] [--source NAME]
                           [--date D] [--description TEXT] [--key KEY] [--json]

Money coming in, e.g. the fortnight's salary, into what can be spent.
  --to       the cash account that received it (optional if there is only one)
  --source   where it came from: salary (default) or another income account
${COMMON_HELP}`;

export const income = subcommand('add', usage, (args, output) => runMovement(args, output, usage, {
  to: { type: 'string' }, source: { type: 'string' },
}, async ({ values, catalog, amountAtoms, date }) => {
  const to = chooseOrOnly(cashAccounts(catalog), text(values.to), 'cash account', '--to');
  const from = choose(incomeSources(catalog), text(values.source) ?? 'salary', 'income source');
  return {
    request: buildIncome({ date, description: text(values.description), key: text(values.key), amountAtoms, to, from }),
    details: { from: from.label, to: to.label },
  };
}));
