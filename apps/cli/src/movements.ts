import { randomUUID } from 'node:crypto';
import type { CancelPurchaseInput, ConfirmOccurrenceInput, CreateScheduleInput, PostTransactionInput } from '@monedero/contract';
import { formatAtoms } from './money.ts';
import { api, type Account, type CardCycle, type Category, type LedgerAccount, type Occurrence, type Party, type ScheduleSummary, type TransactionDetail } from './api.ts';

// Every kind of movement a person records by hand, shared by the commands and the
// interactive forms: they only differ in where the values come from (flags or a
// form). Each builder returns the API request; `record` sends it.

/** What the API knows, loaded once per command or form to turn names into ids. */
export interface Catalog { accounts: Account[]; ledgerAccounts: LedgerAccount[]; categories: Category[]; parties: Party[] }

export async function loadCatalog(): Promise<Catalog> {
  const [accounts, ledgerAccounts, categories, parties] = await Promise.all([
    api.accounts(), api.ledgerAccounts(), api.categories(), api.parties(),
  ]);
  return { accounts, ledgerAccounts, categories, parties };
}

/** A ledger account a person picks by name. */
export interface Choice { label: string; ledgerAccountId: string; code: string; names: string[] }

const choice = (label: string, account: { id: string; code: string }, ...names: string[]): Choice =>
  ({ label, ledgerAccountId: account.id, code: account.code, names: [label, account.code, ...names] });

/** Credit cards, by their liability account. */
export interface CardChoice extends Choice { financialAccountId: string }

export function cards(catalog: Catalog): CardChoice[] {
  return catalog.accounts
    .filter((a) => a.account_type === 'CREDIT_CARD' && a.ledger_account_id && a.ledger_account_code)
    .map((a) => ({ ...choice(a.stable_name, { id: a.ledger_account_id!, code: a.ledger_account_code! }), financialAccountId: a.id }));
}

/** What can be spent of each cash account (its ENVELOPE_AVAILABLE account). */
export function cashAccounts(catalog: Catalog): (Choice & { financialAccountId: string })[] {
  return catalog.accounts
    .filter((a) => a.role === 'ENVELOPE_AVAILABLE' && a.ledger_account_id && a.ledger_account_code)
    .map((a) => ({ ...choice(a.stable_name, { id: a.ledger_account_id!, code: a.ledger_account_code! }), financialAccountId: a.id }));
}

/** Where an expense or a refund can go: an active card or a cash account (a closed card can still be paid). */
export const paymentSources = (catalog: Catalog): Choice[] => {
  const active = new Set(catalog.accounts.filter((a) => a.status === 'ACTIVE').map((a) => a.id));
  return [...cards(catalog).filter((c) => active.has(c.financialAccountId)), ...cashAccounts(catalog)];
};

/** Envelopes of a cash account: what can be spent first, then the reserved ones. */
export function envelopes(catalog: Catalog, financialAccountId?: string): Choice[] {
  const own = catalog.ledgerAccounts.filter((a) => !financialAccountId || a.financial_account_id === financialAccountId);
  return [
    ...own.filter((a) => a.role === 'ENVELOPE_AVAILABLE').map((a) => choice(a.display_name ?? 'Available', a, 'available')),
    ...own.filter((a) => a.role === 'ENVELOPE_RESERVED').map((a) => choice(a.display_name ?? a.code, a)),
  ];
}

/** What others owe you, named after the person. */
export function receivables(catalog: Catalog): Choice[] {
  return catalog.ledgerAccounts
    .filter((a) => a.role === 'RECEIVABLE')
    .map((a) => choice(catalog.parties.find((p) => p.id === a.party_id)?.display_name ?? a.display_name ?? a.code, a));
}

/** People you share with or owe: those with an account of their own, with their party. */
export function people(catalog: Catalog): (Choice & { partyId: string })[] {
  return receivables(catalog).flatMap((choice) => {
    const partyId = catalog.ledgerAccounts.find((a) => a.id === choice.ledgerAccountId)?.party_id;
    return partyId ? [{ ...choice, partyId }] : [];
  });
}

export function incomeSources(catalog: Catalog): Choice[] {
  return catalog.ledgerAccounts
    .filter((a) => a.account_class === 'INCOME')
    .map((a) => choice(a.display_name ?? a.code.replace(/^income:/, ''), a));
}

/** A category a person picks by name or code; MSI and adjustments come from imports. */
export interface CategoryChoice { label: string; id: string; code: string; names: string[] }

export const expenseCategories = (catalog: Catalog): CategoryChoice[] =>
  catalog.categories
    .filter((c: Category) => !['MSI', 'ADJUSTMENT'].includes(c.code))
    .map((c) => ({ label: c.display_name, id: c.id, code: c.code, names: [c.display_name, c.code] }));

function expenseAccount(catalog: Catalog): string {
  const account = catalog.ledgerAccounts.find((a) => a.code === 'expense:general');
  if (!account) throw new Error('The API has no expense:general ledger account (see db/seed.sql)');
  return account.id;
}

/** The statement a payment most likely pays: the latest closed cycle with something pending. */
export function cycleToPay(cycles: CardCycle[], date: string): CardCycle | undefined {
  const closed = cycles.filter((c) => c.closes_on <= date);
  return closed.findLast((c) => BigInt(c.pending_atoms) > 0n) ?? closed.at(-1);
}

// --- Movements -------------------------------------------------------------------------

/**
 * Fields every movement has. An empty description gets one that says what the
 * movement was. Same key, same movement: retrying never records it twice.
 */
interface Common { date: string; description?: string | undefined; key?: string | undefined }

const header = (type: PostTransactionInput['type'], m: Common, fallback: string) => ({
  type, effectiveDate: m.date, description: m.description?.trim() || fallback, idempotencyKey: m.key ?? `cli:${randomUUID()}`,
});
const atoms = (value: bigint) => String(value);

function positive(amount: bigint, what = 'The amount') {
  if (amount <= 0n) throw new Error(`${what} must be positive`);
}

/**
 * An expense paid with a card or cash. `owed` is the part someone else will pay
 * you back: it goes to their receivable instead of your spending, and may be the
 * whole amount (a purchase made for them).
 */
export function expense(catalog: Catalog, m: Common & {
  amountAtoms: bigint; source: Choice; categoryId?: string | undefined; owed?: { receivable: Choice; amountAtoms: bigint } | undefined;
  /** The fixed charge (scheduled occurrence) this expense pays, if any. */
  paysOccurrenceId?: string | undefined;
}): PostTransactionInput {
  positive(m.amountAtoms);
  const owed = m.owed?.amountAtoms ?? 0n;
  if (owed < 0n || owed > m.amountAtoms) throw new Error('The part owed must be between zero and the amount');
  const spent = m.amountAtoms - owed;
  if (spent > 0n && !m.categoryId) throw new Error('An expense needs a category for the part you spend');
  const card = cards(catalog).some((c) => c.ledgerAccountId === m.source.ledgerAccountId);
  const category = catalog.categories.find((c) => c.id === m.categoryId);
  const fallback = spent === 0n ? `Purchase for ${m.owed!.receivable.label}` : category?.display_name ?? 'Expense';
  return {
    ...header(card ? 'PURCHASE' : 'CASH_EXPENSE', m, fallback),
    ...(m.paysOccurrenceId ? { fulfillsOccurrenceId: m.paysOccurrenceId } : {}),
    entries: [
      ...(spent > 0n ? [{ ledgerAccountId: expenseAccount(catalog), amountAtoms: atoms(spent), categoryId: m.categoryId! }] : []),
      ...(owed > 0n ? [{ ledgerAccountId: m.owed!.receivable.ledgerAccountId, amountAtoms: atoms(owed) }] : []),
      // A card charge goes to the cycle of its date: the API assigns it.
      { ledgerAccountId: m.source.ledgerAccountId, amountAtoms: atoms(-m.amountAtoms) },
    ],
  };
}

/** Money coming in, e.g. the fortnight's salary, into what can be spent. */
export function income(m: Common & { amountAtoms: bigint; to: Choice; from: Choice }): PostTransactionInput {
  positive(m.amountAtoms);
  return {
    ...header('INCOME', m, `Income: ${m.from.label}`),
    entries: [
      { ledgerAccountId: m.to.ledgerAccountId, amountAtoms: atoms(m.amountAtoms) },
      { ledgerAccountId: m.from.ledgerAccountId, amountAtoms: atoms(-m.amountAtoms) },
    ],
  };
}

/** A card payment from cash, applied to one cycle (its statement). */
export function cardPayment(m: Common & { amountAtoms: bigint; card: Choice; cycleId: string; from: Choice }): PostTransactionInput {
  positive(m.amountAtoms);
  return {
    ...header('CARD_PAYMENT', m, `Payment to ${m.card.label}`),
    entries: [
      { ledgerAccountId: m.card.ledgerAccountId, amountAtoms: atoms(m.amountAtoms), cardCycleId: m.cycleId },
      { ledgerAccountId: m.from.ledgerAccountId, amountAtoms: atoms(-m.amountAtoms) },
    ],
  };
}

/** Money moved between envelopes of the same cash account, e.g. setting aside savings. */
export function envelopeMove(m: Common & { amountAtoms: bigint; from: Choice; to: Choice }): PostTransactionInput {
  positive(m.amountAtoms);
  if (m.from.ledgerAccountId === m.to.ledgerAccountId) throw new Error('Choose two different envelopes');
  const available = (c: Choice) => c.names.includes('available');
  const fallback = available(m.from) ? `Set aside in ${m.to.label}` : available(m.to) ? `Take out of ${m.from.label}` : `Move from ${m.from.label} to ${m.to.label}`;
  return {
    ...header('ENVELOPE_TRANSFER', m, fallback),
    entries: [
      { ledgerAccountId: m.to.ledgerAccountId, amountAtoms: atoms(m.amountAtoms) },
      { ledgerAccountId: m.from.ledgerAccountId, amountAtoms: atoms(-m.amountAtoms) },
    ],
  };
}

/** Someone paying you back what they owed, into what can be spent. */
// --- People ----------------------------------------------------------------------------------

/** A share such as "1/2", for what someone owes of a purchase or a plan. */
export interface Share { numerator: number; denominator: number }

export function parseShare(text: string): Share {
  const match = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(text);
  const numerator = Number(match?.[1]);
  const denominator = Number(match?.[2]);
  if (!match || numerator < 1 || denominator < 1 || numerator > denominator) throw new Error(`A share is a fraction like 1/2, got "${text}"`);
  return { numerator, denominator };
}

/** Someone's share of an amount, in whole cents (as statements show it). */
export const shareOf = (amountAtoms: bigint, share: Share) =>
  amountAtoms * BigInt(share.numerator) / BigInt(share.denominator) / 100n * 100n;

/**
 * Paying someone what you owe them: their account goes back toward zero. (When
 * they pay you, it is a reimbursement.)
 */
export function settlement(m: Common & { amountAtoms: bigint; to: Choice; from: Choice }): PostTransactionInput {
  positive(m.amountAtoms);
  return {
    ...header('SETTLEMENT', m, `You pay ${m.to.label}`),
    entries: [
      { ledgerAccountId: m.to.ledgerAccountId, amountAtoms: atoms(m.amountAtoms) },
      { ledgerAccountId: m.from.ledgerAccountId, amountAtoms: atoms(-m.amountAtoms) },
    ],
  };
}

/**
 * Settling up with someone, by the sign of their balance: you pay what you owe
 * them, or record that they paid you what they owed. Without an amount, all of it.
 */
export function settleUp(m: Common & { balanceAtoms: bigint; amountAtoms?: bigint | undefined; person: Choice; cash: Choice }): PostTransactionInput {
  if (m.balanceAtoms === 0n) throw new Error(`Nothing to settle with ${m.person.label}: neither owes the other`);
  const youOwe = m.balanceAtoms < 0n;
  const amountAtoms = m.amountAtoms ?? (youOwe ? -m.balanceAtoms : m.balanceAtoms);
  const common = { date: m.date, description: m.description, key: m.key, amountAtoms };
  return youOwe ? settlement({ ...common, to: m.person, from: m.cash }) : reimbursement({ ...common, from: m.person, to: m.cash });
}

export function reimbursement(m: Common & { amountAtoms: bigint; from: Choice; to: Choice }): PostTransactionInput {
  positive(m.amountAtoms);
  return {
    ...header('REIMBURSEMENT', m, `${m.from.label} pays you back`),
    entries: [
      { ledgerAccountId: m.to.ledgerAccountId, amountAtoms: atoms(m.amountAtoms) },
      { ledgerAccountId: m.from.ledgerAccountId, amountAtoms: atoms(-m.amountAtoms) },
    ],
  };
}

/** Money returned for a purchase, back to the card (in the cycle of its date) or cash. */
export function refund(catalog: Catalog, m: Common & { amountAtoms: bigint; to: Choice; categoryId: string }): PostTransactionInput {
  positive(m.amountAtoms);
  const category = catalog.categories.find((c) => c.id === m.categoryId);
  return {
    ...header('REFUND', m, `Refund: ${category?.display_name ?? 'purchase'}`),
    entries: [
      { ledgerAccountId: m.to.ledgerAccountId, amountAtoms: atoms(m.amountAtoms) },
      { ledgerAccountId: expenseAccount(catalog), amountAtoms: atoms(-m.amountAtoms), categoryId: m.categoryId },
    ],
  };
}

/**
 * A gain (e.g. the yield of the debit account) or a loss that is not spending.
 * A gain is income of the "other" kind; a loss is an expense in the adjustments category.
 */
export function adjustment(catalog: Catalog, m: Common & { gainAtoms: bigint; to: Choice }): PostTransactionInput {
  if (m.gainAtoms === 0n) throw new Error('The amount must not be zero');
  if (m.gainAtoms > 0n) {
    const other = catalog.ledgerAccounts.find((a) => a.code === 'income:other');
    if (!other) throw new Error('The API has no income:other account (see db/seed.sql)');
    return {
      ...header('YIELD', m, 'Gain'),
      entries: [
        { ledgerAccountId: m.to.ledgerAccountId, amountAtoms: atoms(m.gainAtoms) },
        { ledgerAccountId: other.id, amountAtoms: atoms(-m.gainAtoms) },
      ],
    };
  }
  const category = catalog.categories.find((c) => c.code === 'ADJUSTMENT');
  if (!category) throw new Error('The API has no ADJUSTMENT category (see db/seed.sql)');
  return {
    ...header('CASH_EXPENSE', m, 'Adjustment'),
    entries: [
      { ledgerAccountId: expenseAccount(catalog), amountAtoms: atoms(-m.gainAtoms), categoryId: category.id },
      { ledgerAccountId: m.to.ledgerAccountId, amountAtoms: atoms(m.gainAtoms) },
    ],
  };
}

export const record = (request: PostTransactionInput) => api.postTransaction(request);

// --- Corrections -------------------------------------------------------------------------

/**
 * The corrected version of a transaction, to record after reversing it. A new
 * amount only fits a two-line movement (one side in, one out); anything richer is
 * reversed and recorded again by hand. A new date lets the API put a card charge
 * in the cycle of that date; a payment keeps its statement. A bank reference stays
 * with the original line.
 */
export function corrected(original: TransactionDetail, change: { amountAtoms?: bigint | undefined; date?: string | undefined; description?: string | undefined }): PostTransactionInput {
  if (original.reversal_of_id) throw new Error('This is a reversal; record the original movement again instead');
  if (change.amountAtoms !== undefined) {
    positive(change.amountAtoms, 'The new amount');
    const signs = original.entries.map((e) => BigInt(e.amount_atoms) > 0n);
    if (original.entries.length !== 2 || signs[0] === signs[1]) {
      throw new Error(`This transaction has ${original.entries.length} lines; reverse it and record it again`);
    }
  }
  const moved = change.date !== undefined && change.date !== original.effective_date;
  const keepsCycle = original.transaction_type === 'CARD_PAYMENT';
  return {
    type: original.transaction_type as PostTransactionInput['type'],
    effectiveDate: change.date ?? original.effective_date,
    description: change.description?.trim() || original.description,
    ...(original.note ? { note: original.note } : {}),
    ...(original.merchant_party_id ? { merchantPartyId: original.merchant_party_id } : {}),
    idempotencyKey: `correction:${original.id}`,
    ...(original.fulfills_occurrence_id ? { fulfillsOccurrenceId: original.fulfills_occurrence_id } : {}),
    entries: original.entries.map((e) => {
      const amount = change.amountAtoms === undefined ? e.amount_atoms : String(BigInt(e.amount_atoms) > 0n ? change.amountAtoms : -change.amountAtoms);
      return {
        ledgerAccountId: e.ledger_account_id,
        amountAtoms: amount,
        ...(e.category_id ? { categoryId: e.category_id } : {}),
        ...(e.card_cycle_id && (keepsCycle || !moved) ? { cardCycleId: e.card_cycle_id } : {}),
        ...(e.memo ? { memo: e.memo } : {}),
      };
    }),
  };
}

// --- Schedules --------------------------------------------------------------------------

/** Accounts a schedule can charge: cards and cash accounts, by their financial account. */
export const scheduleAccounts = (catalog: Catalog) => [...cards(catalog), ...cashAccounts(catalog)];

/**
 * A purchase on interest-free installments: the API schedules them from the card's
 * cycles. In a scenario it is simulated, and a single installment simulates a
 * one-time purchase.
 */
export function msiPurchase(m: {
  card: CardChoice; concept: string; totalAtoms: bigint; installments: number; date: string; key?: string | undefined; scenarioId?: string | undefined;
  sharedWith?: ({ partyId: string } & Share) | undefined;
}): CreateScheduleInput {
  positive(m.totalAtoms, 'The total');
  const fewest = m.scenarioId ? 1 : 2;
  if (!Number.isInteger(m.installments) || m.installments < fewest) throw new Error(`An MSI purchase needs at least ${fewest} installments`);
  return {
    type: 'INSTALLMENT',
    idempotencyKey: m.key ?? `cli:${randomUUID()}`,
    accountId: m.card.financialAccountId,
    concept: m.concept,
    status: 'ACTIVE',
    startsOn: m.date,
    installment: {
      totalAtoms: String(m.totalAtoms), installmentCount: m.installments,
      ...(m.sharedWith ? { sharedWithPartyId: m.sharedWith.partyId, shareNumerator: m.sharedWith.numerator, shareDenominator: m.sharedWith.denominator } : {}),
    },
    ...(m.scenarioId ? { scenarioId: m.scenarioId } : {}),
  };
}

/**
 * A monthly fixed charge. Automatic ones are confirmed once the bank charged them;
 * the rest wait to be paid by hand. In a scenario it is simulated.
 */
export function fixedCharge(m: {
  account: { financialAccountId: string }; concept: string; amountAtoms: bigint; day?: number | undefined; autoPay: boolean; scenarioId?: string | undefined;
  sharedWith?: { partyId: string; numerator: number; denominator: number } | undefined; startsOn: string; key?: string | undefined;
  /** An obligation to this party (e.g. an allowance) instead of a charge to the account. */
  owedTo?: string | undefined;
}): CreateScheduleInput {
  positive(m.amountAtoms);
  if (m.day !== undefined && (!Number.isInteger(m.day) || m.day < 1 || m.day > 31)) throw new Error('The day must be a whole number between 1 and 31');
  if (m.sharedWith && (m.sharedWith.numerator < 1 || m.sharedWith.numerator > m.sharedWith.denominator)) throw new Error('The share must be a fraction like 1/2');
  if (m.owedTo && m.sharedWith) throw new Error('What you owe someone is not shared with anyone');
  return {
    type: 'RECURRING',
    idempotencyKey: m.key ?? `cli:${randomUUID()}`,
    accountId: m.account.financialAccountId,
    concept: m.concept,
    status: 'ACTIVE',
    startsOn: m.startsOn,
    recurring: {
      direction: 'OUTFLOW', cadence: 'MONTHLY', expectedAtoms: String(m.amountAtoms), autoPay: m.autoPay,
      ...(m.day ? { expectedDay: m.day } : {}),
      ...(m.sharedWith ? { sharedWithPartyId: m.sharedWith.partyId, shareNumerator: m.sharedWith.numerator, shareDenominator: m.sharedWith.denominator } : {}),
      ...(m.owedTo ? { payeePartyId: m.owedTo } : {}),
    },
    ...(m.scenarioId ? { scenarioId: m.scenarioId } : {}),
  };
}

// --- Cancelling an MSI purchase -------------------------------------------------------------

export type CancelMode = CancelPurchaseInput['mode'];

export const CANCEL_MODES: { mode: CancelMode; names: string[]; label: string }[] = [
  { mode: 'KEEP_INSTALLMENTS', names: ['keep'], label: 'Refunded; the bank keeps charging the installments' },
  { mode: 'SETTLE', names: ['settle'], label: 'Refunded; the bank charged the installments left at once' },
  { mode: 'UNTRACK', names: ['untrack'], label: 'No refund; just stop tracking the installments left' },
];

/**
 * MSI plans a cancellation can apply to: still charging, or paid off (a refund can
 * come later). Those still charging first, the newest first.
 */
export const cancellablePlans = (schedules: ScheduleSummary[]) => schedules
  .filter((s) => s.schedule_type === 'INSTALLMENT' && (s.status === 'ACTIVE' || s.status === 'COMPLETED'))
  .toSorted((a, b) => Number(b.status === 'ACTIVE') - Number(a.status === 'ACTIVE') || b.starts_on.localeCompare(a.starts_on));

export function purchaseCancellation(m: { mode: CancelMode; date: string; refundAtoms?: bigint | undefined; settleAtoms?: bigint | undefined }): CancelPurchaseInput {
  if (m.refundAtoms !== undefined) positive(m.refundAtoms, 'The refund');
  if (m.settleAtoms !== undefined) positive(m.settleAtoms, 'The charge for the installments left');
  return {
    mode: m.mode,
    date: m.date,
    ...(m.refundAtoms !== undefined && m.mode !== 'UNTRACK' ? { refundAtoms: atoms(m.refundAtoms) } : {}),
    ...(m.settleAtoms !== undefined && m.mode === 'SETTLE' ? { settleAtoms: atoms(m.settleAtoms) } : {}),
  };
}

/** What a cancellation will record, in words, before it is sent. */
export function cancellationPreview(plan: ScheduleSummary, request: CancelPurchaseInput): string[] {
  const refund = request.refundAtoms ?? plan.total_amount_atoms ?? '0';
  const left = `${plan.pending} installments left (${formatAtoms(plan.pending_atoms)})`;
  if (plan.pending === 0 && request.mode !== 'KEEP_INSTALLMENTS') return ['Every installment is already charged: only a refund (keep) applies.'];
  if (request.mode === 'UNTRACK') return [`No refund. The ${left} will not be charged; the plan ends.`];
  const refundLine = `Refund of ${formatAtoms(refund)} to ${plan.account} on ${request.date}.`;
  if (request.mode === 'KEEP_INSTALLMENTS') return [refundLine, `The ${left} go on being charged.`];
  return [refundLine, `A charge of ${formatAtoms(request.settleAtoms ?? plan.pending_atoms)} for the ${left}, then the plan ends.`];
}

/**
 * Income expected every month on a day, e.g. the salary; day 31 is the last day
 * of every month. Each expected salary starts a fortnight in the projection.
 */
export function expectedIncome(m: {
  to: { financialAccountId: string }; concept: string; amountAtoms: bigint; day: number; startsOn: string; key?: string | undefined;
}): CreateScheduleInput {
  positive(m.amountAtoms);
  if (!Number.isInteger(m.day) || m.day < 1 || m.day > 31) throw new Error('The day must be between 1 and 31');
  return {
    type: 'RECURRING',
    idempotencyKey: m.key ?? `cli:${randomUUID()}`,
    accountId: m.to.financialAccountId,
    concept: m.concept,
    status: 'ACTIVE',
    startsOn: m.startsOn,
    recurring: { direction: 'INFLOW', cadence: 'MONTHLY', expectedAtoms: atoms(m.amountAtoms), expectedDay: m.day },
  };
}

/** Fixed charges the bank charges by itself and still to confirm, the oldest first. */
export const chargesToConfirm = (occurrences: Occurrence[]) => occurrences
  .filter((o) => o.state === 'SCHEDULED' && o.schedule_type === 'RECURRING' && o.direction === 'OUTFLOW' && o.auto_pay === true)
  .toSorted((a, b) => a.due_on.localeCompare(b.due_on));

/** How an automatic fixed charge really happened; what matches what was expected is left out. */
export function confirmation(
  o: Occurrence,
  m: { date?: string | undefined; financialAccountId?: string | undefined; amountAtoms?: bigint | undefined },
): ConfirmOccurrenceInput {
  if (m.amountAtoms !== undefined) positive(m.amountAtoms);
  return {
    ...(m.date !== undefined && m.date !== o.due_on ? { date: m.date } : {}),
    ...(m.financialAccountId !== undefined && m.financialAccountId !== o.account_id ? { accountId: m.financialAccountId } : {}),
    ...(m.amountAtoms !== undefined && m.amountAtoms !== BigInt(o.expected_atoms) ? { amountAtoms: atoms(m.amountAtoms) } : {}),
  };
}

/** Fixed charges waiting to be paid by hand, near a date. */
export const openFixedCharges = (occurrences: Occurrence[], date: string, days = 10) => {
  const distance = (o: Occurrence) => Math.abs(Date.parse(o.due_on) - Date.parse(date)) / 86_400_000;
  return occurrences
    .filter((o) => o.state === 'SCHEDULED' && o.schedule_type === 'RECURRING' && o.direction === 'OUTFLOW' && distance(o) <= days)
    .toSorted((a, b) => distance(a) - distance(b));
};

const words = (text: string) => new Set(text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));

/**
 * The fixed charge an expense most likely pays: open, due within 10 days of it,
 * and sharing a word with its description or close to its expected amount. Only
 * a suggestion; the person confirms it.
 */
export function suggestFixedCharge(occurrences: Occurrence[], e: { date: string; amountAtoms: bigint; description?: string | undefined }) {
  const said = words(e.description ?? '');
  const scored = openFixedCharges(occurrences, e.date).map((o) => {
    const expected = BigInt(o.expected_atoms);
    const gap = expected > e.amountAtoms ? expected - e.amountAtoms : e.amountAtoms - expected;
    const named = [...words(o.concept)].some((w) => said.has(w));
    return { o, score: (named ? 2 : 0) + (gap * 20n <= expected ? 1 : 0) };
  });
  return scored.filter((s) => s.score > 0).toSorted((a, b) => b.score - a.score)[0]?.o;
}
