import type { Database } from '../db/client.ts';

// What each card cycle was charged, split like the workbook's debt sheet: by the
// category tags of each charge's counterpart lines. Shared by the debt report
// and the budget.

/** Columns of the workbook's debt sheet that come from charges. */
export const CHARGE_BUCKETS = ['monthly_spending', 'transport', 'food', 'deferred', 'fixed', 'external'] as const;
export type ChargeBucket = (typeof CHARGE_BUCKETS)[number];

/** The buckets the budget's discretionary spending covers: everything but MSI, fixed charges, and what others owe. */
export const DISCRETIONARY_BUCKETS: readonly ChargeBucket[] = ['monthly_spending', 'transport', 'food'];

/** Category tags that give a charge its own debt column; the rest is monthly spending. */
const TAG_BUCKETS: [string, ChargeBucket][] = [
  ['INSTALLMENT', 'deferred'],
  ['FIXED', 'fixed'],
  ['TRANSPORT', 'transport'],
  ['FOOD', 'food'],
];

/** A category with this tag is left out of the budget, e.g. imported adjustments. */
export const NOT_BUDGETED = 'NOT_BUDGETED';

/**
 * The columns of a cycle, plus what of them the budget leaves out (charges whose
 * category is NOT_BUDGETED), in all and in the discretionary columns.
 */
export type CycleTotals = Record<ChargeBucket | 'prepaid' | 'payments' | 'unbudgeted' | 'unbudgeted_discretionary', bigint>;

export const emptyTotals = (): CycleTotals => ({
  monthly_spending: 0n, transport: 0n, food: 0n, deferred: 0n, fixed: 0n, external: 0n, prepaid: 0n, payments: 0n,
  unbudgeted: 0n, unbudgeted_discretionary: 0n,
});

/**
 * Classifies lines by their category's tags: the bucket (a receivable is owed by
 * someone else; otherwise the tags decide), and whether the budget counts it.
 */
export async function lineClassifier(db: Database, workspaceId: string) {
  const tags = await db.selectFrom('category_tag').select(['category_id', 'tag']).where('workspace_id', '=', workspaceId).execute();
  const tagsByCategory = Map.groupBy(tags, (row) => row.category_id);
  const tagsOf = (categoryId: string | null) => new Set((categoryId ? tagsByCategory.get(categoryId) ?? [] : []).map((row) => row.tag));
  const bucketOf = (role: string, categoryId: string | null): ChargeBucket => {
    if (role === 'RECEIVABLE') return 'external';
    const categoryTags = tagsOf(categoryId);
    return TAG_BUCKETS.find(([tag]) => categoryTags.has(tag))?.[1] ?? 'monthly_spending';
  };
  const budgeted = (categoryId: string | null) => !tagsOf(categoryId).has(NOT_BUDGETED);
  return { bucketOf, budgeted };
}

/** The charges, prepayments, and payments of each cycle, by cycle id (every id asked for is present). */
export async function cycleTotals(db: Database, workspaceId: string, cycleIds: readonly string[]): Promise<Map<string, CycleTotals>> {
  const totals = new Map(cycleIds.map((id) => [id, emptyTotals()]));
  if (cycleIds.length === 0) return totals;

  const cardLines = await db
    .selectFrom('ledger_entry as e')
    .innerJoin('financial_transaction as t', 't.id', 'e.transaction_id')
    .select(['e.transaction_id', 'e.card_cycle_id', 'e.amount_atoms', 't.transaction_type'])
    .where('e.workspace_id', '=', workspaceId)
    .where('e.card_cycle_id', 'in', [...cycleIds])
    .where('e.status', '=', 'POSTED')
    .where('e.reality', '=', 'ACTUAL')
    .execute();
  const transactionIds = [...new Set(cardLines.map((line) => line.transaction_id))];
  const counterparts = transactionIds.length === 0 ? [] : await db
    .selectFrom('ledger_entry as e')
    .innerJoin('ledger_account as a', 'a.id', 'e.ledger_account_id')
    .select(['e.transaction_id', 'e.amount_atoms', 'e.category_id', 'a.role'])
    .where('e.workspace_id', '=', workspaceId)
    .where('e.transaction_id', 'in', transactionIds)
    .where('e.card_cycle_id', 'is', null)
    .execute();
  const { bucketOf, budgeted } = await lineClassifier(db, workspaceId);
  const counterpartsByTransaction = Map.groupBy(counterparts, (row) => row.transaction_id);
  const cardLinesByTransaction = Map.groupBy(cardLines, (row) => row.transaction_id);

  for (const line of cardLines) {
    const cycle = line.card_cycle_id ? totals.get(line.card_cycle_id) : undefined;
    if (!cycle) continue;
    if (line.transaction_type === 'CARD_PAYMENT') {
      cycle.payments += line.amount_atoms; // debit to the card: reduces debt
    } else if (line.transaction_type === 'CORRECTION') {
      cycle.prepaid += line.amount_atoms;
    } else if ((cardLinesByTransaction.get(line.transaction_id) ?? []).length === 1) {
      // A charge's columns come from its counterpart lines (category or receivable).
      for (const other of counterpartsByTransaction.get(line.transaction_id) ?? []) {
        const bucket = bucketOf(other.role, other.category_id);
        cycle[bucket] += other.amount_atoms;
        if (!budgeted(other.category_id)) {
          cycle.unbudgeted += other.amount_atoms;
          if (DISCRETIONARY_BUCKETS.includes(bucket)) cycle.unbudgeted_discretionary += other.amount_atoms;
        }
      }
    } else {
      // Several card lines in one charge: no way to split counterparts per cycle.
      cycle.monthly_spending += -line.amount_atoms;
    }
  }
  return totals;
}

/** Everything charged, then what the statement asks for after prepayments (the workbook's L and N). */
export function subtotals(t: CycleTotals): { subtotal: bigint; subtotalDebt: bigint } {
  const subtotal = CHARGE_BUCKETS.reduce((sum, bucket) => sum + t[bucket], 0n);
  return { subtotal, subtotalDebt: subtotal - t.prepaid };
}
