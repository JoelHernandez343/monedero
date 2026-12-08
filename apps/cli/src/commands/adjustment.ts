import { dateOption, parse, UsageError } from '../cli.ts';
import { today } from '../dates.ts';
import { adjustment as buildAdjustment, cashAccounts, loadCatalog, record } from '../movements.ts';
import { emit } from '../output.ts';
import { amountOption, chooseOrOnly, renderMovement, subcommand } from './movement.ts';

const usage = `Usage: monedero adjustment add (--gain AMOUNT | --loss AMOUNT) [--to CASH]
                               [--date D] [--description TEXT] [--key KEY] [--json]

Money that is neither income nor spending: a gain (e.g. the yield of your debit
account) or a loss (e.g. a difference found when checking the balance).
  --to   the cash account (optional if there is only one)`;

export const adjustment = subcommand('add', usage, async (args, output) => {
  const { values } = parse(args, {
    gain: { type: 'string' }, loss: { type: 'string' }, to: { type: 'string' },
    date: { type: 'string' }, description: { type: 'string' }, key: { type: 'string' },
  }, usage);
  if ((values.gain === undefined) === (values.loss === undefined)) throw new UsageError(`Give --gain or --loss\n\n${usage}`);
  const gainAtoms = values.gain !== undefined ? amountOption(values.gain, usage) : -amountOption(values.loss, usage);
  const date = dateOption(values.date, '--date') ?? today();
  const catalog = await loadCatalog();
  const to = chooseOrOnly(cashAccounts(catalog), values.to, 'cash account', '--to');
  const request = buildAdjustment(catalog, { date, description: values.description, key: values.key, gainAtoms, to });
  const result = await record(request);
  emit({ ...result, type: request.type, date, description: request.description, amountAtoms: gainAtoms > 0n ? gainAtoms : -gainAtoms,
    details: { [gainAtoms > 0n ? 'gain into' : 'loss from']: to.label } }, output, renderMovement);
});
