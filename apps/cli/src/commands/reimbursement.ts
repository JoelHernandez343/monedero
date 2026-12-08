import { required } from '../cli.ts';
import { cashAccounts, receivables, reimbursement as buildReimbursement } from '../movements.ts';
import { choose, chooseOrOnly, COMMON_HELP, runMovement, subcommand, text } from './movement.ts';

const usage = `Usage: monedero reimbursement add --from NAME --amount AMOUNT [--to CASH]
                                  [--date D] [--description TEXT] [--key KEY] [--json]

Someone paying you back what they owed (see expense add --owed-by).
  --from   the person paying you back
  --to     the cash account that received it (optional if there is only one)
${COMMON_HELP}`;

export const reimbursement = subcommand('add', usage, (args, output) => runMovement(args, output, usage, {
  from: { type: 'string' }, to: { type: 'string' },
}, async ({ values, catalog, amountAtoms, date }) => {
  const from = choose(receivables(catalog), required(text(values.from), '--from', usage), 'person who owes you');
  const to = chooseOrOnly(cashAccounts(catalog), text(values.to), 'cash account', '--to');
  return {
    request: buildReimbursement({ date, description: text(values.description), key: text(values.key), amountAtoms, from, to }),
    details: { from: from.label, to: to.label },
  };
}));
