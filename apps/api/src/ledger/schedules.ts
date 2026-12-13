import type { CancelPurchase, ConfirmOccurrence, CreateSchedule } from '@monedero/contract';
import type { Database } from '../db/client.ts';
import { addDays, addMonths, dayOfMonth } from '../dates.ts';
import { batches } from '../db/writes.ts';
import { uuidv7 } from '../ids.ts';
import { money } from '../http.ts';
import { LedgerError } from './errors.ts';
import { findByIdempotencyKey, postTransaction, type PostTransactionInput } from './post-transaction.ts';

// When scheduled money is due, and charging it. The rules live here so every
// client (the CLI today, a scheduled job in AWS later) shares them.

type Occurrence = CreateSchedule['occurrences'][number];

/** The closing date of the cycle a date falls in, from the card's closing day. */
const closingOf = (date: string, closingDay: number) => {
  const thisMonth = dayOfMonth(date, closingDay);
  return thisMonth >= date ? thisMonth : addMonths(thisMonth, 1, closingDay);
};

/** Statements charge whole cents: 1 cent = 100 atoms. */
const CENT = 100n;

/**
 * Installments of a plan: the first on the purchase date, each next one on the
 * first day of the following card cycle (monthly without a closing day). Equal
 * amounts in whole cents, as statements show them; the last absorbs the rest.
 */
export function installmentOccurrences(startsOn: string, totalAtoms: bigint, count: number, closingDay: number | null): Occurrence[] {
  const each = totalAtoms / BigInt(count) / CENT * CENT;
  const dates = Array.from({ length: count }).reduce<string[]>((due, _, i) => {
    const previous = due.at(-1);
    if (previous === undefined) return [startsOn];
    return [...due, closingDay ? addDays(closingOf(previous, closingDay), 1) : addMonths(startsOn, i)];
  }, []);
  return dates.map((dueOn, i) => ({
    sequenceNo: i + 1,
    dueOn,
    expectedAtoms: i === count - 1 ? totalAtoms - each * BigInt(count - 1) : each,
    state: 'SCHEDULED' as const,
  }));
}

/** The next due date of a recurring rule after `previous`. */
function nextDue(previous: string, cadence: string, day: number | null): string {
  switch (cadence) {
    case 'WEEKLY': return addDays(previous, 7);
    case 'FORTNIGHTLY': return addDays(previous, 14);
    case 'YEARLY': return addMonths(previous, 12, day ?? undefined);
    default: return addMonths(previous, 1, day ?? undefined);
  }
}

export interface RecurringRule { starts_on: string; ends_on: string | null; cadence: string; expected_day: number | null }

/** Months between due dates of the cadences that fall on a day of the month. */
const MONTHS_APART: Record<string, number> = { MONTHLY: 1, YEARLY: 12 };

/**
 * The first due date of a recurring rule. A monthly or yearly rule with an
 * expected day starts on the first such day on or after its start (a yearly one
 * in the month it starts, or that month of the next year).
 */
function firstDue(rule: RecurringRule): string {
  const months = MONTHS_APART[rule.cadence];
  if (!rule.expected_day || months === undefined) return rule.starts_on;
  const day = dayOfMonth(rule.starts_on, rule.expected_day);
  return day >= rule.starts_on ? day : addMonths(day, months, rule.expected_day);
}

/**
 * Due dates of a recurring rule up to `until`: after the last one it already has,
 * or from its first due date.
 */
export function recurringDates(rule: RecurringRule, lastDue: string | undefined, until: string): string[] {
  const first = firstDue(rule);
  const end = rule.ends_on && rule.ends_on < until ? rule.ends_on : until;
  const dates: string[] = [];
  for (let due = lastDue ? nextDue(lastDue, rule.cadence, rule.expected_day) : first; due <= end; due = nextDue(due, rule.cadence, rule.expected_day)) {
    dates.push(due);
  }
  return dates;
}

/** Active recurring rules with their last occurrence. */
export async function activeRules(db: Database, workspaceId: string) {
  const rules = await db
    .selectFrom('schedule as s')
    .innerJoin('recurring_rule as r', 'r.schedule_id', 's.id')
    .innerJoin('financial_account as f', 'f.id', 's.account_id')
    .select([
      's.id', 's.concept', 's.starts_on', 's.ends_on', 's.account_id', 's.scenario_id', 'f.stable_name as account', 'f.account_type',
      'r.direction', 'r.cadence', 'r.expected_day', 'r.expected_amount_atoms',
      'r.shared_with_party_id', 'r.share_numerator', 'r.share_denominator', 'r.payee_party_id',
    ])
    .where('s.workspace_id', '=', workspaceId)
    .where('s.status', '=', 'ACTIVE')
    .execute();
  return Promise.all(rules.map(async (rule) => {
    const last = await db
      .selectFrom('schedule_occurrence')
      .select(['sequence_no', 'due_on'])
      .where('workspace_id', '=', workspaceId)
      .where('schedule_id', '=', rule.id)
      .orderBy('sequence_no', 'desc')
      .executeTakeFirst();
    return { ...rule, last };
  }));
}

/** Creates the missing occurrences of active recurring rules up to `until`; returns how many. */
export async function syncRecurring(db: Database, workspaceId: string, until: string): Promise<number> {
  // Simulated rules are projected in memory, never stored.
  const rules = (await activeRules(db, workspaceId)).filter((rule) => rule.scenario_id === null);
  const created = await Promise.all(rules.map(async (rule) => {
    const dates = recurringDates(rule, rule.last?.due_on, until);
    if (dates.length === 0) return 0;
    const start = rule.last?.sequence_no ?? 0;
    const rows = dates.map((dueOn, i) => ({
      id: uuidv7(), workspace_id: workspaceId, schedule_id: rule.id, sequence_no: start + i + 1,
      due_on: dueOn, expected_amount_atoms: rule.expected_amount_atoms, state: 'SCHEDULED',
    }));
    // In batches, each its own transaction: a far horizon may hold more rows than
    // DSQL takes at once. A concurrent sync may have created some of them, so count
    // only the rows inserted here.
    return batches(rows).reduce(async (counted, batch) => {
      const total = await counted;
      const [result] = await db.insertInto('schedule_occurrence')
        .values(batch)
        .onConflict((oc) => oc.columns(['schedule_id', 'sequence_no']).doNothing())
        .execute();
      return total + Number(result?.numInsertedOrUpdatedRows ?? 0n);
    }, Promise.resolve(0));
  }));
  return created.reduce((sum, n) => sum + n, 0);
}

/** Occurrences with their plan, for listing, suggesting, and charging. */
export function occurrenceQuery(db: Database, workspaceId: string) {
  return db
    .selectFrom('schedule_occurrence as o')
    .innerJoin('schedule as s', 's.id', 'o.schedule_id')
    .innerJoin('financial_account as f', 'f.id', 's.account_id')
    .leftJoin('recurring_rule as r', 'r.schedule_id', 's.id')
    .leftJoin('installment_plan as i', 'i.schedule_id', 's.id')
    .select((eb) => [
      'o.id', 'o.schedule_id', 'o.sequence_no', 'o.due_on', 'o.expected_amount_atoms', 'o.state', 'o.fulfilled_transaction_id', 'o.attempt',
      's.schedule_type', 's.concept', 's.status as schedule_status', 's.scenario_id', 'f.stable_name as account', 'f.id as account_id', 'f.account_type',
      'r.direction', 'r.auto_pay', 'r.payee_party_id', 'i.installment_count',
      // A plan's share, whether it is a fixed charge or an MSI purchase.
      eb.fn.coalesce('r.shared_with_party_id', 'i.shared_with_party_id').as('shared_with_party_id'),
      eb.fn.coalesce('r.share_numerator', 'i.share_numerator').as('share_numerator'),
      eb.fn.coalesce('r.share_denominator', 'i.share_denominator').as('share_denominator'),
    ])
    .where('o.workspace_id', '=', workspaceId)
    .orderBy('o.due_on')
    .orderBy('s.concept');
}

type Row = Awaited<ReturnType<ReturnType<typeof occurrenceQuery>['execute']>>[number];

/** An occurrence as the contract sends it. */
export function occurrenceBody(o: Row) {
  return {
    id: o.id, schedule_id: o.schedule_id, sequence_no: o.sequence_no, due_on: o.due_on, expected_atoms: money(o.expected_amount_atoms),
    state: o.state, fulfilled_transaction_id: o.fulfilled_transaction_id, schedule_type: o.schedule_type, concept: o.concept,
    account: o.account, account_id: o.account_id, direction: o.direction, auto_pay: o.auto_pay, installment_count: o.installment_count,
  };
}

/**
 * The idempotency key of charging an occurrence. The first attempt keeps the
 * original form, so charges already recorded keep their keys; after a reversal
 * reopens it, each new attempt gets its own key.
 */
export function chargeKey(scheduleId: string, sequenceNo: number, attempt: number): string {
  const base = `schedule:${scheduleId}#${sequenceNo}`;
  return attempt === 0 ? base : `${base}/${attempt}`;
}

/** What charging an occurrence needs from the catalog, loaded once per request. */
async function chargeCatalog(db: Database, workspaceId: string) {
  const accounts = await db
    .selectFrom('ledger_account')
    .select(['id', 'code', 'role', 'financial_account_id', 'party_id'])
    .where('workspace_id', '=', workspaceId)
    .execute();
  const categories = await db.selectFrom('category').select(['id', 'code']).where('workspace_id', '=', workspaceId).execute();
  return { accounts, categories };
}

type ChargeCatalog = Awaited<ReturnType<typeof chargeCatalog>>;

function found<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new LedgerError('INVALID_SCHEDULE', `Cannot charge scheduled items: ${what}`);
  return value;
}

/** The part of `amount` owed by whoever shares the fixed charge, if anyone. */
function sharedPart(o: Row, amount: bigint): bigint {
  if (!o.shared_with_party_id || o.share_numerator === null || o.share_denominator === null) return 0n;
  return amount * BigInt(o.share_numerator) / BigInt(o.share_denominator);
}

/**
 * The expense that pays an occurrence from a card or debit account, with the
 * part someone else shares owed to you. Keyed per attempt, so retries record it
 * once and a reversal lets it be recorded again.
 */
function chargeRequest(
  catalog: ChargeCatalog,
  o: Row,
  charge: { financialAccountId: string; date: string; amountAtoms: bigint },
): PostTransactionInput {
  const { accounts, categories } = catalog;
  const expense = found(accounts.find((a) => a.code === 'expense:general'), 'no expense:general account');
  const payer = found(
    accounts.find((a) => a.financial_account_id === charge.financialAccountId && (a.role === 'CARD_LIABILITY' || a.role === 'ENVELOPE_AVAILABLE')),
    `${charge.financialAccountId === o.account_id ? o.account : 'that account'} has no account to charge`,
  );
  const categoryCode = o.schedule_type === 'INSTALLMENT' ? 'MSI' : 'FIXED';
  const category = found(categories.find((c) => c.code === categoryCode), `no ${categoryCode} category`);
  const share = sharedPart(o, charge.amountAtoms);
  const receivable = share > 0n
    ? found(accounts.find((a) => a.role === 'RECEIVABLE' && a.party_id === o.shared_with_party_id), `no receivable for whoever shares ${o.concept}`)
    : undefined;
  const entries = [
    { ledgerAccountId: expense.id, amountAtoms: charge.amountAtoms - share, categoryId: category.id },
    ...(receivable ? [{ ledgerAccountId: receivable.id, amountAtoms: share }] : []),
    { ledgerAccountId: payer.id, amountAtoms: -charge.amountAtoms },
  ];
  return {
    type: payer.role === 'CARD_LIABILITY' ? 'PURCHASE' : 'CASH_EXPENSE',
    effectiveDate: charge.date,
    description: o.schedule_type === 'INSTALLMENT' ? `${o.concept} (${o.sequence_no}/${o.installment_count})` : `${o.concept} · ${o.due_on.slice(0, 7)}`,
    idempotencyKey: chargeKey(o.schedule_id, o.sequence_no, o.attempt),
    fulfillsOccurrenceId: o.id,
    entries: entries.filter((entry) => entry.amountAtoms !== 0n),
  };
}

/** A fixed charge the bank charges by itself: recorded once confirmed, not on its own. */
export const toConfirm = (o: Row) => o.schedule_type === 'RECURRING' && o.direction === 'OUTFLOW' && o.auto_pay === true && o.payee_party_id === null;

/** What charge-due records by itself: MSI installments, and what is owed to someone. */
export const recordedByChargeDue = (o: Row) => o.schedule_type === 'INSTALLMENT' || o.payee_party_id !== null;

/**
 * An obligation to someone, recognized when due: an expense of yours owed to
 * them, with no cash moving until it is settled.
 */
function obligationRequest(catalog: ChargeCatalog, o: Row, payeePartyId: string): PostTransactionInput {
  const expense = found(catalog.accounts.find((a) => a.code === 'expense:general'), 'no expense:general account');
  const payee = found(catalog.accounts.find((a) => a.role === 'RECEIVABLE' && a.party_id === payeePartyId), `no account for whoever ${o.concept} is owed to`);
  const category = found(catalog.categories.find((c) => c.code === 'FIXED'), 'no FIXED category');
  return {
    type: 'OBLIGATION_RECOGNITION',
    effectiveDate: o.due_on,
    description: `${o.concept} · ${o.due_on}`,
    idempotencyKey: chargeKey(o.schedule_id, o.sequence_no, o.attempt),
    fulfillsOccurrenceId: o.id,
    entries: [
      { ledgerAccountId: expense.id, amountAtoms: o.expected_amount_atoms, categoryId: category.id },
      { ledgerAccountId: payee.id, amountAtoms: -o.expected_amount_atoms },
    ],
  };
}

/**
 * Creates what is missing up to `until` and charges the MSI installments due.
 * Fixed charges are returned as waiting: to confirm (auto-pay) or to pay by hand.
 * Idempotent: each occurrence has its key.
 */
export async function chargeDue(db: Database, workspaceId: string, until: string) {
  const generated = await syncRecurring(db, workspaceId, until);
  const due = await occurrenceQuery(db, workspaceId)
    .where('o.state', '=', 'SCHEDULED')
    .where('s.status', '=', 'ACTIVE')
    .where('s.scenario_id', 'is', null)
    .where('o.due_on', '<=', until)
    .execute();
  const catalog = await chargeCatalog(db, workspaceId);

  const charged = [];
  // One at a time: charges of one card share its cycles.
  for (const o of due.filter(recordedByChargeDue)) {
    const request = o.payee_party_id
      ? obligationRequest(catalog, o, o.payee_party_id)
      : chargeRequest(catalog, o, { financialAccountId: o.account_id, date: o.due_on, amountAtoms: o.expected_amount_atoms });
    charged.push({ occurrence: o, ...await postTransaction(db, workspaceId, request) });
  }
  return { generated, charged, waiting: due.filter((o) => !recordedByChargeDue(o)) };
}

/**
 * Records a pending fixed charge as it really happened: on its date, from the
 * account it was charged to, for its amount (each defaults to what was expected).
 */
export async function confirmOccurrence(db: Database, workspaceId: string, id: string, input: ConfirmOccurrence) {
  const o = await occurrenceQuery(db, workspaceId).where('o.id', '=', id).executeTakeFirst();
  if (!o) throw new LedgerError('UNKNOWN_OCCURRENCE', `Unknown occurrence ${id}`);
  if (o.state !== 'SCHEDULED') {
    // A retry of a confirmation that went through answers with what it recorded.
    const recorded = await findByIdempotencyKey(db, workspaceId, chargeKey(o.schedule_id, o.sequence_no, o.attempt));
    if (recorded && recorded === o.fulfilled_transaction_id) return { transactionId: recorded, created: false };
    throw new LedgerError('OCCURRENCE_NOT_SCHEDULED', `Occurrence ${id} is not scheduled`);
  }
  if (o.direction !== 'OUTFLOW' || o.payee_party_id) throw new LedgerError('INVALID_SCHEDULE', 'Only a fixed charge can be confirmed');
  if (o.scenario_id) throw new LedgerError('INVALID_SCENARIO', 'A simulated charge is never confirmed: accept its scenario first');
  const request = chargeRequest(await chargeCatalog(db, workspaceId), o, {
    financialAccountId: input.accountId ?? o.account_id,
    date: input.date ?? o.due_on,
    amountAtoms: input.amountAtoms ?? o.expected_amount_atoms,
  });
  return postTransaction(db, workspaceId, request);
}

/** Cancels a plan: what was not paid yet will not be charged. */
export async function cancelSchedule(db: Database, workspaceId: string, id: string) {
  const result = await db.transaction().execute(async (trx) => {
    const updated = await trx.updateTable('schedule').set({ status: 'CANCELLED' })
      .where('workspace_id', '=', workspaceId).where('id', '=', id).executeTakeFirst();
    if (updated.numUpdatedRows === 0n) return 0;
    const cancelled = await trx.updateTable('schedule_occurrence').set({ state: 'CANCELLED' })
      .where('workspace_id', '=', workspaceId).where('schedule_id', '=', id).where('state', '=', 'SCHEDULED').executeTakeFirst();
    return Number(cancelled.numUpdatedRows) + 1;
  });
  if (result === 0) throw new LedgerError('UNKNOWN_SCHEDULE', `Unknown schedule ${id}`);
  return result - 1;
}

/**
 * The bank cancelled an MSI purchase. Every mode but UNTRACK records the refund
 * on the card, on its date; SETTLE also charges the installments left at once and
 * ends the plan. What was already charged stays: it happened. Retry-safe: each
 * transaction has its key, and the plan ends only after both are recorded.
 */
export async function cancelPurchase(db: Database, workspaceId: string, id: string, input: CancelPurchase) {
  const plan = await db
    .selectFrom('schedule as s')
    .innerJoin('installment_plan as i', 'i.schedule_id', 's.id')
    .select(['s.id', 's.concept', 's.status', 's.account_id', 's.scenario_id', 'i.total_amount_atoms', 'i.cancellation_transaction_id'])
    .where('s.workspace_id', '=', workspaceId)
    .where('s.id', '=', id)
    .executeTakeFirst();
  if (!plan) throw new LedgerError('UNKNOWN_SCHEDULE', `Unknown MSI plan ${id}`);
  if (plan.scenario_id && input.mode !== 'UNTRACK') {
    throw new LedgerError('INVALID_SCENARIO', `${plan.concept} is simulated: nothing was bought, so nothing is refunded`);
  }

  if (input.mode === 'UNTRACK') {
    const cancelled = await cancelSchedule(db, workspaceId, id);
    return { refundTransactionId: null, settleTransactionId: null, cancelledOccurrences: cancelled, status: 'CANCELLED', created: cancelled > 0 };
  }

  // A settled plan keeps its settling charge: asking again answers with it.
  const settledWith = input.mode === 'SETTLE' ? plan.cancellation_transaction_id : null;
  if (input.mode === 'SETTLE' && !settledWith && plan.status !== 'ACTIVE') {
    throw new LedgerError('INVALID_SCHEDULE', `${plan.concept} is ${plan.status.toLowerCase()}: nothing is left to settle`);
  }

  const catalog = await chargeCatalog(db, workspaceId);
  const expense = found(catalog.accounts.find((a) => a.code === 'expense:general'), 'no expense:general account');
  const card = found(catalog.accounts.find((a) => a.financial_account_id === plan.account_id && a.role === 'CARD_LIABILITY'), `the card of ${plan.concept} has no liability account`);
  const msi = found(catalog.categories.find((c) => c.code === 'MSI'), 'no MSI category');

  const refundAtoms = input.refundAtoms ?? plan.total_amount_atoms;
  const refund = await postTransaction(db, workspaceId, {
    type: 'REFUND',
    effectiveDate: input.date,
    description: `Refund: ${plan.concept}`,
    idempotencyKey: `schedule:${plan.id}:refund`,
    entries: [
      { ledgerAccountId: card.id, amountAtoms: refundAtoms },
      { ledgerAccountId: expense.id, amountAtoms: -refundAtoms, categoryId: msi.id },
    ],
  });
  if (input.mode === 'KEEP_INSTALLMENTS') {
    return { refundTransactionId: refund.transactionId, settleTransactionId: null, cancelledOccurrences: 0, status: plan.status, created: refund.created };
  }
  if (settledWith) {
    return { refundTransactionId: refund.transactionId, settleTransactionId: settledWith, cancelledOccurrences: 0, status: 'CANCELLED', created: false };
  }

  const left = await db
    .selectFrom('schedule_occurrence')
    .select(['id', 'expected_amount_atoms'])
    .where('workspace_id', '=', workspaceId)
    .where('schedule_id', '=', id)
    .where('state', '=', 'SCHEDULED')
    .execute();
  const settleAtoms = input.settleAtoms ?? left.reduce((sum, o) => sum + o.expected_amount_atoms, 0n);
  if (settleAtoms === 0n) throw new LedgerError('INVALID_SCHEDULE', `${plan.concept} has no installments left to settle`);
  const settle = await postTransaction(db, workspaceId, {
    type: 'PURCHASE',
    effectiveDate: input.date,
    description: `${plan.concept}: installments left, charged at once`,
    idempotencyKey: `schedule:${plan.id}:settle`,
    entries: [
      { ledgerAccountId: expense.id, amountAtoms: settleAtoms, categoryId: msi.id },
      { ledgerAccountId: card.id, amountAtoms: -settleAtoms },
    ],
  });

  const cancelled = await db.transaction().execute(async (trx) => {
    const result = await trx.updateTable('schedule_occurrence').set({ state: 'CANCELLED' })
      .where('workspace_id', '=', workspaceId).where('schedule_id', '=', id).where('state', '=', 'SCHEDULED')
      .executeTakeFirst();
    await trx.updateTable('installment_plan').set({ cancellation_transaction_id: settle.transactionId })
      .where('workspace_id', '=', workspaceId).where('schedule_id', '=', id)
      .execute();
    await trx.updateTable('schedule').set({ status: 'CANCELLED' })
      .where('workspace_id', '=', workspaceId).where('id', '=', id)
      .execute();
    return Number(result.numUpdatedRows);
  });
  return { refundTransactionId: refund.transactionId, settleTransactionId: settle.transactionId, cancelledOccurrences: cancelled, status: 'CANCELLED', created: settle.created || refund.created };
}
