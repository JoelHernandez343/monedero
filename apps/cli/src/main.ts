#!/usr/bin/env bun
import { type Command, UsageError } from './cli.ts';

const HELP = `Monedero CLI

Usage:
  monedero                         Interactive mode
  monedero balances                Balance of every account
  monedero cards                   Cards with their terms; cards edit <card> changes them
  monedero cycles [<card>]         Card cycles: spending, payments, pending
  monedero cycles edit <id>        Correct a cycle's dates
  monedero spending                Spending by category in a month
  monedero schedules               MSI to pay and fixed charges; schedules charge charges what is due
  monedero msi add                 A purchase on interest-free installments
  monedero fixed add               A monthly fixed charge
  monedero transactions            Latest transactions
  monedero transaction <action>    Show, reverse, correct, or edit a transaction
  monedero expense add             Record an expense (or a purchase someone owes you)
  monedero income add              Record income, e.g. the fortnight's salary
  monedero income expect           Income expected every month, e.g. the salary
  monedero payment add             Pay a card statement
  monedero envelope move           Move money between envelopes (set aside, take out)
  monedero reimbursement add       Someone pays you back
  monedero settle <person>         Settle up with someone: pay what you owe, or what they paid you
  monedero party <person>          Your balance with someone in a fortnight, like a sheet
  monedero refund add              Money returned for a purchase
  monedero adjustment add          A gain (e.g. a yield) or a loss that is not spending
  monedero fortnight status        What is pending when a fortnight starts
  monedero projection              Statements and fortnights to come, until the last MSI
  monedero budget                  Discretionary spending and totals by month; budget set changes it
  monedero scenario                Simulations: hypothetical MSI and fixed charges for the projection
  monedero migrate <step>          Spreadsheet migration: import, compare, export

  monedero <command> --help        Options of a command
  --json                           Any command's result as JSON on stdout (amounts as
                                   strings of atoms); progress and errors go to stderr

The API must be running (mise run dev); MONEDERO_API_URL changes it (default http://localhost:3000).
Inputs (workbook.json): MONEDERO_DATA_DIR, default data/. Outputs (exports/): MONEDERO_OUTPUT_DIR, default out/.`;

// Each command loads only when used, so the CLI starts fast.
const COMMANDS: Record<string, () => Promise<Command>> = {
  balances: async () => (await import('./commands/balances.tsx')).balances,
  cards: async () => (await import('./commands/cards.tsx')).cards,
  cycles: async () => (await import('./commands/cycles.tsx')).cycles,
  spending: async () => (await import('./commands/spending.tsx')).spending,
  schedules: async () => (await import('./commands/schedules.tsx')).schedules,
  transactions: async () => (await import('./commands/transactions.tsx')).transactions,
  transaction: async () => (await import('./commands/transaction.tsx')).transaction,
  expense: async () => (await import('./commands/expense.ts')).expense,
  income: async () => (await import('./commands/income.ts')).income,
  payment: async () => (await import('./commands/payment.ts')).payment,
  envelope: async () => (await import('./commands/envelope.ts')).envelope,
  reimbursement: async () => (await import('./commands/reimbursement.ts')).reimbursement,
  settle: async () => (await import('./commands/settle.ts')).settle,
  party: async () => (await import('./commands/party.tsx')).party,
  refund: async () => (await import('./commands/refund.ts')).refund,
  msi: async () => (await import('./commands/msi.ts')).msi,
  adjustment: async () => (await import('./commands/adjustment.ts')).adjustment,
  fortnight: async () => (await import('./commands/fortnight.tsx')).fortnight,
  projection: async () => (await import('./commands/projection.tsx')).projection,
  budget: async () => (await import('./commands/budget.tsx')).budget,
  scenario: async () => (await import('./commands/scenario.tsx')).scenario,
  fixed: async () => (await import('./commands/msi.ts')).fixed,
  migrate: async () => (await import('./commands/migrate/index.ts')).migrate,
};

async function main(argv: string[]): Promise<void> {
  // --json and --help apply to every command, wherever they appear.
  const json = argv.includes('--json');
  const help = argv.includes('--help') || argv.includes('-h');
  const [name, ...args] = argv.filter((arg) => !['--json', '--help', '-h'].includes(arg));

  if (name === undefined) {
    if (help) return void console.log(HELP);
    const { runInteractive } = await import('./ui/interactive.tsx');
    return runInteractive();
  }
  const load = COMMANDS[name];
  if (!load) throw new UsageError(`Unknown command "${name}"\n\n${HELP}`);
  const command = await load();
  if (help) return void console.log(command.usage);
  await command.run(args, { json });
}

// exitCode, not process.exit: exiting at once can cut output still being
// written to a pipe. Usage mistakes exit with 2, other errors with 1.
main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
});
