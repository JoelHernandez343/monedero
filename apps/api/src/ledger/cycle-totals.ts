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
  // Every line of those transactions, on cycles not asked for too: a charge split
  // over two cycles must be seen whole even when only one of them is shown.
  const lines = transactionIds.length === 0 ? [] : await db
    .selectFrom('ledger_entry as e')
    .innerJoin('ledger_account as a', 'a.id', 'e.ledger_account_id')
    .select(['e.transaction_id', 'e.card_cycle_id', 'e.amount_atoms', 'e.category_id', 'a.role'])
    .where('e.workspace_id', '=', workspaceId)
    .where('e.transaction_id', 'in', transactionIds)
    .execute();
  const { bucketOf, budgeted } = await lineClassifier(db, workspaceId);
  const linesByTransaction = Map.groupBy(lines, (row) => row.transaction_id);

  for (const line of cardLines) {
    const cycle = line.card_cycle_id ? totals.get(line.card_cycle_id) : undefined;
    if (!cycle) continue;
    const all = linesByTransaction.get(line.transaction_id) ?? [];
    if (line.transaction_type === 'CARD_PAYMENT') {
      cycle.payments += line.amount_atoms; // debit to the card: reduces debt
    } else if (line.transaction_type === 'CORRECTION') {
      cycle.prepaid += line.amount_atoms;
    } else if (all.filter((other) => other.card_cycle_id !== null).length === 1) {
      // A charge's columns come from its counterpart lines (category or receivable).
      const counterparts = all.filter((other) => other.card_cycle_id === null);
      for (const other of cardShares(line.amount_atoms, counterparts)) {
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

/** Lines of a cash account: what pays a purchase together with the card in a mixed one. */
const CASH_ROLES = new Set(['PHYSICAL_CASH', 'ENVELOPE_AVAILABLE', 'ENVELOPE_RESERVED']);

/**
 * What of each counterpart line of a charge the card paid. Paid by the card
 * alone, the counterparts are its columns as they are. Paid partly in cash (a
 * mixed purchase), the cash lines are left out and the rest is scaled to the
 * card's part, the last line absorbing the rounding.
 */
export function cardShares<T extends { role: string; amount_atoms: bigint }>(cardAtoms: bigint, counterparts: readonly T[]): T[] {
  const sameSide = (atoms: bigint) => (atoms < 0n) === (cardAtoms < 0n);
  const cash = counterparts.filter((line) => CASH_ROLES.has(line.role) && sameSide(line.amount_atoms));
  if (cash.length === 0) return [...counterparts];
  const charged = counterparts.filter((line) => !cash.includes(line));
  const total = charged.reduce((sum, line) => sum + line.amount_atoms, 0n);
  if (total === 0n) return [];
  const paid = -cardAtoms;
  const shares = charged.map((line) => ({ ...line, amount_atoms: line.amount_atoms * paid / total }));
  const last = shares.at(-1);
  if (!last) return [];
  const rounding = paid - shares.reduce((sum, line) => sum + line.amount_atoms, 0n);
  return shares.with(-1, { ...last, amount_atoms: last.amount_atoms + rounding });
}

/** Everything charged, then what the statement asks for after prepayments (the workbook's L and N). */
export function subtotals(t: CycleTotals): { subtotal: bigint; subtotalDebt: bigint } {
  const subtotal = CHARGE_BUCKETS.reduce((sum, bucket) => sum + t[bucket], 0n);
  return { subtotal, subtotalDebt: subtotal - t.prepaid };
}
