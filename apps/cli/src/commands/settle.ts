import { api } from '../api.ts';
import { type Command, dateOption, parse, required } from '../cli.ts';
import { today } from '../dates.ts';
import { formatAtoms } from '../money.ts';
import { cashAccounts, loadCatalog, people, record, settleUp } from '../movements.ts';
import { emit } from '../output.ts';
import { amountOption, choose, chooseOrOnly, COMMON_HELP, type MovementReport, renderMovement } from './movement.ts';

const usage = `Usage: monedero settle <person> [--amount AMOUNT] [--account CASH]
                        [--date D] [--description TEXT] [--key KEY] [--json]

Settles up with someone, by their balance: when you owe them, you pay them; when
they owe you, they paid you. Without --amount, all of it. What they still owe you
after it stays for the next time.
  --account  the cash account it moves through (optional if there is only one)
${COMMON_HELP.split('\n').filter((line) => !line.includes('--amount')).join('\n')}
  --amount   part of the balance (default: all of it)`;

export const settle: Command = {
  usage,
  async run(args, output) {
    const { values, positionals } = parse(args, {
      amount: { type: 'string' }, account: { type: 'string' }, date: { type: 'string' }, description: { type: 'string' }, key: { type: 'string' },
    }, usage);
    const catalog = await loadCatalog();
    const person = choose(people(catalog), required(positionals[0], 'the person to settle with', usage), 'person');
    const cash = chooseOrOnly(cashAccounts(catalog), values.account, 'cash account', '--account');
    const date = dateOption(values.date, '--date') ?? today();
    const balance = (await api.balances(date)).find((b) => b.id === person.ledgerAccountId);
    const request = settleUp({
      date, description: values.description, key: values.key, person, cash,
      balanceAtoms: BigInt(balance?.balance_atoms ?? '0'),
      amountAtoms: values.amount === undefined ? undefined : amountOption(values.amount, usage),
    });
    const amountAtoms = BigInt(request.entries[0]?.amountAtoms ?? '0');
    const result = await record(request);
    const youPay = request.type === 'SETTLEMENT';
    emit({
      ...result, type: request.type, date, description: request.description, amountAtoms: amountAtoms < 0n ? -amountAtoms : amountAtoms,
      details: youPay ? { to: person.label, from: cash.label } : { from: person.label, to: cash.label },
    } satisfies MovementReport, output, renderMovement);
  },
};

/** What someone's balance means, in words. */
export const balanceInWords = (name: string, balanceAtoms: bigint) => balanceAtoms === 0n
  ? `You and ${name} are even`
  : balanceAtoms > 0n ? `${name} owes you ${formatAtoms(balanceAtoms)}` : `You owe ${name} ${formatAtoms(-balanceAtoms)}`;
