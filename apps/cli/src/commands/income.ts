import { api } from '../api.ts';
import { type Command, dateOption, parse, positiveIntOption, required } from '../cli.ts';
import { addDays, today } from '../dates.ts';
import { formatAtoms } from '../money.ts';
import { cashAccounts, expectedIncome, income as buildIncome, incomeSources, loadCatalog } from '../movements.ts';
import { emit } from '../output.ts';
import { amountOption, choose, chooseOrOnly, COMMON_HELP, runMovement, subcommand, text } from './movement.ts';

const usage = `Usage: monedero income add --amount AMOUNT [--to CASH] [--source NAME]
                           [--date D] [--description TEXT] [--key KEY] [--json]

Money coming in, e.g. the fortnight's salary, into what can be spent.
  --to       the cash account that received it (optional if there is only one)
  --source   where it came from: salary (default) or another income account
${COMMON_HELP}`;

const add = subcommand('add', usage, (args, output) => runMovement(args, output, usage, {
  to: { type: 'string' }, source: { type: 'string' },
}, async ({ values, catalog, amountAtoms, date }) => {
  const to = chooseOrOnly(cashAccounts(catalog), text(values.to), 'cash account', '--to');
  const from = choose(incomeSources(catalog), text(values.source) ?? 'salary', 'income source');
  return {
    request: buildIncome({ date, description: text(values.description), key: text(values.key), amountAtoms, to, from }),
    details: { from: from.label, to: to.label },
  };
}));

const expectUsage = `Usage: monedero income expect --amount AMOUNT --day N [--to CASH] [--concept TEXT]
                              [--from YYYY-MM-DD] [--key KEY] [--json]

Income expected every month on a day, e.g. the salary: once for the 15th and once
with --day 31 (the last day of every month). Each expected salary starts a
fortnight in the projection (monedero projection).
  --to       the cash account it arrives in (optional if there is only one)
  --concept  default "Salary"
  --from     first month it applies (default: tomorrow)`;

const expect = subcommand('expect', expectUsage, async (args, output) => {
  const { values } = parse(args, {
    amount: { type: 'string' }, day: { type: 'string' }, to: { type: 'string' }, concept: { type: 'string' },
    from: { type: 'string' }, key: { type: 'string' },
  }, expectUsage);
  const to = chooseOrOnly(cashAccounts(await loadCatalog()), values.to, 'cash account', '--to');
  const request = expectedIncome({
    to,
    concept: values.concept ?? 'Salary',
    amountAtoms: amountOption(values.amount, expectUsage),
    day: required(positiveIntOption(values.day, '--day'), '--day', expectUsage),
    startsOn: dateOption(values.from, '--from') ?? addDays(today(), 1),
    key: values.key,
  });
  const created = await api.createSchedule(request);
  const day = request.recurring?.expectedDay;
  emit(created, output, (r) => `\n  ${r.created ? 'Expected' : 'Already expected'}: ${request.concept}, ${formatAtoms(request.recurring?.expectedAtoms ?? '0')} into ${to.label} every ${day === 31 ? 'last day' : `day ${day}`} of the month\n`);
});

export const income: Command = {
  usage: `${usage}\n\n${expectUsage}`,
  run: (args, output) => (args[0] === 'expect' ? expect.run(args, output) : add.run(args, output)),
};
