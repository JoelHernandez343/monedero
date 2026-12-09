import type { CreateSchedule } from '@monedero/contract';
import type { Database } from '../db/client.ts';
import { addDays, addMonths, dayOfMonth } from '../dates.ts';
import { uuidv7 } from '../ids.ts';
import { money } from '../http.ts';
import { LedgerError } from './errors.ts';
import { postTransaction } from './post-transaction.ts';

// When scheduled money is due, and charging it. The rules live here so every
// client (the CLI today, a scheduled job in AWS later) shares them.

type Occurrence = CreateSchedule['occurrences'][number];

/** The closing date of the cycle a date falls in, from the card's closing day. */
const closingOf = (date: string, closingDay: number) => {
  const thisMonth = dayOfMonth(date, closingDay);
  return thisMonth >= date ? thisMonth : addMonths(thisMonth, 1, closingDay);
};

/**
 * Installments of a plan: the first on the purchase date, each next one on the
 * first day of the following card cycle (monthly without a closing day). Equal
 * amounts; the last absorbs the rounding.
 */
export function installmentOccurrences(startsOn: string, totalAtoms: bigint, count: number, closingDay: number | null): Occurrence[] {
  const each = totalAtoms / BigInt(count);
  const dates = Array.from({ length: count }).reduce<string[]>((due, _, i) => {
    if (i === 0) return [startsOn];
    const previous = due.at(-1)!;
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

/** Creates the missing occurrences of active recurring rules up to `until`; returns how many. */
export async function syncRecurring(db: Database, workspaceId: string, until: string): Promise<number> {
  const rules = await db
    .selectFrom('schedule as s')
    .innerJoin('recurring_rule as r', 'r.schedule_id', 's.id')
    .select(['s.id', 's.starts_on', 's.ends_on', 'r.cadence', 'r.expected_day', 'r.expected_amount_atoms'])
    .where('s.workspace_id', '=', workspaceId)
    .where('s.status', '=', 'ACTIVE')
    .execute();
  const created = await Promise.all(rules.map(async (rule) => {
    const last = await db
      .selectFrom('schedule_occurrence')
      .select(['sequence_no', 'due_on'])
      .where('schedule_id', '=', rule.id)
      .orderBy('sequence_no', 'desc')
      .executeTakeFirst();
    const first = rule.expected_day && rule.cadence === 'MONTHLY' ? (() => {
      const day = dayOfMonth(rule.starts_on, rule.expected_day);
      return day >= rule.starts_on ? day : addMonths(day, 1, rule.expected_day);
    })() : rule.starts_on;
    const end = rule.ends_on && rule.ends_on < until ? rule.ends_on : until;
    const dates: string[] = [];
    for (let due = last ? nextDue(last.due_on, rule.cadence, rule.expected_day) : first; due <= end; due = nextDue(due, rule.cadence, rule.expected_day)) {
      dates.push(due);
    }
    if (dates.length === 0) return 0;
    const start = last?.sequence_no ?? 0;
    await db.insertInto('schedule_occurrence')
      .values(dates.map((dueOn, i) => ({
        id: uuidv7(), workspace_id: workspaceId, schedule_id: rule.id, sequence_no: start + i + 1,
        due_on: dueOn, expected_amount_atoms: rule.expected_amount_atoms, state: 'SCHEDULED',
      })))
      .onConflict((oc) => oc.columns(['schedule_id', 'sequence_no']).doNothing())
      .execute();
    return dates.length;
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
    .select([
      'o.id', 'o.schedule_id', 'o.sequence_no', 'o.due_on', 'o.expected_amount_atoms', 'o.state', 'o.fulfilled_transaction_id', 'o.attempt',
      's.schedule_type', 's.concept', 's.status as schedule_status', 'f.stable_name as account', 'f.id as account_id', 'f.account_type',
      'r.direction', 'r.auto_pay', 'r.shared_with_party_id', 'r.share_numerator', 'r.share_denominator', 'i.installment_count',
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

/**
 * Creates what is missing up to `until` and charges what is due: MSI installments
 * and automatic fixed charges (split with whoever shares them). Others are
 * returned as waiting to be paid by hand. Idempotent: each occurrence has its key.
 */
export async function chargeDue(db: Database, workspaceId: string, until: string) {
  const generated = await syncRecurring(db, workspaceId, until);
  const due = await occurrenceQuery(db, workspaceId)
    .where('o.state', '=', 'SCHEDULED')
    .where('s.status', '=', 'ACTIVE')
    .where('o.due_on', '<=', until)
    .execute();
  const automatic = (o: Row) => o.schedule_type === 'INSTALLMENT' || (o.direction === 'OUTFLOW' && o.auto_pay === true);

  const accounts = await db
    .selectFrom('ledger_account')
    .select(['id', 'code', 'role', 'financial_account_id', 'party_id'])
    .where('workspace_id', '=', workspaceId)
    .execute();
  const categories = await db.selectFrom('category').select(['id', 'code']).where('workspace_id', '=', workspaceId).execute();
  const require = <T>(value: T | undefined, what: string): T => {
    if (value === undefined) throw new LedgerError('INVALID_SCHEDULE', `Cannot charge scheduled items: ${what}`);
    return value;
  };
  const expense = require(accounts.find((a) => a.code === 'expense:general'), 'no expense:general account');

  const charged = [];
  // One at a time: charges of one card share its cycles.
  for (const o of due.filter(automatic)) {
    const payer = require(
      accounts.find((a) => a.financial_account_id === o.account_id && (a.role === 'CARD_LIABILITY' || a.role === 'ENVELOPE_AVAILABLE')),
      `${o.account} has no account to charge`,
    );
    const category = require(categories.find((c) => c.code === (o.schedule_type === 'INSTALLMENT' ? 'MSI' : 'FIXED')), 'no MSI or FIXED category');
    const share = o.shared_with_party_id ? o.expected_amount_atoms * BigInt(o.share_numerator!) / BigInt(o.share_denominator!) : 0n;
    const receivable = share > 0n ? require(accounts.find((a) => a.role === 'RECEIVABLE' && a.party_id === o.shared_with_party_id), `no receivable for whoever shares ${o.concept}`) : undefined;
    const result = await postTransaction(db, workspaceId, {
      type: o.account_type === 'CREDIT_CARD' ? 'PURCHASE' : 'CASH_EXPENSE',
      effectiveDate: o.due_on,
      description: o.schedule_type === 'INSTALLMENT' ? `${o.concept} (${o.sequence_no}/${o.installment_count})` : `${o.concept} · ${o.due_on.slice(0, 7)}`,
      idempotencyKey: chargeKey(o.schedule_id, o.sequence_no, o.attempt),
      fulfillsOccurrenceId: o.id,
      entries: [
        { ledgerAccountId: expense.id, amountAtoms: o.expected_amount_atoms - share, categoryId: category.id },
        ...(receivable ? [{ ledgerAccountId: receivable.id, amountAtoms: share }] : []),
        { ledgerAccountId: payer.id, amountAtoms: -o.expected_amount_atoms },
      ].filter((entry) => entry.amountAtoms !== 0n),
    });
    charged.push({ occurrence: o, ...result });
  }
  await completeFinishedPlans(db, workspaceId);
  return { generated, charged, waiting: due.filter((o) => !automatic(o)) };
}

/** An installment plan with nothing left to pay is completed. */
export async function completeFinishedPlans(db: Database, workspaceId: string) {
  await db.updateTable('schedule')
    .set({ status: 'COMPLETED' })
    .where('workspace_id', '=', workspaceId)
    .where('schedule_type', '=', 'INSTALLMENT')
    .where('status', '=', 'ACTIVE')
    .where((eb) => eb.not(eb.exists(
      eb.selectFrom('schedule_occurrence as o').select('o.id').whereRef('o.schedule_id', '=', 'schedule.id').where('o.state', '=', 'SCHEDULED'),
    )))
    .execute();
}

/** Cancels a plan: what was not paid yet will not be charged. */
export async function cancelSchedule(db: Database, workspaceId: string, id: string) {
  const result = await db.transaction().execute(async (trx) => {
    const updated = await trx.updateTable('schedule').set({ status: 'CANCELLED' })
      .where('workspace_id', '=', workspaceId).where('id', '=', id).executeTakeFirst();
    if (updated.numUpdatedRows === 0n) return 0;
    const cancelled = await trx.updateTable('schedule_occurrence').set({ state: 'CANCELLED' })
      .where('schedule_id', '=', id).where('state', '=', 'SCHEDULED').executeTakeFirst();
    return Number(cancelled.numUpdatedRows) + 1;
  });
  if (result === 0) throw new LedgerError('UNKNOWN_SCHEDULE', `Unknown schedule ${id}`);
  return result - 1;
}
