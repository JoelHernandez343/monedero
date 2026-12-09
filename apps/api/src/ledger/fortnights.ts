import type { Database } from '../db/client.ts';
import { addDays } from '../dates.ts';
import { activeRules, recurringDates } from './schedules.ts';

// Fortnights: from one salary to the next. Past ones start with each salary
// received; future ones with each salary expected (an INFLOW recurring rule).

/** An expected salary this close to a salary deposit was already received. */
const RECEIVED_WITHIN_DAYS = 5;

const daysBetween = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;

/** Whether a salary expected on `date` already arrived, a few days early or late. */
export const receivedNear = (deposits: readonly string[], date: string) =>
  deposits.some((deposit) => daysBetween(deposit, date) <= RECEIVED_WITHIN_DAYS);

/** Dates a salary was received, oldest first: each starts a fortnight. */
export async function salaryDeposits(db: Database, workspaceId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('ledger_entry as e')
    .innerJoin('ledger_account as a', 'a.id', 'e.ledger_account_id')
    .select('e.effective_date')
    .distinct()
    .where('e.workspace_id', '=', workspaceId)
    .where('a.code', '=', 'income:salary')
    .where('e.amount_atoms', '<', 0n) // a deposit credits income; its reversal debits it
    .where('e.status', '=', 'POSTED')
    .where('e.reality', '=', 'ACTUAL')
    .orderBy('e.effective_date')
    .execute();
  return rows.map((row) => row.effective_date);
}

/**
 * The fortnights that overlap `from..to`, oldest first: each runs from a salary,
 * received or expected, to the day before the next one.
 */
export async function fortnights(db: Database, workspaceId: string, from: string, to: string, today: string) {
  const [deposits, rules] = await Promise.all([salaryDeposits(db, workspaceId), activeRules(db, workspaceId)]);
  const lastDeposit = deposits.at(-1) ?? from;
  // A little past `to`, so the last fortnight knows where it ends.
  const horizon = addDays(to, 40);
  const expected = rules
    .filter((rule) => rule.direction === 'INFLOW' && rule.scenario_id === null)
    .flatMap((rule) => recurringDates(rule, undefined, horizon))
    .filter((date) => date > lastDeposit && !receivedNear(deposits, date));
  const starts = [...new Set([...deposits, ...expected])].toSorted();
  return starts.flatMap((startsOn, i) => {
    const next = starts[i + 1];
    const endsOn = next ? addDays(next, -1) : horizon;
    return endsOn < from || startsOn > to ? [] : [{ startsOn, endsOn, projected: startsOn > today }];
  });
}
