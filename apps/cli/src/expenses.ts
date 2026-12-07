import { randomUUID } from 'node:crypto';
import { api, type Account, type Category } from './api.ts';

// Recording an expense, shared by `monedero expense add` and the interactive form.

/** Where an expense can be paid from: a credit card or the spendable envelope of a cash account. */
export interface ExpenseAccount { label: string; ledgerAccountId: string; code: string; isCard: boolean }

export async function expenseAccounts(): Promise<ExpenseAccount[]> {
  const accounts = await api.accounts();
  return accounts
    .filter((a): a is Account & { ledger_account_id: string; ledger_account_code: string } =>
      a.ledger_account_id !== null && a.ledger_account_code !== null
      && (a.account_type === 'CREDIT_CARD' || a.role === 'ENVELOPE_AVAILABLE'))
    .map((a) => ({
      label: a.account_type === 'CREDIT_CARD' ? a.stable_name : `${a.stable_name} (available)`,
      ledgerAccountId: a.ledger_account_id,
      code: a.ledger_account_code,
      isCard: a.account_type === 'CREDIT_CARD',
    }));
}

/** Categories a person picks for an expense; MSI and adjustments come from imports. */
export async function expenseCategories(): Promise<Category[]> {
  return (await api.categories()).filter((c) => !['MSI', 'ADJUSTMENT'].includes(c.code));
}

// The general expense ledger account; categories classify the spending. Only a
// found id is cached: a failed lookup is retried on the next expense.
let expenseAccount: Promise<string> | undefined;
function expenseAccountId(): Promise<string> {
  const lookup = expenseAccount ?? api.ledgerAccounts().then((rows) => {
    const account = rows.find((r) => r.code === 'expense:general');
    if (!account) throw new Error('The API has no expense:general ledger account (see db/seed.sql)');
    return account.id;
  });
  expenseAccount = lookup;
  lookup.catch(() => { if (expenseAccount === lookup) expenseAccount = undefined; });
  return lookup;
}

export interface Expense {
  description: string;
  amountAtoms: bigint;
  account: ExpenseAccount;
  categoryId: string;
  date: string;
  /** Same key, same expense: retrying never records it twice. */
  idempotencyKey?: string;
}

/** Records the expense; a card charge goes to the cycle of its date (the API assigns it). */
export async function recordExpense(expense: Expense) {
  if (expense.amountAtoms <= 0n) throw new Error('An expense needs a positive amount');
  return api.postTransaction({
    type: expense.account.isCard ? 'PURCHASE' : 'CASH_EXPENSE',
    effectiveDate: expense.date,
    description: expense.description,
    idempotencyKey: expense.idempotencyKey ?? `cli:${randomUUID()}`,
    entries: [
      { ledgerAccountId: await expenseAccountId(), amountAtoms: String(expense.amountAtoms), categoryId: expense.categoryId },
      { ledgerAccountId: expense.account.ledgerAccountId, amountAtoms: String(-expense.amountAtoms) },
    ],
  });
}
