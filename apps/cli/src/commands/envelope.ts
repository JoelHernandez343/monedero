import { UsageError } from '../cli.ts';
import { cashAccounts, envelopeMove, envelopes } from '../movements.ts';
import { choose, chooseOrOnly, COMMON_HELP, runMovement, subcommand, text } from './movement.ts';

const usage = `Usage: monedero envelope move --amount AMOUNT (--to ENVELOPE | --from ENVELOPE | --from E --to E)
                               [--account CASH] [--date D] [--description TEXT] [--key KEY] [--json]

Moves money between envelopes of a cash account, e.g. setting aside savings.
The side left out is what can be spent ("available").
  --to        envelope that receives it, e.g. Savings
  --from      envelope it comes out of
  --account   the cash account (optional if there is only one)
${COMMON_HELP}`;

export const envelope = subcommand('move', usage, (args, output) => runMovement(args, output, usage, {
  to: { type: 'string' }, from: { type: 'string' }, account: { type: 'string' },
}, async ({ values, catalog, amountAtoms, date }) => {
  if (!text(values.to) && !text(values.from)) throw new UsageError(`Give --to, --from, or both\n\n${usage}`);
  const account = chooseOrOnly(cashAccounts(catalog), text(values.account), 'cash account', '--account');
  const own = envelopes(catalog, account.financialAccountId);
  const available = own[0]!;
  const from = text(values.from) ? choose(own, text(values.from)!, 'envelope') : available;
  const to = text(values.to) ? choose(own, text(values.to)!, 'envelope') : available;
  return {
    request: envelopeMove({ date, description: text(values.description), key: text(values.key), amountAtoms, from, to }),
    details: { from: from.label, to: to.label },
  };
}));
