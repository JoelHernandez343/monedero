import { type Command, dateOption, parse, pick, required, UsageError } from '../cli.ts';
import { today } from '../dates.ts';
import { expenseAccounts, expenseCategories, recordExpense } from '../expenses.ts';
import { formatAtoms, parseAmountToAtoms } from '../money.ts';
import { emit } from '../output.ts';

const usage = `Usage: monedero expense add --description TEXT --amount AMOUNT --account NAME --category NAME
                            [--date YYYY-MM-DD] [--key KEY] [--json]

Records an expense paid with a card or a cash account.
  --amount     "1200.50", "$350", or a sum such as "1200+350-50"
  --account    a card or cash account, by name or ledger code
  --category   by name or code, e.g. FOOD
  --date       default: today
  --key        idempotency key: running again with the same key never records twice`;

export interface ExpenseReport {
  transactionId: string;
  created: boolean;
  date: string;
  description: string;
  amountAtoms: bigint;
  account: string;
  category: string;
}

async function add(args: string[], output: { json: boolean }) {
  const { values } = parse(args, {
    description: { type: 'string' }, amount: { type: 'string' }, account: { type: 'string' },
    category: { type: 'string' }, date: { type: 'string' }, key: { type: 'string' },
  }, usage);
  const description = required(values.description, '--description', usage).trim();
  const amountText = required(values.amount, '--amount', usage);
  const amountAtoms = parseAmountToAtoms(amountText);
  if (amountAtoms === undefined || amountAtoms <= 0n) throw new UsageError(`--amount must be a positive amount, got "${amountText}"`);
  const date = dateOption(values.date, '--date') ?? today();

  const [accounts, categories] = await Promise.all([expenseAccounts(), expenseCategories()]);
  const account = pick(accounts, required(values.account, '--account', usage), (a) => [a.label.replace(/ \(available\)$/, ''), a.label, a.code], 'account');
  const category = pick(categories, required(values.category, '--category', usage), (c) => [c.display_name, c.code], 'category');

  const result = await recordExpense({
    description, amountAtoms, account, categoryId: category.id, date, ...(values.key ? { idempotencyKey: values.key } : {}),
  });
  const report: ExpenseReport = {
    ...result, date, description, amountAtoms, account: account.label, category: category.display_name,
  };
  emit(report, output, (r) => `\n  ${r.created ? 'Recorded' : 'Already recorded'}: ${r.description}, ${formatAtoms(r.amountAtoms)} on ${r.account} (${r.category}, ${r.date})\n`);
}

export const expense: Command = {
  usage,
  async run(args, output) {
    if (args[0] !== 'add') throw new UsageError(usage);
    return add(args.slice(1), output);
  },
};
