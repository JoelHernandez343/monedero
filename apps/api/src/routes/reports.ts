import { requests, type responses } from '@monedero/contract';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../db/client.ts';
import { addDays } from '../dates.ts';
import { type Body, money, validator } from '../http.ts';
import { retryOnConflict } from '../db/writes.ts';
import { budgetReport, budgetRules, monthOf, setBudget } from '../ledger/budget.ts';
import { cycleTotals, emptyTotals, subtotals } from '../ledger/cycle-totals.ts';
import { fortnights } from '../ledger/fortnights.ts';
import { statement } from '../ledger/people.ts';
import { projection } from '../ledger/projection.ts';
import { workspaceToday } from '../workspace.ts';
import { occurrenceBody, occurrenceQuery, recordedByChargeDue, toConfirm } from '../ledger/schedules.ts';

/** A budget month as the contract sends it. */
const budgetMonthBody = (b: { month: string; target: bigint; spent: bigint; remaining: bigint; total: bigint; alert: bigint; paysOn: string | null }) => ({
  month: b.month,
  discretionary_target_atoms: money(b.target),
  discretionary_spent_atoms: money(b.spent),
  remaining_atoms: money(b.remaining),
  total_atoms: money(b.total),
  alert_atoms: money(b.alert),
  over_alert: b.total > b.alert,
  pays_on: b.paysOn,
});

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
      .where('s.scenario_id', 'is', null)
      .where('o.due_on', '<=', asOf)
      .execute();
    return c.json({
      as_of: asOf,
      until,
      // Purchases are credits (negative) on the card: pending = -net.
      statements: cycles.filter((cycle) => -cycle.net_atoms >= 100n).map((cycle) => ({
        cycle_id: cycle.id, card: cycle.stable_name, closes_on: cycle.closes_on, due_on: cycle.due_on, pending_atoms: money(-cycle.net_atoms),
      })),
      to_charge: due.filter(recordedByChargeDue).map(occurrenceBody),
      to_confirm: due.filter(toConfirm).map(occurrenceBody),
      to_pay_by_hand: due.filter((o) => o.schedule_type === 'RECURRING' && o.direction === 'OUTFLOW' && !toConfirm(o) && !recordedByChargeDue(o)).map(occurrenceBody),
    } satisfies Body<typeof responses.pendingReport>);
  });

  // The budget from a month on; the same month again changes it.
  app.post('/budgets', validator('json', requests.setBudget), async (c) => retryOnConflict(async () => {
    const result = await setBudget(db, workspaceId, c.req.valid('json'));
    return c.json(result satisfies Body<typeof responses.budgetSet>, result.created ? 201 : 200);
  }));

  app.get('/budgets', async (c) => {
    const rules = await budgetRules(db, workspaceId);
    return c.json(rules.map((rule) => ({
      id: rule.id, starts_on: monthOf(rule.startsOn), discretionary_atoms: money(rule.discretionary), alert_atoms: money(rule.alert),
    })) satisfies Body<typeof responses.budget>[]);
  });

  // Use case 3: did I go over the budget? Recorded spending only, month by month.
  app.get('/reports/budget', validator('query', requests.budgetReportQuery), async (c) => {
    const { from, to } = c.req.valid('query');
    return c.json((await budgetReport(db, workspaceId, from, to)).map(budgetMonthBody) satisfies Body<typeof responses.budgetMonth>[]);
  });

  // Fortnights overlapping a period: from each salary, received or expected.
  app.get('/fortnights', validator('query', requests.dateRange), async (c) => {
    const { from, to } = c.req.valid('query');
    const rows = await fortnights(db, workspaceId, from, to, await workspaceToday(db, workspaceId));
    return c.json(rows.map((f) => ({ starts_on: f.startsOn, ends_on: f.endsOn, projected: f.projected })) satisfies Body<typeof responses.fortnight>[]);
  });

  // What was recorded with someone in a period: their side, yours, and what was settled.
  app.get('/parties/:id/statement', validator('param', requests.idParam), validator('query', requests.dateRange), async (c) => {
    const { from, to } = c.req.valid('query');
    const s = await statement(db, workspaceId, c.req.valid('param').id, from, to);
    return c.json({
      party_id: s.partyId, party: s.party, from: s.from, to: s.to, opening_atoms: money(s.opening),
      lines: s.lines.map((l) => ({ date: l.date, transaction_id: l.transactionId, description: l.description, side: l.side, atoms: money(l.atoms) })),
      they_owe_atoms: money(s.theyOwe), you_owe_atoms: money(s.youOwe), settled_atoms: money(s.settled), closing_atoms: money(s.closing),
    } satisfies Body<typeof responses.partyStatement>);
  });

  // What is coming: statements to pay, projected movements, and fortnights.
  app.get('/reports/projection', validator('query', requests.projectionQuery), async (c) => {
    const { asOf, until, scenarios } = c.req.valid('query');
    const result = await projection(db, workspaceId, asOf, until, scenarios);
    return c.json({
      as_of: result.asOf,
      until: result.until,
      cycles: result.statements.map((cycle) => ({
        cycle_id: cycle.cycleId, card: cycle.card, account_id: cycle.accountId,
        starts_on: cycle.starts_on, closes_on: cycle.closes_on, due_on: cycle.due_on,
        recorded_atoms: money(cycle.recorded), installments_atoms: money(cycle.installments),
        fixed_atoms: money(cycle.fixed), total_atoms: money(cycle.total), simulated_atoms: money(cycle.simulated),
      })),
      items: result.items.map((item) => ({
        occurrence_id: item.occurrenceId, schedule_id: item.scheduleId, concept: item.concept, kind: item.kind,
        date: item.date, atoms: money(item.atoms), account: item.account, closes_on: item.closesOn, scenario: item.scenario,
        party: item.party ? result.partyName(item.party.id) : null, party_atoms: money(item.party?.atoms ?? 0n),
      })),
      fortnights: result.fortnights.map((f) => ({
        starts_on: f.startsOn, ends_on: f.endsOn, projected: f.projected,
        opening_atoms: money(f.opening), income_atoms: money(f.income),
        card_payments: f.payments.map((cycle) => ({ card: cycle.card, closes_on: cycle.closes_on, due_on: cycle.due_on, atoms: money(cycle.total) })),
        card_payments_atoms: money(f.paid),
        budget: f.budgeted.map((b) => ({ month: b.month, atoms: money(b.remaining) })),
        budget_atoms: money(f.budgetPaid),
        parties: f.parties.map((p) => ({
          party: result.partyName(p.partyId), opening_atoms: money(p.opening), they_owe_atoms: money(p.theyOwe),
          you_owe_atoms: money(p.youOwe), settle_atoms: money(p.settle), closing_atoms: money(p.closing),
        })),
        settlements_atoms: money(f.settled),
        fixed_atoms: money(f.fixed), left_atoms: money(f.left),
      })),
      budgets: result.budget.map(budgetMonthBody),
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

    const totals = await cycleTotals(db, workspaceId, cycles.map((cycle) => cycle.id));
    return c.json(cycles.map((cycle) => {
      const t = totals.get(cycle.id) ?? emptyTotals();
      const { subtotal, subtotalDebt } = subtotals(t);
      return {
        ...cycle,
        monthly_spending: money(t.monthly_spending), transport: money(t.transport), food: money(t.food),
        deferred: money(t.deferred), fixed: money(t.fixed), external: money(t.external),
        subtotal: money(subtotal),
        prepaid: money(t.prepaid),
        subtotal_debt: money(subtotalDebt),
        payments: money(t.payments),
        pending: money(subtotalDebt - t.payments),
      };
    }) satisfies Body<typeof responses.debtReportRow>[]);
  });

  return app;
}
