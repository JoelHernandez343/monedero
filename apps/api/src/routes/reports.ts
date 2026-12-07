import { zValidator } from '@hono/zod-validator';
import { Hono } from 'hono';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/client.ts';
import { isoDate, money } from '../http.ts';

/** Columns of the workbook's debt sheet that come from charges. */
const CHARGE_BUCKETS = ['monthly_spending', 'transport', 'food', 'deferred', 'fixed', 'external'] as const;
type ChargeBucket = (typeof CHARGE_BUCKETS)[number];

/** Category tags that give a charge its own debt column; the rest is monthly spending. */
const TAG_BUCKETS: [string, ChargeBucket][] = [
  ['INSTALLMENT', 'deferred'],
  ['FIXED', 'fixed'],
  ['TRANSPORT', 'transport'],
  ['FOOD', 'food'],
];

/** Balances, spending, and the debt report. */
export function reportRoutes(db: Database, workspaceId: string): Hono {
  const app = new Hono();

  // Posted actual balance per ledger account (debit-positive), optionally as of a date.
  app.get('/balances', zValidator('query', z.object({ asOf: isoDate.optional() })), async (c) => {
    const { asOf } = c.req.valid('query');
    let query = db
      .selectFrom('ledger_entry as e')
      .innerJoin('ledger_account as a', 'a.id', 'e.ledger_account_id')
      .select((eb) => [
        'a.id', 'a.code', 'a.account_class',
        sql<bigint>`sum(${eb.ref('e.amount_atoms')})::bigint`.as('balance_atoms'),
      ])
      .where('e.workspace_id', '=', workspaceId)
      .where('e.status', '=', 'POSTED')
      .where('e.reality', '=', 'ACTUAL')
      .groupBy(['a.id', 'a.code', 'a.account_class'])
      .orderBy('a.code');
    if (asOf) query = query.where('e.effective_date', '<=', asOf);
    const rows = await query.execute();
    return c.json(rows.map((row) => ({ ...row, balance_atoms: money(row.balance_atoms) })));
  });

  // Use case 7: spending by category for one month.
  app.get('/spending', zValidator('query', z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) })), async (c) => {
    const { month } = c.req.valid('query');
    const rows = await db
      .selectFrom('v_monthly_category_spending as s')
      .leftJoin('category as cat', 'cat.id', 's.category_id')
      .select(['s.category_id', 'cat.code', 'cat.display_name', 's.spent_atoms'])
      .where('s.workspace_id', '=', workspaceId)
      .where('s.month', '=', `${month}-01`)
      .orderBy('s.spent_atoms', 'desc')
      .execute();
    return c.json(rows.map((row) => ({ ...row, spent_atoms: money(row.spent_atoms) })));
  });

  // The workbook's balance sheet, computed from the ledger: one row per date with
  // cash movements, split like the workbook's columns, plus envelope balances.
  app.get('/reports/cash', async (c) => {
    const entries = await db
      .selectFrom('ledger_entry as e')
      .innerJoin('ledger_account as a', 'a.id', 'e.ledger_account_id')
      .innerJoin('financial_transaction as t', 't.id', 'e.transaction_id')
      .select((eb) => [
        'e.effective_date', 'e.amount_atoms', 'a.role', 't.transaction_type',
        eb.exists(
          eb.selectFrom('ledger_entry as s')
            .innerJoin('ledger_account as sa', 'sa.id', 's.ledger_account_id')
            .whereRef('s.transaction_id', '=', 'e.transaction_id')
            .where('sa.code', '=', 'income:salary')
            .select('s.id'),
        ).as('is_salary'),
      ])
      .where('e.workspace_id', '=', workspaceId)
      .where('a.role', 'in', ['ENVELOPE_AVAILABLE', 'ENVELOPE_SAVINGS', 'ENVELOPE_TITHING'])
      .where('e.status', '=', 'POSTED')
      .where('e.reality', '=', 'ACTUAL')
      .orderBy('e.effective_date')
      .execute();

    const balances = { available: 0n, savings: 0n, tithing: 0n };
    return c.json([...Map.groupBy(entries, (e) => e.effective_date)].map(([date, dayEntries]) => {
      const day = { income: 0n, adjustments: 0n, card_payments: 0n };
      for (const entry of dayEntries) {
        if (entry.role === 'ENVELOPE_SAVINGS') { balances.savings += entry.amount_atoms; continue; }
        if (entry.role === 'ENVELOPE_TITHING') { balances.tithing += entry.amount_atoms; continue; }
        balances.available += entry.amount_atoms;
        if (entry.transaction_type === 'ENVELOPE_TRANSFER') continue; // moves between envelopes
        if (entry.transaction_type === 'CARD_PAYMENT') day.card_payments += entry.amount_atoms;
        else if (entry.is_salary || entry.transaction_type === 'OPENING_BALANCE') day.income += entry.amount_atoms;
        else day.adjustments += entry.amount_atoms;
      }
      return {
        date,
        income: money(day.income),
        adjustments: money(day.adjustments),
        card_payments: money(day.card_payments),
        savings: money(balances.savings),
        tithing: money(balances.tithing),
        available: money(balances.available),
        total: money(balances.available + balances.savings + balances.tithing),
      };
    }));
  });

  // The workbook's debt sheet, computed from the ledger: one row per card cycle.
  app.get('/reports/debt', zValidator('query', z.object({ from: isoDate.optional(), to: isoDate.optional() })), async (c) => {
    const { from, to } = c.req.valid('query');
    let cyclesQuery = db
      .selectFrom('card_cycle as c')
      .innerJoin('financial_account as f', 'f.id', 'c.account_id')
      .select(['c.id', 'f.stable_name as account', 'c.starts_on', 'c.closes_on', 'c.due_on'])
      .where('c.workspace_id', '=', workspaceId)
      .orderBy('c.closes_on')
      .orderBy('f.stable_name');
    if (from) cyclesQuery = cyclesQuery.where('c.closes_on', '>=', from);
    if (to) cyclesQuery = cyclesQuery.where('c.closes_on', '<=', to);
    const cycles = await cyclesQuery.execute();
    if (cycles.length === 0) return c.json([]);

    const cardLines = await db
      .selectFrom('ledger_entry as e')
      .innerJoin('financial_transaction as t', 't.id', 'e.transaction_id')
      .select(['e.transaction_id', 'e.card_cycle_id', 'e.amount_atoms', 't.transaction_type'])
      .where('e.workspace_id', '=', workspaceId)
      .where('e.card_cycle_id', 'in', cycles.map((cycle) => cycle.id))
      .where('e.status', '=', 'POSTED')
      .where('e.reality', '=', 'ACTUAL')
      .execute();

    const transactionIds = [...new Set(cardLines.map((line) => line.transaction_id))];
    const counterparts = transactionIds.length === 0 ? [] : await db
      .selectFrom('ledger_entry as e')
      .innerJoin('ledger_account as a', 'a.id', 'e.ledger_account_id')
      .select(['e.transaction_id', 'e.amount_atoms', 'e.category_id', 'a.role'])
      .where('e.transaction_id', 'in', transactionIds)
      .where('e.card_cycle_id', 'is', null)
      .execute();
    const tags = await db
      .selectFrom('category_tag')
      .select(['category_id', 'tag'])
      .where('workspace_id', '=', workspaceId)
      .execute();

    const tagsByCategory = new Map<string, Set<string>>();
    for (const { category_id, tag } of tags) {
      tagsByCategory.set(category_id, (tagsByCategory.get(category_id) ?? new Set()).add(tag));
    }
    const bucketOf = (role: string, categoryId: string | null): ChargeBucket => {
      if (role === 'RECEIVABLE') return 'external';
      const categoryTags = categoryId ? tagsByCategory.get(categoryId) : undefined;
      return TAG_BUCKETS.find(([tag]) => categoryTags?.has(tag))?.[1] ?? 'monthly_spending';
    };
    const counterpartsByTransaction = Map.groupBy(counterparts, (row) => row.transaction_id);
    const cardLinesByTransaction = Map.groupBy(cardLines, (row) => row.transaction_id);

    type Totals = Record<ChargeBucket | 'prepaid' | 'payments', bigint>;
    const totals = new Map<string, Totals>(cycles.map((cycle) => [cycle.id, {
      monthly_spending: 0n, transport: 0n, food: 0n, deferred: 0n, fixed: 0n, external: 0n, prepaid: 0n, payments: 0n,
    }]));

    for (const line of cardLines) {
      const cycleTotals = totals.get(line.card_cycle_id!)!;
      if (line.transaction_type === 'CARD_PAYMENT') {
        cycleTotals.payments += line.amount_atoms; // debit to the card: reduces debt
      } else if (line.transaction_type === 'CORRECTION') {
        cycleTotals.prepaid += line.amount_atoms;
      } else if (cardLinesByTransaction.get(line.transaction_id)!.length === 1) {
        // A charge's columns come from its counterpart lines (category or receivable).
        for (const other of counterpartsByTransaction.get(line.transaction_id) ?? []) {
          cycleTotals[bucketOf(other.role, other.category_id)] += other.amount_atoms;
        }
      } else {
        // Several card lines in one charge: no way to split counterparts per cycle.
        cycleTotals.monthly_spending += -line.amount_atoms;
      }
    }

    return c.json(cycles.map((cycle) => {
      const t = totals.get(cycle.id)!;
      const subtotal = CHARGE_BUCKETS.reduce((sum, bucket) => sum + t[bucket], 0n);
      const subtotalDebt = subtotal - t.prepaid;
      return {
        ...cycle,
        ...Object.fromEntries(CHARGE_BUCKETS.map((bucket) => [bucket, money(t[bucket])])),
        subtotal: money(subtotal),
        prepaid: money(t.prepaid),
        subtotal_debt: money(subtotalDebt),
        payments: money(t.payments),
        pending: money(subtotalDebt - t.payments),
      };
    }));
  });

  return app;
}
