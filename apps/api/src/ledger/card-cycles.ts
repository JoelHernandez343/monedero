import type { Database } from '../db/client.ts';
import { addDays, addMonths, dayOfMonth } from '../dates.ts';
import { uuidv7 } from '../ids.ts';
import { LedgerError } from './errors.ts';

interface Cycle { id: string; starts_on: string; closes_on: string; due_on: string }

async function cyclesOf(db: Database, workspaceId: string, accountId: string): Promise<Cycle[]> {
  return db
    .selectFrom('card_cycle')
    .select(['id', 'starts_on', 'closes_on', 'due_on'])
    .where('workspace_id', '=', workspaceId)
    .where('account_id', '=', accountId)
    .orderBy('closes_on')
    .execute();
}

export interface CycleTerms { closingDay: number; paymentWindowDays: number }

/**
 * The dates of a new cycle containing `date`, between the known cycles of a card
 * (sorted by closing date). It spans at most a month, starts no earlier than the
 * day after the previous one closes, and never runs into the next one, so known
 * cycles (from a statement or the workbook) always win over the estimate.
 * Closing dates are not moved for weekends: the cards' real history shows banks
 * keep the day.
 */
export function newCycleDates(cycles: readonly Omit<Cycle, 'id'>[], terms: CycleTerms, date: string): Omit<Cycle, 'id'> {
  const thisMonth = dayOfMonth(date, terms.closingDay);
  const nominalClose = thisMonth >= date ? thisMonth : addMonths(thisMonth, 1, terms.closingDay);
  const previous = cycles.findLast((c) => c.closes_on < date);
  const next = cycles.find((c) => c.starts_on > date);
  const closesOn = next && next.starts_on <= nominalClose ? addDays(next.starts_on, -1) : nominalClose;
  // A month long, or shorter when the previous cycle closed later than usual; a
  // gap after an old cycle stays a gap, to be filled by charges on those dates.
  const nominalStart = addDays(addMonths(nominalClose, -1, terms.closingDay), 1);
  const afterPrevious = previous ? addDays(previous.closes_on, 1) : nominalStart;
  const startsOn = afterPrevious > nominalStart ? afterPrevious : nominalStart;
  return { starts_on: startsOn, closes_on: closesOn, due_on: addDays(closesOn, terms.paymentWindowDays) };
}

/** The billing cycle of a card that contains `date`, created from its terms when there is none yet. */
export async function cycleFor(db: Database, workspaceId: string, accountId: string, date: string): Promise<string> {
  const cycles = await cyclesOf(db, workspaceId, accountId);
  const containing = cycles.find((c) => c.starts_on <= date && date <= c.closes_on);
  if (containing) return containing.id;

  const card = await db
    .selectFrom('financial_account')
    .select(['stable_name', 'closing_day', 'payment_window_days'])
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', accountId)
    .executeTakeFirstOrThrow();
  if (!card.closing_day || card.payment_window_days === null) {
    throw new LedgerError('CARD_CYCLE_UNKNOWN', `${card.stable_name} has no closing day or payment window: send cardCycleId`);
  }

  const dates = newCycleDates(cycles, { closingDay: card.closing_day, paymentWindowDays: card.payment_window_days }, date);
  const inserted = await db
    .insertInto('card_cycle')
    .values({
      id: uuidv7(),
      workspace_id: workspaceId,
      account_id: accountId,
      starts_on: dates.starts_on,
      closes_on: dates.closes_on,
      due_on: dates.due_on,
    })
    .onConflict((oc) => oc.columns(['account_id', 'closes_on']).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (inserted) return inserted.id;
  // A concurrent request created the same cycle first: use it.
  const winner = (await cyclesOf(db, workspaceId, accountId)).find((c) => c.closes_on === dates.closes_on);
  if (!winner) throw new Error(`The cycle closing ${dates.closes_on} vanished while it was created`);
  return winner.id;
}

/** The known cycles of a card that share a day with `startsOn..closesOn`, other than `except`. */
async function overlapping(db: Database, workspaceId: string, accountId: string, dates: { startsOn: string; closesOn: string }, except?: string) {
  return (await cyclesOf(db, workspaceId, accountId))
    .filter((c) => c.id !== except && c.starts_on <= dates.closesOn && c.closes_on >= dates.startsOn);
}

function rejectOverlaps(dates: { startsOn: string; closesOn: string }, others: Cycle[]) {
  if (others.length === 0) return;
  const ranges = others.map((c) => `${c.starts_on}..${c.closes_on}`).join(', ');
  throw new LedgerError('INVALID_CYCLE', `${dates.startsOn}..${dates.closesOn} overlaps other cycles of the card: ${ranges}`);
}

/**
 * A cycle with its real dates, e.g. from a statement. Idempotent by card and
 * closing date; a new one may not overlap the card's other cycles.
 */
export async function createCycle(
  db: Database,
  workspaceId: string,
  input: { accountId: string; startsOn: string; closesOn: string; dueOn: string },
): Promise<{ cycleId: string; created: boolean }> {
  const card = await db
    .selectFrom('financial_account')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', input.accountId)
    .where('account_type', '=', 'CREDIT_CARD')
    .executeTakeFirst();
  if (!card) throw new LedgerError('UNKNOWN_ACCOUNT', `Unknown card ${input.accountId}`);

  const existing = (await cyclesOf(db, workspaceId, input.accountId)).find((c) => c.closes_on === input.closesOn);
  if (existing) return { cycleId: existing.id, created: false };
  rejectOverlaps(input, await overlapping(db, workspaceId, input.accountId, input));

  const inserted = await db
    .insertInto('card_cycle')
    .values({
      id: uuidv7(),
      workspace_id: workspaceId,
      account_id: input.accountId,
      starts_on: input.startsOn,
      closes_on: input.closesOn,
      due_on: input.dueOn,
    })
    .onConflict((oc) => oc.columns(['account_id', 'closes_on']).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (inserted) return { cycleId: inserted.id, created: true };
  // A concurrent request created it first.
  const winner = (await cyclesOf(db, workspaceId, input.accountId)).find((c) => c.closes_on === input.closesOn);
  if (!winner) throw new Error(`The cycle closing ${input.closesOn} vanished while it was created`);
  return { cycleId: winner.id, created: false };
}

/** New dates for a cycle, e.g. from a statement. Cycles of a card may not overlap. */
export async function updateCycle(
  db: Database,
  workspaceId: string,
  cycleId: string,
  changes: { startsOn?: string | undefined; closesOn?: string | undefined; dueOn?: string | undefined },
) {
  const current = await db
    .selectFrom('card_cycle')
    .select(['id', 'account_id', 'starts_on', 'closes_on', 'due_on'])
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', cycleId)
    .executeTakeFirst();
  if (!current) throw new LedgerError('UNKNOWN_CYCLE', `Unknown card cycle ${cycleId}`);

  const startsOn = changes.startsOn ?? current.starts_on;
  const closesOn = changes.closesOn ?? current.closes_on;
  const dueOn = changes.dueOn ?? current.due_on;
  if (!(startsOn <= closesOn && closesOn <= dueOn)) {
    throw new LedgerError('INVALID_CYCLE', `A cycle needs startsOn ≤ closesOn ≤ dueOn (got ${startsOn}, ${closesOn}, ${dueOn})`);
  }
  rejectOverlaps({ startsOn, closesOn }, await overlapping(db, workspaceId, current.account_id, { startsOn, closesOn }, cycleId));

  await db
    .updateTable('card_cycle')
    .set({ starts_on: startsOn, closes_on: closesOn, due_on: dueOn })
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', cycleId)
    .execute();

  // Lines stay in their cycle; say how many charges now fall outside its dates.
  // Payments are left out: they are made after the closing date.
  const outside = await db
    .selectFrom('ledger_entry as e')
    .innerJoin('financial_transaction as t', 't.id', 'e.transaction_id')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('e.workspace_id', '=', workspaceId)
    .where('e.card_cycle_id', '=', cycleId)
    .where('t.transaction_type', '!=', 'CARD_PAYMENT')
    .where((eb) => eb.or([eb('e.effective_date', '<', startsOn), eb('e.effective_date', '>', closesOn)]))
    .executeTakeFirstOrThrow();

  return { id: cycleId, starts_on: startsOn, closes_on: closesOn, due_on: dueOn, entries_outside: Number(outside.count) };
}
