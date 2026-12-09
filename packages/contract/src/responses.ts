import { z } from 'zod';
import { atomsText, id, isoDate, month } from './primitives.ts';

// Response bodies. The API types what it returns with z.input; clients parse with
// the schema, so a change on one side fails the other side's typecheck or tests.
// Columns that the database constrains to a list of values (types, statuses) are
// plain strings here: requests validate them, responses only pass them along.

const nullable = <T extends z.ZodType>(schema: T) => schema.nullable();

export const ledgerAccount = z.object({
  id,
  code: z.string(),
  display_name: nullable(z.string()),
  account_class: z.string(),
  role: z.string(),
  normal_balance: z.string(),
  allows_direct_posting: z.boolean(),
  financial_account_id: nullable(id),
  /** The person or institution a receivable or payable is with. */
  party_id: nullable(id),
});

export const party = z.object({ id, kind: z.string(), display_name: z.string() });

export const category = z.object({ id, parent_id: nullable(id), code: z.string(), display_name: z.string() });

export const account = z.object({
  id,
  stable_name: z.string(),
  account_type: z.string(),
  status: z.string(),
  credit_limit_atoms: nullable(atomsText),
  closing_day: nullable(z.number().int()),
  payment_window_days: nullable(z.number().int()),
  ledger_account_id: nullable(id),
  ledger_account_code: nullable(z.string()),
  role: nullable(z.string()),
});

export const card = z.object({
  id,
  stable_name: z.string(),
  status: z.string(),
  credit_limit_atoms: nullable(atomsText),
  closing_day: nullable(z.number().int()),
  payment_window_days: nullable(z.number().int()),
  closed_on: nullable(isoDate),
  aliases: z.array(z.object({ alias: z.string(), source_system: z.string() })),
});
export const cardCreated = z.object({ financialAccountId: id, ledgerAccountId: id, created: z.boolean() });
export const cycleCreated = z.object({ cycleId: id, created: z.boolean() });
export const cycleUpdated = z.object({
  id,
  starts_on: isoDate,
  closes_on: isoDate,
  due_on: isoDate,
  /** Lines linked to the cycle whose date is now outside it; they stay linked. */
  entries_outside: z.number().int(),
});
export const cardCycle = z.object({ id, starts_on: isoDate, closes_on: isoDate, due_on: isoDate, pending_atoms: atomsText });

export const transactionPosted = z.object({ transactionId: id, created: z.boolean() });

export const transactionSummary = z.object({
  id,
  transaction_type: z.string(),
  effective_date: isoDate,
  description: z.string(),
  idempotency_key: z.string(),
  amount_atoms: atomsText,
  /** Set on a reversal: the transaction it reverses. */
  reversal_of_id: nullable(id),
  /** Set on a reversed transaction: its reversal. */
  reversed_by_id: nullable(id),
});

export const transactionDetail = z.object({
  id,
  workspace_id: id,
  transaction_type: z.string(),
  status: z.string(),
  reality: z.string(),
  scenario_id: nullable(id),
  occurred_at: z.string(),
  effective_date: isoDate,
  description: z.string(),
  merchant_party_id: nullable(id),
  note: nullable(z.string()),
  reversal_of_id: nullable(id),
  reversed_by_id: nullable(id),
  /** The scheduled occurrence (MSI installment, fixed charge) this transaction paid. */
  fulfills_occurrence_id: nullable(id),
  idempotency_key: z.string(),
  created_at: z.string(),
  posted_at: nullable(z.string()),
  edited_at: nullable(z.string()),
  created_by: nullable(z.string()),
  entries: z.array(z.object({
    line_no: z.number().int(),
    ledger_account_id: id,
    ledger_account_code: z.string(),
    category_id: nullable(id),
    card_cycle_id: nullable(id),
    amount_atoms: atomsText,
    memo: nullable(z.string()),
    external_ref: nullable(z.string()),
  })),
});

export const transactionCorrected = z.object({ reversalId: id, transactionId: id, created: z.boolean() });

export const scheduleCreated = z.object({
  scheduleId: id,
  created: z.boolean(),
  occurrences: z.array(z.object({ id, sequenceNo: z.number().int(), state: z.string() })),
});

/** A scheduled installment, fixed charge, or expected income, with its plan. */
export const scheduledOccurrence = z.object({
  id,
  schedule_id: id,
  sequence_no: z.number().int(),
  due_on: isoDate,
  expected_atoms: atomsText,
  state: z.string(),
  fulfilled_transaction_id: nullable(id),
  schedule_type: z.string(),
  concept: z.string(),
  account: z.string(),
  account_id: id,
  direction: nullable(z.string()),
  auto_pay: nullable(z.boolean()),
  installment_count: nullable(z.number().int()),
});

/**
 * What charge-due did: occurrences created, installments charged now, and the
 * fixed charges it leaves waiting (to confirm, or to pay by hand).
 */
export const chargeDueResult = z.object({
  until: isoDate,
  generated: z.number().int(),
  charged: z.array(z.object({ occurrence_id: id, concept: z.string(), due_on: isoDate, amount_atoms: atomsText, transaction_id: id, created: z.boolean() })),
  waiting: z.array(scheduledOccurrence),
});

/** What still needs attention on a date. */
export const pendingReport = z.object({
  as_of: isoDate,
  until: isoDate,
  /** Statements already closed with something left to pay, due by `until` or overdue. */
  statements: z.array(z.object({ cycle_id: id, card: z.string(), closes_on: isoDate, due_on: isoDate, pending_atoms: atomsText })),
  /** Due MSI installments not charged yet (charge-due charges them). */
  to_charge: z.array(scheduledOccurrence),
  /** Due fixed charges the bank charges by itself, waiting to be confirmed as they happened. */
  to_confirm: z.array(scheduledOccurrence),
  /** Due fixed charges paid by hand that no expense pays yet. */
  to_pay_by_hand: z.array(scheduledOccurrence),
});

export const schedulesSynced = z.object({ generated: z.number().int() });
export const scheduleCancelled = z.object({ cancelledOccurrences: z.number().int() });
export const purchaseCancelled = z.object({
  refundTransactionId: nullable(id),
  settleTransactionId: nullable(id),
  cancelledOccurrences: z.number().int(),
  /** The plan's status after it: ACTIVE when the installments go on. */
  status: z.string(),
  created: z.boolean(),
});

export const scheduleSummary = z.object({
  id,
  schedule_type: z.string(),
  concept: z.string(),
  status: z.string(),
  starts_on: isoDate,
  ends_on: nullable(isoDate),
  account: z.string(),
  total_amount_atoms: nullable(atomsText),
  installment_count: nullable(z.number().int()),
  direction: nullable(z.string()),
  expected_amount_atoms: nullable(atomsText),
  cadence: nullable(z.string()),
  fulfilled: z.number().int(),
  pending: z.number().int(),
  pending_atoms: atomsText,
  next_due_on: nullable(isoDate),
});

export const balance = z.object({
  id,
  code: z.string(),
  display_name: nullable(z.string()),
  account_class: z.string(),
  role: z.string(),
  balance_atoms: atomsText,
});

export const spending = z.object({
  category_id: nullable(id),
  code: nullable(z.string()),
  display_name: nullable(z.string()),
  spent_atoms: atomsText,
});

export const envelope = z.object({ code: z.string(), name: nullable(z.string()), balance: atomsText });

export const cashReportRow = z.object({
  date: isoDate,
  income: atomsText,
  adjustments: atomsText,
  card_payments: atomsText,
  available: atomsText,
  envelopes: z.array(envelope),
  total: atomsText,
});

export const debtReportRow = z.object({
  id,
  account: z.string(),
  starts_on: isoDate,
  closes_on: isoDate,
  due_on: isoDate,
  monthly_spending: atomsText,
  transport: atomsText,
  food: atomsText,
  deferred: atomsText,
  fixed: atomsText,
  external: atomsText,
  subtotal: atomsText,
  prepaid: atomsText,
  subtotal_debt: atomsText,
  payments: atomsText,
  pending: atomsText,
});

/** A fortnight: from a salary, received or expected, to the day before the next one. */
export const fortnight = z.object({ starts_on: isoDate, ends_on: isoDate, projected: z.boolean() });

/**
 * What was recorded with someone in a period. A balance is positive when they owe
 * you and negative when you owe them; each line says which side it is on.
 */
export const partyStatement = z.object({
  party_id: id,
  party: z.string(),
  from: isoDate,
  to: isoDate,
  opening_atoms: atomsText,
  lines: z.array(z.object({
    date: isoDate,
    transaction_id: id,
    description: z.string(),
    side: z.enum(['THEY_OWE', 'YOU_OWE', 'SETTLED']),
    /** Its effect on the balance. */
    atoms: atomsText,
  })),
  they_owe_atoms: atomsText,
  you_owe_atoms: atomsText,
  /** Paid in the period: positive when you paid them, negative when they paid you. */
  settled_atoms: atomsText,
  closing_atoms: atomsText,
});

/** A simulation and its plans. */
export const scenario = z.object({
  id,
  name: z.string(),
  status: z.string(),
  plans: z.array(z.object({
    schedule_id: id,
    concept: z.string(),
    schedule_type: z.string(),
    account: z.string(),
    starts_on: isoDate,
    /** An MSI plan's total, or a recurring plan's amount each time. */
    amount_atoms: atomsText,
    installment_count: nullable(z.number().int()),
  })),
});
export const scenarioCreated = z.object({ scenarioId: id, created: z.boolean() });
/** What accepting or archiving a scenario changed. */
export const scenarioUpdated = z.object({ scenarioId: id, status: z.string(), plans: z.number().int() });

export const budget = z.object({ id, starts_on: month, discretionary_atoms: atomsText, alert_atoms: atomsText });
export const budgetSet = z.object({ budgetId: id, created: z.boolean() });

/**
 * A month of the budget: the statements that close in it and the cash spent in
 * it. In a projection, the total adds what is still to come, the remaining
 * budget included.
 */
export const budgetMonth = z.object({
  month,
  discretionary_target_atoms: atomsText,
  discretionary_spent_atoms: atomsText,
  /** What is left to spend; it is discarded once the month is over. */
  remaining_atoms: atomsText,
  total_atoms: atomsText,
  alert_atoms: atomsText,
  over_alert: z.boolean(),
  /** In a projection: when the remaining budget is paid, with the month's last statement. */
  pays_on: nullable(isoDate),
});

/**
 * What is coming, computed from pending MSI installments, fixed charges, and
 * expected income; nothing of it is recorded.
 */
export const projection = z.object({
  as_of: isoDate,
  until: isoDate,
  /** Statements still to pay, from the oldest not yet due; `cycle_id` is null for a cycle that does not exist yet. */
  cycles: z.array(z.object({
    cycle_id: nullable(id),
    card: z.string(),
    account_id: id,
    starts_on: isoDate,
    closes_on: isoDate,
    due_on: isoDate,
    /** What is recorded and not paid yet. */
    recorded_atoms: atomsText,
    installments_atoms: atomsText,
    fixed_atoms: atomsText,
    /** What the statement will ask for: recorded plus projected. */
    total_atoms: atomsText,
    /** The part of the total that comes from simulations. */
    simulated_atoms: atomsText,
  })),
  /** Each projected movement: an installment or fixed charge still to come, or expected income. */
  items: z.array(z.object({
    occurrence_id: nullable(id),
    schedule_id: id,
    concept: z.string(),
    kind: z.enum(['INSTALLMENT', 'FIXED', 'INCOME']),
    date: isoDate,
    atoms: atomsText,
    account: z.string(),
    /** The statement it lands on, for a card. */
    closes_on: nullable(isoDate),
    /** The scenario of a simulated movement; null when it is real. */
    scenario: nullable(z.string()),
    /** Someone it moves the balance with: their share of it (positive), or what you owe them (negative). */
    party: nullable(z.string()),
    party_atoms: atomsText,
  })),
  /**
   * Fortnights from the current one: each starts with a salary (received or
   * expected) and pays the statements due right after it.
   */
  /** Each budget month from the current one: what was spent, what is left, and the projected total. */
  budgets: z.array(budgetMonth),
  fortnights: z.array(z.object({
    starts_on: isoDate,
    ends_on: isoDate,
    /** False for the current fortnight, which started with a salary already received. */
    projected: z.boolean(),
    opening_atoms: atomsText,
    income_atoms: atomsText,
    card_payments: z.array(z.object({ card: z.string(), closes_on: isoDate, due_on: isoDate, atoms: atomsText })),
    card_payments_atoms: atomsText,
    /** The remaining budget of each month paid in the fortnight. */
    budget: z.array(z.object({ month, atoms: atomsText })),
    budget_atoms: atomsText,
    /** Each person's balance through the fortnight: what you owe them is paid in it; what they owe you is carried. */
    parties: z.array(z.object({
      party: z.string(),
      opening_atoms: atomsText,
      they_owe_atoms: atomsText,
      you_owe_atoms: atomsText,
      settle_atoms: atomsText,
      closing_atoms: atomsText,
    })),
    settlements_atoms: atomsText,
    /** Fixed charges paid from cash in the fortnight. */
    fixed_atoms: atomsText,
    left_atoms: atomsText,
  })),
});

export const apiError = z.object({ error: z.string(), message: z.string().optional() });

export type LedgerAccount = z.infer<typeof ledgerAccount>;
export type Party = z.infer<typeof party>;
export type Category = z.infer<typeof category>;
export type Account = z.infer<typeof account>;
export type CardCycle = z.infer<typeof cardCycle>;
export type Card = z.infer<typeof card>;
export type Occurrence = z.infer<typeof scheduledOccurrence>;
export type ChargeDueResult = z.infer<typeof chargeDueResult>;
export type Projection = z.infer<typeof projection>;
export type BudgetMonth = z.infer<typeof budgetMonth>;
export type Budget = z.infer<typeof budget>;
export type Scenario = z.infer<typeof scenario>;
export type Fortnight = z.infer<typeof fortnight>;
export type PartyStatement = z.infer<typeof partyStatement>;
export type PendingReport = z.infer<typeof pendingReport>;
export type TransactionSummary = z.infer<typeof transactionSummary>;
export type TransactionDetail = z.infer<typeof transactionDetail>;
export type ScheduleSummary = z.infer<typeof scheduleSummary>;
export type Balance = z.infer<typeof balance>;
export type Spending = z.infer<typeof spending>;
export type Envelope = z.infer<typeof envelope>;
export type CashReportRow = z.infer<typeof cashReportRow>;
export type DebtReportRow = z.infer<typeof debtReportRow>;
