import { sql } from 'kysely';
import type { Database } from '../db/client.ts';
import { addMonths, dayOfMonth } from '../dates.ts';
import { uuidv7 } from '../ids.ts';
import { cycleTotals, DISCRETIONARY_BUCKETS, lineClassifier, subtotals } from './cycle-totals.ts';

// The monthly budget. A month holds the statements that close in it (what a card
// charged, whenever it was bought) and the cash spent in it. Discretionary
// spending is everything but MSI, fixed charges, and what others owe; the total
// is everything, to compare with the alert. Categories tagged NOT_BUDGETED (the
// imported adjustments) count in neither.

export interface BudgetRule { id: string; startsOn: string; discretionary: bigint; alert: bigint }
export interface MonthSpending { discretionary: bigint; total: bigint }

const firstDay = (month: string) => `${month}-01`;
const lastDay = (month: string) => dayOfMonth(firstDay(month), 31);
export const monthOf = (date: string) => date.slice(0, 7);

/** Every month from `from` to `to`, both included (YYYY-MM). */
export function monthsBetween(from: string, to: string): string[] {
  const count = (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5)) - Number(from.slice(5)) + 1;
  return Array.from({ length: Math.max(count, 0) }, (_, i) => monthOf(addMonths(firstDay(from), i)));
}

export async function budgetRules(db: Database, workspaceId: string): Promise<BudgetRule[]> {
  const rows = await db
    .selectFrom('budget')
    .select(['id', 'starts_on', 'discretionary_atoms', 'alert_atoms'])
    .where('workspace_id', '=', workspaceId)
    .orderBy('starts_on')
    .execute();
  return rows.map((row) => ({ id: row.id, startsOn: row.starts_on, discretionary: row.discretionary_atoms, alert: row.alert_atoms }));
}

/** The rule that applies to a month: the latest one starting on or before it. */
export const ruleFor = (rules: readonly BudgetRule[], month: string) => rules.findLast((rule) => rule.startsOn <= firstDay(month));

/** Sets the budget from a month on; setting it again for the same month changes it. */
export async function setBudget(db: Database, workspaceId: string, input: { startsOn: string; discretionaryAtoms: bigint; alertAtoms: bigint }) {
  const startsOn = firstDay(input.startsOn);
  const existing = await db.selectFrom('budget').select('id')
    .where('workspace_id', '=', workspaceId).where('starts_on', '=', startsOn).executeTakeFirst();
  if (existing) {
    await db.updateTable('budget')
      .set({ discretionary_atoms: input.discretionaryAtoms, alert_atoms: input.alertAtoms })
      .where('workspace_id', '=', workspaceId).where('id', '=', existing.id)
      .execute();
    return { budgetId: existing.id, created: false };
  }
  const id = uuidv7();
  await db.insertInto('budget').values({
    id, workspace_id: workspaceId, starts_on: startsOn, discretionary_atoms: input.discretionaryAtoms, alert_atoms: input.alertAtoms,
  }).execute();
  return { budgetId: id, created: true };
}

/** What was spent each month from `from` to `to`, recorded only: cards by the month their statements close, cash by its date. */
export async function monthlySpending(db: Database, workspaceId: string, from: string, to: string): Promise<Map<string, MonthSpending>> {
  const spending = new Map(monthsBetween(from, to).map((month) => [month, { discretionary: 0n, total: 0n }]));
  const add = (month: string, discretionary: bigint, total: bigint) => {
    const current = spending.get(month);
    if (current) spending.set(month, { discretionary: current.discretionary + discretionary, total: current.total + total });
  };

  // Cards: the statements that close in the month, split like the debt sheet.
  const cycles = await db.selectFrom('card_cycle').select(['id', 'closes_on'])
    .where('workspace_id', '=', workspaceId)
    .where('closes_on', '>=', firstDay(from)).where('closes_on', '<=', lastDay(to))
    .execute();
  const totals = await cycleTotals(db, workspaceId, cycles.map((cycle) => cycle.id));
  for (const cycle of cycles) {
    const t = totals.get(cycle.id);
    if (!t) continue;
    const discretionary = DISCRETIONARY_BUCKETS.reduce((sum, bucket) => sum + t[bucket], 0n) - t.unbudgeted_discretionary;
    add(monthOf(cycle.closes_on), discretionary, subtotals(t).subtotalDebt - t.unbudgeted);
  }

  // Cash: what was spent without a card, on its date. Card payments and moves
  // between envelopes are not spending; what someone else owes still left.
  const cash = await db
    .selectFrom('ledger_entry as e')
    .innerJoin('ledger_account as a', 'a.id', 'e.ledger_account_id')
    .select(['e.effective_date', 'e.amount_atoms', 'e.category_id', 'a.role'])
    .where('e.workspace_id', '=', workspaceId)
    .where('e.effective_date', '>=', firstDay(from)).where('e.effective_date', '<=', lastDay(to))
    .where('e.status', '=', 'POSTED').where('e.reality', '=', 'ACTUAL')
    .where((eb) => eb.or([eb('a.account_class', '=', 'EXPENSE'), eb.and([eb('a.role', '=', 'RECEIVABLE'), eb('e.amount_atoms', '>', 0n)])]))
    .where(({ not, exists, selectFrom }) => not(exists(
      selectFrom('ledger_entry as card').select(sql<number>`1`.as('one'))
        .whereRef('card.transaction_id', '=', 'e.transaction_id')
        .where('card.card_cycle_id', 'is not', null),
    )))
    .execute();
  const { bucketOf, budgeted } = await lineClassifier(db, workspaceId);
  for (const line of cash.filter((entry) => budgeted(entry.category_id))) {
    const discretionary = DISCRETIONARY_BUCKETS.includes(bucketOf(line.role, line.category_id)) ? line.amount_atoms : 0n;
    add(monthOf(line.effective_date), discretionary, line.amount_atoms);
  }
  return spending;
}

/** The budget months from `from` to `to` as recorded: spent, left, and whether the total passed the alert. */
export async function budgetReport(db: Database, workspaceId: string, from: string, to: string) {
  const [rules, spending] = await Promise.all([budgetRules(db, workspaceId), monthlySpending(db, workspaceId, from, to)]);
  return [...spending].flatMap(([month, spent]) => {
    const rule = ruleFor(rules, month);
    if (!rule) return [];
    const remaining = rule.discretionary > spent.discretionary ? rule.discretionary - spent.discretionary : 0n;
    return [{ month, target: rule.discretionary, spent: spent.discretionary, remaining, total: spent.total, alert: rule.alert, paysOn: null }];
  });
}
