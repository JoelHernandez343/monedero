import { sql } from 'kysely';
import type { Database } from '../db/client.ts';
import { addDays, dayOfMonth } from '../dates.ts';
import { budgetRules, monthlySpending, monthOf, monthsBetween, ruleFor } from './budget.ts';
import { type CycleTerms, newCycleDates } from './card-cycles.ts';
import { scenariosToProject } from './scenarios.ts';
import { activeRules, occurrenceQuery, recurringDates } from './schedules.ts';

// What is coming, computed when asked and never stored: MSI installments and
// fixed charges still to come (on the card cycles they will land on, created
// in memory when they do not exist yet), and expected income, which starts each
// fortnight. Each fortnight pays the statements due right after it.

type Kind = 'INSTALLMENT' | 'FIXED' | 'INCOME';

export interface ProjectedItem {
  occurrenceId: string | null;
  scheduleId: string;
  concept: string;
  kind: Kind;
  date: string;
  atoms: bigint;
  accountId: string;
  account: string;
  onCard: boolean;
  /** The scenario of a simulated movement; null when it is real. */
  scenario: string | null;
  /** Someone it moves the balance with: their share (positive), or what you owe them (negative). */
  party: { id: string; atoms: bigint } | null;
  /** Owed to someone: no card or cash moves until it is settled. */
  owed: boolean;
}

export interface ProjectedCycle {
  cycleId: string | null;
  accountId: string;
  card: string;
  starts_on: string;
  closes_on: string;
  due_on: string;
  /** Recorded and not paid yet: the debt of the cycle. */
  recorded: bigint;
}

/** An expected salary this close to a salary deposit was already received. */
const RECEIVED_WITHIN_DAYS = 5;
/** Without installments to wait for, how far to look. */
const DEFAULT_DAYS = 31;

const sum = (values: readonly bigint[]) => values.reduce((total, value) => total + value, 0n);
const atLeastZero = (value: bigint) => (value > 0n ? value : 0n);

/** A statement is paid the day before it is due, or now if that day has passed. */
const payOn = (cycle: { due_on: string }, asOf: string) => {
  const dayBefore = addDays(cycle.due_on, -1);
  return dayBefore > asOf ? dayBefore : asOf;
};
const daysBetween = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;

/**
 * The cycles of every card, known and projected. A date with no cycle gets a new
 * one from the card's terms, fitted between the others, as posting would create.
 */
function cycleBook(known: ProjectedCycle[], cards: Map<string, { name: string; terms: CycleTerms | undefined }>) {
  const byCard = Map.groupBy(known, (cycle) => cycle.accountId);
  const place = (accountId: string, date: string): ProjectedCycle | undefined => {
    const cycles = byCard.get(accountId) ?? [];
    const containing = cycles.find((c) => c.starts_on <= date && date <= c.closes_on);
    if (containing) return containing;
    const card = cards.get(accountId);
    if (!card?.terms) return undefined;
    const created = { cycleId: null, accountId, card: card.name, recorded: 0n, ...newCycleDates(cycles, card.terms, date) };
    byCard.set(accountId, [...cycles, created].toSorted((a, b) => a.closes_on.localeCompare(b.closes_on)));
    return created;
  };
  const all = () => [...byCard.values()].flat();
  const cardIds = () => [...cards.keys()];
  const closingDayOf = (accountId: string) => cards.get(accountId)?.terms?.closingDay;
  return { place, all, cardIds, closingDayOf };
}

/**
 * What is coming from `asOf`. `scenarios` says which simulations to add: "active"
 * (every active scenario), "none", or scenario ids separated by commas.
 */
export async function projection(db: Database, workspaceId: string, asOf: string, requestedUntil?: string, scenarios = 'active') {
  const simulations = await scenariosToProject(db, workspaceId, scenarios);
  // Real plans, and the simulated ones of the scenarios asked for.
  const included = (scenarioId: string | null) => scenarioId === null || simulations.has(scenarioId);
  const scenarioName = (scenarioId: string | null) => (scenarioId === null ? null : simulations.get(scenarioId) ?? null);
  const [allStored, allRules, cards, cycles, available, salaryDates, budgets, partyBalances, parties] = await Promise.all([
    occurrenceQuery(db, workspaceId).where('o.state', '=', 'SCHEDULED').where('s.status', '=', 'ACTIVE').execute(),
    activeRules(db, workspaceId),
    db.selectFrom('financial_account')
      .select(['id', 'stable_name', 'closing_day', 'payment_window_days'])
      .where('workspace_id', '=', workspaceId)
      .where('account_type', '=', 'CREDIT_CARD')
      .execute(),
    db.selectFrom('card_cycle as c')
      .innerJoin('financial_account as f', 'f.id', 'c.account_id')
      .leftJoin('ledger_entry as e', (join) => join.onRef('e.card_cycle_id', '=', 'c.id').on('e.status', '=', 'POSTED').on('e.reality', '=', 'ACTUAL'))
      .select((eb) => ['c.id', 'c.account_id', 'f.stable_name', 'c.starts_on', 'c.closes_on', 'c.due_on',
        sql<bigint>`coalesce(sum(${eb.ref('e.amount_atoms')}), 0)::bigint`.as('net_atoms')])
      .where('c.workspace_id', '=', workspaceId)
      .groupBy(['c.id', 'c.account_id', 'f.stable_name', 'c.starts_on', 'c.closes_on', 'c.due_on'])
      .orderBy('c.closes_on')
      .execute(),
    availableOn(db, workspaceId, asOf),
    salaryDeposits(db, workspaceId),
    budgetRules(db, workspaceId),
    balancesWithPeople(db, workspaceId, asOf),
    db.selectFrom('party').select(['id', 'display_name']).where('workspace_id', '=', workspaceId).execute(),
  ]);

  const stored = allStored.filter((o) => included(o.scenario_id));
  const rules = allRules.filter((rule) => included(rule.scenario_id));

  const book = cycleBook(
    cycles.map((c) => ({
      cycleId: c.id, accountId: c.account_id, card: c.stable_name, starts_on: c.starts_on, closes_on: c.closes_on, due_on: c.due_on,
      recorded: -c.net_atoms, // charges are credits on the card
    })),
    new Map(cards.map((card) => [card.id, {
      name: card.stable_name,
      terms: card.closing_day && card.payment_window_days !== null
        ? { closingDay: card.closing_day, paymentWindowDays: card.payment_window_days }
        : undefined,
    }])),
  );

  const until = requestedUntil ?? defaultUntil(stored, asOf, book.place);

  // Stored occurrences, then what recurring rules will add after their last one.
  const kindOf = (scheduleType: string, direction: string | null): Kind =>
    scheduleType === 'INSTALLMENT' ? 'INSTALLMENT' : direction === 'INFLOW' ? 'INCOME' : 'FIXED';
  const fromStored: ProjectedItem[] = stored.map((o) => ({
    occurrenceId: o.id, scheduleId: o.schedule_id, concept: o.concept, kind: kindOf(o.schedule_type, o.direction), date: o.due_on,
    atoms: o.expected_amount_atoms, accountId: o.account_id, account: o.account, onCard: o.account_type === 'CREDIT_CARD' && o.payee_party_id === null,
    scenario: scenarioName(o.scenario_id), ...withPeople(o, o.expected_amount_atoms),
  }));
  const fromRules: ProjectedItem[] = rules.flatMap((rule) => recurringDates(rule, rule.last?.due_on, until).map((date) => ({
    occurrenceId: null, scheduleId: rule.id, concept: rule.concept, kind: kindOf('RECURRING', rule.direction), date,
    atoms: rule.expected_amount_atoms, accountId: rule.account_id, account: rule.account, onCard: rule.account_type === 'CREDIT_CARD' && rule.payee_party_id === null,
    scenario: scenarioName(rule.scenario_id), ...withPeople(rule, rule.expected_amount_atoms),
  })));

  const received = (date: string) => salaryDates.some((deposit) => daysBetween(deposit, date) <= RECEIVED_WITHIN_DAYS);
  const items = [...fromStored, ...fromRules]
    .flatMap((item): ProjectedItem[] => {
      if (item.kind === 'INCOME') {
        // Expected income already past, or received without being linked, is not coming.
        return item.date < asOf || received(item.date) ? [] : [item];
      }
      // A fixed charge still pending after its date happens now; an installment
      // belongs to its date, since the bank charges it then.
      return item.kind === 'FIXED' && item.date < asOf ? [{ ...item, date: asOf }] : [item];
    })
    .filter((item) => item.date <= until)
    .toSorted((a, b) => a.date.localeCompare(b.date) || a.concept.localeCompare(b.concept));

  const placed = items.map((item) => {
    const cycle = item.onCard && item.kind !== 'INCOME' ? book.place(item.accountId, item.date) : undefined;
    return { ...item, closesOn: cycle?.closes_on ?? null };
  });

  // Every card has a statement closing each month, so the budget knows when the
  // month's last one is paid.
  const months = monthsBetween(monthOf(asOf), monthOf(until));
  for (const month of months) {
    for (const accountId of book.cardIds()) {
      const closingDay = book.closingDayOf(accountId);
      if (closingDay) book.place(accountId, dayOfMonth(`${month}-01`, closingDay));
    }
  }

  const statements = book.all()
    .filter((cycle) => cycle.due_on >= asOf)
    .map((cycle) => {
      const own = placed.filter((item) => item.accountId === cycle.accountId && item.closesOn === cycle.closes_on);
      const installments = sum(own.filter((item) => item.kind === 'INSTALLMENT').map((item) => item.atoms));
      const fixed = sum(own.filter((item) => item.kind === 'FIXED').map((item) => item.atoms));
      const simulated = sum(own.filter((item) => item.scenario !== null).map((item) => item.atoms));
      return { ...cycle, installments, fixed, simulated, total: cycle.recorded + installments + fixed };
    })
    .filter((cycle) => cycle.total !== 0n && cycle.closes_on <= until)
    .toSorted((a, b) => a.due_on.localeCompare(b.due_on) || a.card.localeCompare(b.card));

  const budget = await budgetMonths({ db, workspaceId, asOf, months, rules: budgets, placed, cycles: book.all() });
  const fortnights = fortnightsOf({
    asOf, until, available, placed, statements, budget, partyBalances,
    currentStart: salaryDates.filter((date) => date <= asOf).at(-1) ?? asOf,
  });
  const partyNames = new Map(parties.map((party) => [party.id, party.display_name]));
  return { asOf, until, statements, items: placed, budget, fortnights, partyName: (id: string) => partyNames.get(id) ?? id };
}

/** Until the statement of the last MSI installment is due, or a month ahead without installments. */
function defaultUntil(
  stored: { schedule_type: string; due_on: string; account_id: string }[],
  asOf: string,
  place: (accountId: string, date: string) => { due_on: string } | undefined,
): string {
  const last = stored.filter((o) => o.schedule_type === 'INSTALLMENT').toSorted((a, b) => a.due_on.localeCompare(b.due_on)).at(-1);
  const fallback = addDays(asOf, DEFAULT_DAYS);
  if (!last) return fallback;
  const due = place(last.account_id, last.due_on)?.due_on ?? last.due_on;
  return due > fallback ? due : fallback;
}

export interface ProjectedBudget {
  month: string;
  target: bigint;
  spent: bigint;
  remaining: bigint;
  total: bigint;
  alert: bigint;
  paysOn: string;
}

/**
 * Each budget month from the current one: the discretionary spending recorded,
 * what is left of it (discarded once the month is over), and the month's total
 * with everything still to come, the remaining budget included. The remaining
 * budget is paid with the month's last statement.
 */
async function budgetMonths(input: {
  db: Database;
  workspaceId: string;
  asOf: string;
  months: string[];
  rules: Awaited<ReturnType<typeof budgetRules>>;
  placed: (ProjectedItem & { closesOn: string | null })[];
  cycles: ProjectedCycle[];
}): Promise<ProjectedBudget[]> {
  const { db, workspaceId, asOf, months, rules, placed, cycles } = input;
  const first = months[0];
  const last = months.at(-1);
  if (rules.length === 0 || !first || !last) return [];
  const spending = await monthlySpending(db, workspaceId, first, last);
  return months.flatMap((month) => {
    const rule = ruleFor(rules, month);
    if (!rule) return [];
    const spent = spending.get(month) ?? { discretionary: 0n, total: 0n };
    const remaining = atLeastZero(rule.discretionary - spent.discretionary);
    const lastPayment = cycles.filter((c) => monthOf(c.closes_on) === month).map((c) => payOn(c, asOf)).toSorted().at(-1);
    const endOfMonth = dayOfMonth(`${month}-01`, 31);
    const inMonth = (item: ProjectedItem & { closesOn: string | null }) =>
      item.kind !== 'INCOME' && monthOf(item.closesOn ?? item.date) === month && (item.closesOn !== null || !item.onCard);
    const coming = sum(placed.filter(inMonth).map((item) => item.atoms));
    return [{
      month, target: rule.discretionary, spent: spent.discretionary, remaining,
      total: spent.total + coming + remaining, alert: rule.alert,
      paysOn: lastPayment ?? (endOfMonth > asOf ? endOfMonth : asOf),
    }];
  });
}

interface FortnightInput {
  asOf: string;
  until: string;
  currentStart: string;
  available: bigint;
  placed: (ProjectedItem & { closesOn: string | null })[];
  statements: (ProjectedCycle & { total: bigint })[];
  budget: ProjectedBudget[];
  /** What each person's balance is on `asOf`, by party id (positive: they owe you). */
  partyBalances: Map<string, bigint>;
}


/**
 * The current fortnight (from the last salary received) and one per expected
 * salary after it. A statement is paid in the fortnight holding the day before it
 * is due, or now if that day has passed.
 */
function fortnightsOf({ asOf, until, currentStart, available, placed, statements, budget, partyBalances }: FortnightInput) {
  const expectedStarts = placed.filter((item) => item.kind === 'INCOME' && item.date > asOf).map((item) => item.date);
  const starts = [currentStart, ...new Set(expectedStarts)];
  const ranges = starts.map((startsOn, i) => {
    const next = starts[i + 1];
    return { startsOn, endsOn: next ? addDays(next, -1) : until, projected: i > 0 };
  });

  const inRange = (date: string, range: { startsOn: string; endsOn: string }) => range.startsOn <= date && date <= range.endsOn;

  return ranges.reduce<{ opening: bigint; people: Map<string, bigint>; rows: FortnightRow[] }>((acc, range) => {
    const fromNow = (date: string) => date >= asOf && inRange(date, range);
    const income = sum(placed.filter((item) => item.kind === 'INCOME' && fromNow(item.date)).map((item) => item.atoms));
    const payments = statements.filter((cycle) => cycle.total > 0n && inRange(payOn(cycle, asOf), range));
    const paid = sum(payments.map((cycle) => cycle.total));
    // What is owed to someone leaves cash only when it is settled.
    const fixed = sum(placed.filter((item) => item.kind === 'FIXED' && !item.onCard && !item.owed && fromNow(item.date)).map((item) => item.atoms));
    const budgeted = budget.filter((month) => month.remaining > 0n && inRange(month.paysOn, range));
    const budgetPaid = sum(budgeted.map((month) => month.remaining));
    // Each person's balance through the fortnight: what you owe is paid in it,
    // what they owe you is carried to the next one.
    const parties = [...new Set([...acc.people.keys(), ...placed.flatMap((item) => (item.party ? [item.party.id] : []))])].flatMap((id) => {
      const opening = acc.people.get(id) ?? 0n;
      const effects = placed.flatMap(({ party, date }) => (party?.id === id && inRange(date > asOf ? date : asOf, range) ? [party.atoms] : []));
      const theyOwe = sum(effects.filter((atoms) => atoms > 0n));
      const youOwe = -sum(effects.filter((atoms) => atoms < 0n));
      const balance = opening + theyOwe - youOwe;
      const settle = balance < 0n ? -balance : 0n;
      return opening === 0n && effects.length === 0 ? [] : [{ partyId: id, opening, theyOwe, youOwe, settle, closing: balance + settle }];
    });
    const settled = sum(parties.map((p) => p.settle));
    const left = acc.opening + income - paid - fixed - budgetPaid - settled;
    const row = { ...range, opening: acc.opening, income, payments, paid, fixed, budgeted, budgetPaid, parties, settled, left };
    const people = new Map([...acc.people, ...parties.map((p) => [p.partyId, p.closing] as const)]);
    return { opening: left, people, rows: [...acc.rows, row] };
  }, { opening: available, people: partyBalances, rows: [] }).rows;
}

export interface FortnightRow {
  startsOn: string;
  endsOn: string;
  projected: boolean;
  opening: bigint;
  income: bigint;
  payments: (ProjectedCycle & { total: bigint })[];
  paid: bigint;
  fixed: bigint;
  budgeted: ProjectedBudget[];
  budgetPaid: bigint;
  parties: { partyId: string; opening: bigint; theyOwe: bigint; youOwe: bigint; settle: bigint; closing: bigint }[];
  settled: bigint;
  left: bigint;
}

/** How a plan moves the balance with someone: their share of each charge, or all of it owed to them. */
function withPeople(
  plan: { shared_with_party_id: string | null; share_numerator: number | null; share_denominator: number | null; payee_party_id: string | null },
  atoms: bigint,
): Pick<ProjectedItem, 'party' | 'owed'> {
  if (plan.payee_party_id) return { party: { id: plan.payee_party_id, atoms: -atoms }, owed: true };
  if (plan.shared_with_party_id && plan.share_numerator !== null && plan.share_denominator !== null) {
    return { party: { id: plan.shared_with_party_id, atoms: atoms * BigInt(plan.share_numerator) / BigInt(plan.share_denominator) }, owed: false };
  }
  return { party: null, owed: false };
}

/** Each person's balance on a date (positive: they owe you), by party id. */
async function balancesWithPeople(db: Database, workspaceId: string, date: string): Promise<Map<string, bigint>> {
  const rows = await db
    .selectFrom('ledger_entry as e')
    .innerJoin('ledger_account as a', 'a.id', 'e.ledger_account_id')
    .select((eb) => ['a.party_id', sql<bigint>`coalesce(sum(${eb.ref('e.amount_atoms')}), 0)::bigint`.as('balance')])
    .where('e.workspace_id', '=', workspaceId)
    .where('a.role', '=', 'RECEIVABLE')
    .where('e.status', '=', 'POSTED')
    .where('e.reality', '=', 'ACTUAL')
    .where('e.effective_date', '<=', date)
    .groupBy('a.party_id')
    .execute();
  return new Map(rows.flatMap((row) => (row.party_id ? [[row.party_id, row.balance] as const] : [])));
}

/** What can be spent at the end of a date: the balance of every ENVELOPE_AVAILABLE account. */
async function availableOn(db: Database, workspaceId: string, date: string): Promise<bigint> {
  const row = await db
    .selectFrom('ledger_entry as e')
    .innerJoin('ledger_account as a', 'a.id', 'e.ledger_account_id')
    .select((eb) => sql<bigint>`coalesce(sum(${eb.ref('e.amount_atoms')}), 0)::bigint`.as('balance'))
    .where('e.workspace_id', '=', workspaceId)
    .where('a.role', '=', 'ENVELOPE_AVAILABLE')
    .where('e.status', '=', 'POSTED')
    .where('e.reality', '=', 'ACTUAL')
    .where('e.effective_date', '<=', date)
    .executeTakeFirstOrThrow();
  return row.balance;
}

/** Dates a salary was received, oldest first: each starts a fortnight. */
async function salaryDeposits(db: Database, workspaceId: string): Promise<string[]> {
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
