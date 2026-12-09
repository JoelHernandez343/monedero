import { requests, type responses } from '@monedero/contract';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../db/client.ts';
import { addDays } from '../dates.ts';
import { type Body, money, validator } from '../http.ts';
import { projection } from '../ledger/projection.ts';
import { occurrenceBody, occurrenceQuery, toConfirm } from '../ledger/schedules.ts';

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
  app.get('/balances', validator('query', requests.balancesQuery), async (c) => {
    const { asOf } = c.req.valid('query');
    let query = db
      .selectFrom('ledger_entry as e')
      .innerJoin('ledger_account as a', 'a.id', 'e.ledger_account_id')
      .select((eb) => [
        'a.id', 'a.code', 'a.display_name', 'a.account_class', 'a.role',
        sql<bigint>`sum(${eb.ref('e.amount_atoms')})::bigint`.as('balance_atoms'),
      ])
      .where('e.workspace_id', '=', workspaceId)
      .where('e.status', '=', 'POSTED')
      .where('e.reality', '=', 'ACTUAL')
      .groupBy(['a.id', 'a.code', 'a.display_name', 'a.account_class', 'a.role'])
      .orderBy('a.code');
    if (asOf) query = query.where('e.effective_date', '<=', asOf);
    const rows = await query.execute();
    return c.json(rows.map((row) => ({ ...row, balance_atoms: money(row.balance_atoms) })) satisfies Body<typeof responses.balance>[]);
  });

  // Use case 7: spending by category for one month.
  app.get('/spending', validator('query', requests.spendingQuery), async (c) => {
    const { month } = c.req.valid('query');
    const rows = await db
      .selectFrom('v_monthly_category_spending as s')
      .leftJoin('category as cat', 'cat.id', 's.category_id')
      .select(['s.category_id', 'cat.code', 'cat.display_name', 's.spent_atoms'])
      .where('s.workspace_id', '=', workspaceId)
      .where('s.month', '=', `${month}-01`)
      .orderBy('s.spent_atoms', 'desc')
      .execute();
    return c.json(rows.map((row) => ({ ...row, spent_atoms: money(row.spent_atoms) })) satisfies Body<typeof responses.spending>[]);
  });

  // The workbook's balance sheet, computed from the ledger: one row per date with
  // cash movements, split like the workbook's columns, plus the balance of what
  // can be spent and of every reserved envelope at the end of that date.
  app.get('/reports/cash', async (c) => {
    const entries = await db
      .selectFrom('ledger_entry as e')
      .innerJoin('ledger_account as a', 'a.id', 'e.ledger_account_id')
      .innerJoin('financial_transaction as t', 't.id', 'e.transaction_id')
      .select((eb) => [
        'e.effective_date', 'e.amount_atoms', 'a.role', 'a.code', 'a.display_name', 't.transaction_type',
        eb.exists(
          eb.selectFrom('ledger_entry as s')
            .innerJoin('ledger_account as sa', 'sa.id', 's.ledger_account_id')
            .whereRef('s.transaction_id', '=', 'e.transaction_id')
            .where('sa.code', '=', 'income:salary')
            .select('s.id'),
        ).as('is_salary'),
      ])
      .where('e.workspace_id', '=', workspaceId)
      .where('a.role', 'in', ['ENVELOPE_AVAILABLE', 'ENVELOPE_RESERVED'])
      .where('e.status', '=', 'POSTED')
      .where('e.reality', '=', 'ACTUAL')
      .orderBy('e.effective_date')
      .execute();

    const sum = (values: readonly bigint[]) => values.reduce((total, value) => total + value, 0n);
    const amounts = (rows: readonly (typeof entries)[number][]) => sum(rows.map((e) => e.amount_atoms));
    // Every reserved envelope appears in every row, even before its first movement.
    const envelopes = await db
      .selectFrom('ledger_account')
      .select(['code', 'display_name'])
      .where('workspace_id', '=', workspaceId)
      .where('role', '=', 'ENVELOPE_RESERVED')
      .orderBy('code')
      .execute();

    // Changes per date, then running balances in one pass.
    const days = [...Map.groupBy(entries, (e) => e.effective_date)].map(([date, rows]) => {
      // Moves between envelopes are not cash coming in or going out.
      const flows = rows.filter((e) => e.role === 'ENVELOPE_AVAILABLE' && e.transaction_type !== 'ENVELOPE_TRANSFER');
      return {
        date,
        income: amounts(flows.filter((e) => e.is_salary || e.transaction_type === 'OPENING_BALANCE')),
        adjustments: amounts(flows.filter((e) => !e.is_salary && !['OPENING_BALANCE', 'CARD_PAYMENT'].includes(e.transaction_type))),
        cardPayments: amounts(flows.filter((e) => e.transaction_type === 'CARD_PAYMENT')),
        available: amounts(rows.filter((e) => e.role === 'ENVELOPE_AVAILABLE')),
        reserved: envelopes.map(({ code }) => amounts(rows.filter((e) => e.code === code))),
      };
    });
    const balances = days.reduce<{ available: bigint; reserved: bigint[] }[]>((running, day) => {
      const previous = running.at(-1) ?? { available: 0n, reserved: envelopes.map(() => 0n) };
      running.push({
        available: previous.available + day.available,
        reserved: day.reserved.map((change, i) => previous.reserved[i]! + change),
      });
      return running;
    }, []);

    return c.json(days.map((day, index) => {
      const { available, reserved } = balances[index]!;
      return {
        date: day.date,
        income: money(day.income),
        adjustments: money(day.adjustments),
        card_payments: money(day.cardPayments),
        available: money(available),
        envelopes: envelopes.map(({ code, display_name }, i) => ({ code, name: display_name, balance: money(reserved[i]) })),
        total: money(available + sum(reserved)),
      };
    }) satisfies Body<typeof responses.cashReportRow>[]);
  });

  // What needs attention on a date: statements to pay before the next fortnight,
  // and scheduled charges due but not charged or paid. Read-only: recurring
  // occurrences appear once /schedules/sync (or charge-due) has created them.
  app.get('/reports/pending', validator('query', requests.pendingQuery), async (c) => {
    const { asOf, days } = c.req.valid('query');
    const until = addDays(asOf, days);
    const cycles = await db
      .selectFrom('card_cycle as c')
      .innerJoin('financial_account as f', 'f.id', 'c.account_id')
      .leftJoin('ledger_entry as e', (join) => join.onRef('e.card_cycle_id', '=', 'c.id').on('e.status', '=', 'POSTED').on('e.reality', '=', 'ACTUAL'))
      .select((eb) => ['c.id', 'f.stable_name', 'c.closes_on', 'c.due_on', sql<bigint>`coalesce(sum(${eb.ref('e.amount_atoms')}), 0)::bigint`.as('net_atoms')])
      .where('c.workspace_id', '=', workspaceId)
      .where('c.closes_on', '<=', asOf)
      .where('c.due_on', '<=', until)
      .groupBy(['c.id', 'f.stable_name', 'c.closes_on', 'c.due_on'])
      .orderBy('c.due_on')
      .execute();
    const due = await occurrenceQuery(db, workspaceId)
      .where('o.state', '=', 'SCHEDULED')
      .where('s.status', '=', 'ACTIVE')
      .where('o.due_on', '<=', asOf)
      .execute();
    return c.json({
      as_of: asOf,
      until,
      // Purchases are credits (negative) on the card: pending = -net.
      statements: cycles.filter((cycle) => -cycle.net_atoms >= 100n).map((cycle) => ({
        cycle_id: cycle.id, card: cycle.stable_name, closes_on: cycle.closes_on, due_on: cycle.due_on, pending_atoms: money(-cycle.net_atoms),
      })),
      to_charge: due.filter((o) => o.schedule_type === 'INSTALLMENT').map(occurrenceBody),
      to_confirm: due.filter(toConfirm).map(occurrenceBody),
      to_pay_by_hand: due.filter((o) => o.schedule_type === 'RECURRING' && o.direction === 'OUTFLOW' && !toConfirm(o)).map(occurrenceBody),
    } satisfies Body<typeof responses.pendingReport>);
  });

  // What is coming: statements to pay, projected movements, and fortnights.
  app.get('/reports/projection', validator('query', requests.projectionQuery), async (c) => {
    const { asOf, until } = c.req.valid('query');
    const result = await projection(db, workspaceId, asOf, until);
    return c.json({
      as_of: result.asOf,
      until: result.until,
      cycles: result.statements.map((cycle) => ({
        cycle_id: cycle.cycleId, card: cycle.card, account_id: cycle.accountId,
        starts_on: cycle.starts_on, closes_on: cycle.closes_on, due_on: cycle.due_on,
        recorded_atoms: money(cycle.recorded), installments_atoms: money(cycle.installments),
        fixed_atoms: money(cycle.fixed), total_atoms: money(cycle.total),
      })),
      items: result.items.map((item) => ({
        occurrence_id: item.occurrenceId, schedule_id: item.scheduleId, concept: item.concept, kind: item.kind,
        date: item.date, atoms: money(item.atoms), account: item.account, closes_on: item.closesOn,
      })),
      fortnights: result.fortnights.map((f) => ({
        starts_on: f.startsOn, ends_on: f.endsOn, projected: f.projected,
        opening_atoms: money(f.opening), income_atoms: money(f.income),
        card_payments: f.payments.map((cycle) => ({ card: cycle.card, closes_on: cycle.closes_on, due_on: cycle.due_on, atoms: money(cycle.total) })),
        card_payments_atoms: money(f.paid), fixed_atoms: money(f.fixed), left_atoms: money(f.left),
      })),
    } satisfies Body<typeof responses.projection>);
  });

  // The workbook's debt sheet, computed from the ledger: one row per card cycle.
  app.get('/reports/debt', validator('query', requests.debtReportQuery), async (c) => {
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
      .where('e.workspace_id', '=', workspaceId)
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
