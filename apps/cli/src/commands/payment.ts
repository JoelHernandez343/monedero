import { api } from '../api.ts';
import { dateOption, required, UsageError } from '../cli.ts';
import { formatAtoms } from '../money.ts';
import { cardPayment, cards, cashAccounts, cycleToPay } from '../movements.ts';
import { choose, chooseOrOnly, COMMON_HELP, runMovement, subcommand, text } from './movement.ts';

const usage = `Usage: monedero payment add --card NAME --amount AMOUNT [--cycle YYYY-MM-DD] [--from CASH]
                            [--date D] [--description TEXT] [--key KEY] [--json]

A card payment from a cash account, applied to one statement.
  --card    the card paid
  --cycle   closing date of the statement it pays (default: the latest closed
            statement with something pending; see: monedero cycles <card>)
  --from    the cash account it came from (optional if there is only one)
${COMMON_HELP}`;

export const payment = subcommand('add', usage, (args, output) => runMovement(args, output, usage, {
  card: { type: 'string' }, cycle: { type: 'string' }, from: { type: 'string' },
}, async ({ values, catalog, amountAtoms, date }) => {
  const card = choose(cards(catalog), required(text(values.card), '--card', usage), 'card');
  const from = chooseOrOnly(cashAccounts(catalog), text(values.from), 'cash account', '--from');
  const cycles = await api.cardCycles(card.financialAccountId);
  const closesOn = dateOption(text(values.cycle), '--cycle');
  const cycle = closesOn ? cycles.find((c) => c.closes_on === closesOn) : cycleToPay(cycles, date);
  if (!cycle) {
    throw new UsageError(closesOn
      ? `${card.label} has no cycle closing on ${closesOn}. Closing dates: ${cycles.slice(-6).map((c) => c.closes_on).join(', ')}`
      : `${card.label} has no closed cycle on or before ${date}; give --cycle`);
  }
  return {
    request: cardPayment({
      date, description: text(values.description), key: text(values.key), amountAtoms, card, cycleId: cycle.id, from,
    }),
    details: { card: card.label, statement: `closing ${cycle.closes_on} (${formatAtoms(cycle.pending_atoms)} pending before)`, from: from.label },
  };
}));
