import { z } from 'zod';
import { atoms, id, isoDate, month, positiveAtoms, transactionType } from './primitives.ts';

// Request bodies and query strings. The API validates with them (z.output, with
// bigint amounts); clients build them as z.input, with amounts as strings.

/** The largest smallint and integer of PostgreSQL, for counts and sequence numbers. */
const SMALLINT = 32_767;
const INTEGER = 2_147_483_647;
/**
 * The most rows one request writes at once: Aurora DSQL changes at most 3,000 rows
 * in a transaction, and a schedule or a transaction is written in one.
 */
const MAX_ROWS = 1_000;

/** Another name of an account in another system, e.g. the card's name in the workbook. */
const alias = z.object({ alias: z.string().min(1), sourceSystem: z.string().min(1) });

export const createCard = z.object({
  name: z.string().min(1),
  type: z.literal('CREDIT_CARD'),
  creditLimitAtoms: positiveAtoms.optional(),
  closingDay: z.number().int().min(1).max(31).optional(),
  paymentWindowDays: z.number().int().min(0).optional(),
  /** Other names of the card, e.g. in the workbook; an existing card is found by them first. */
  aliases: z.array(alias).default([]),
});

/** Card fields that can change; day and window only shape cycles created afterwards. */
export const updateCard = z
  .object({
    name: z.string().min(1).optional(),
    creditLimitAtoms: positiveAtoms.optional(),
    closingDay: z.number().int().min(1).max(31).optional(),
    paymentWindowDays: z.number().int().min(0).optional(),
    status: z.enum(['ACTIVE', 'CLOSED']).optional(),
    addAliases: z.array(alias).default([]),
    removeAliases: z.array(alias).default([]),
  })
  .refine((c) => Object.values(c).some((value) => (Array.isArray(value) ? value.length > 0 : value !== undefined)), 'Send at least one change');

/** A resource named in the path, e.g. /transactions/:id. */
export const idParam = z.object({ id });
export const cardParam = z.object({ accountId: id });

export const createCycle = z
  .object({
    accountId: id,
    startsOn: isoDate,
    closesOn: isoDate,
    dueOn: isoDate,
  })
  .refine((c) => c.startsOn <= c.closesOn && c.closesOn <= c.dueOn, 'A cycle needs startsOn ≤ closesOn ≤ dueOn');

export const updateCycle = z
  .object({ startsOn: isoDate.optional(), closesOn: isoDate.optional(), dueOn: isoDate.optional() })
  .refine((changes) => Object.values(changes).some((value) => value !== undefined), 'Send at least one date to change');

/**
 * A ledger line. On a card's liability account, a charge (negative amount) or a
 * refund without cardCycleId goes to the cycle of the transaction's date, created
 * from the card's closing day if needed; payments must say which cycle they pay.
 */
export const entry = z.object({
  ledgerAccountId: id,
  amountAtoms: atoms.refine((value) => value !== 0n, 'Amount cannot be zero'),
  categoryId: id.optional(),
  cardCycleId: id.optional(),
  memo: z.string().optional(),
  externalRef: z.string().min(1).optional(),
});

export const postTransaction = z.object({
  type: transactionType,
  effectiveDate: isoDate,
  occurredAt: z.iso.datetime({ offset: true }).transform((value) => new Date(value)).optional(),
  description: z.string().min(1),
  merchantPartyId: id.optional(),
  note: z.string().optional(),
  idempotencyKey: z.string().min(1),
  entries: z.array(entry).min(2, 'A transaction needs at least two entries').max(MAX_ROWS),
  fulfillsOccurrenceId: id.optional(),
});

export const listTransactions = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  limit: z.coerce.number().int().min(1).max(10_000).default(50),
  /** Rows to skip, for paging: newest first, so offset 24 is the second page of 24. */
  offset: z.coerce.number().int().min(0).default(0),
  type: transactionType.optional(),
  /** Reversed transactions and their reversals are hidden unless this is "true". */
  includeReversed: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
});

/** Changes that only describe a transaction; money is corrected with a reversal. */
export const editTransaction = z
  .object({
    description: z.string().min(1).optional(),
    note: z.string().nullable().optional(),
    merchantPartyId: id.nullable().optional(),
    /** Links the transaction to the scheduled occurrence it paid, e.g. a fixed charge paid by hand. */
    fulfillsOccurrenceId: id.optional(),
    lines: z.array(z.object({
      lineNo: z.number().int().positive(),
      categoryId: id.optional(),
      /** Only for a card payment's card line: the statement it pays. */
      cardCycleId: id.optional(),
      /** Reconciliation metadata: bank reference or deterministic statement fingerprint (set once, from null). */
      externalRef: z.string().min(1).optional(),
    })).default([]),
  })
  .refine((e) => e.description !== undefined || e.note !== undefined || e.merchantPartyId !== undefined || e.fulfillsOccurrenceId !== undefined
    || e.lines.length > 0, 'Send at least one change');

export const reverseTransaction = z.object({ description: z.string().min(1).optional() });

/** Reverses a transaction and records its corrected version (a full new transaction). */
export const correctTransaction = z.object({ transaction: postTransaction });

export const occurrence = z.object({
  sequenceNo: z.number().int().positive().max(INTEGER),
  dueOn: isoDate,
  expectedAtoms: positiveAtoms,
  state: z.enum(['SCHEDULED', 'SKIPPED', 'CANCELLED']).default('SCHEDULED'),
});

export const createSchedule = z.object({
  type: z.enum(['INSTALLMENT', 'RECURRING']),
  idempotencyKey: z.string().min(1),
  accountId: id,
  concept: z.string().min(1),
  status: z.enum(['ACTIVE', 'PAUSED', 'COMPLETED', 'CANCELLED']),
  startsOn: isoDate,
  endsOn: isoDate.optional(),
  installment: z.object({
    totalAtoms: positiveAtoms,
    installmentCount: z.number().int().positive().max(MAX_ROWS),
    /** Someone who owes a share of each installment, e.g. half. */
    sharedWithPartyId: id.optional(),
    shareNumerator: z.number().int().positive().max(SMALLINT).optional(),
    shareDenominator: z.number().int().positive().max(SMALLINT).optional(),
  }).optional(),
  recurring: z.object({
    direction: z.enum(['INFLOW', 'OUTFLOW']),
    expectedAtoms: positiveAtoms,
    cadence: z.enum(['WEEKLY', 'FORTNIGHTLY', 'MONTHLY', 'YEARLY']),
    expectedDay: z.number().int().min(1).max(31).optional(),
    autoPay: z.boolean().default(false),
    sharedWithPartyId: id.optional(),
    shareNumerator: z.number().int().positive().max(SMALLINT).optional(),
    shareDenominator: z.number().int().positive().max(SMALLINT).optional(),
    /**
     * An obligation to someone (e.g. a fortnightly allowance): each occurrence is
     * owed to them, recorded by charge-due, and settled by paying them.
     */
    payeePartyId: id.optional(),
  }).optional(),
  /**
   * Leave empty to let the API schedule them: an installment plan's first
   * installment on its start date and the rest on the first day of each following
   * card cycle; a recurring rule's occurrences as time passes (see /schedules/sync).
   */
  occurrences: z.array(occurrence).max(MAX_ROWS).default([]),
  /** A simulated plan, in this scenario: projected while the scenario is active, never charged. */
  scenarioId: id.optional(),
})
  .refine((s) => s.endsOn === undefined || s.endsOn >= s.startsOn, { message: 'endsOn must not be before startsOn', path: ['endsOn'] })
  .refine((s) => !s.installment || s.installment.totalAtoms >= BigInt(s.installment.installmentCount) * 100n,
    { message: 'Each installment needs at least a cent', path: ['installment', 'totalAtoms'] })
  .refine((s) => [s.recurring, s.installment].every((part) => {
    const share = [part?.sharedWithPartyId, part?.shareNumerator, part?.shareDenominator];
    return share.every((value) => value === undefined) || share.every((value) => value !== undefined);
  }), { message: 'A share needs sharedWithPartyId, shareNumerator, and shareDenominator' })
  .refine((s) => [s.recurring, s.installment].every((part) => (part?.shareNumerator ?? 0) <= (part?.shareDenominator ?? 0)),
    { message: 'shareNumerator cannot exceed shareDenominator' })
  .refine((s) => !s.recurring?.payeePartyId || (s.recurring.direction === 'OUTFLOW' && !s.recurring.sharedWithPartyId),
    { message: 'An obligation to someone is an outflow and is not shared', path: ['recurring', 'payeePartyId'] })
  .refine((s) => new Set(s.occurrences.map((o) => o.sequenceNo)).size === s.occurrences.length,
    { message: 'Each occurrence needs its own sequenceNo', path: ['occurrences'] });

/**
 * The bank cancelled an MSI purchase. KEEP_INSTALLMENTS: it refunded the purchase
 * and keeps charging the installments (the plan goes on). SETTLE: it refunded the
 * purchase and charged every installment left at once (the plan ends). UNTRACK:
 * no refund; the installments left are just not charged.
 */
export const cancelPurchase = z.object({
  mode: z.enum(['KEEP_INSTALLMENTS', 'SETTLE', 'UNTRACK']),
  /** When the bank refunded it (and, settling, charged what was left). */
  date: isoDate,
  /** The refund, by default the plan's total. */
  refundAtoms: positiveAtoms.optional(),
  /** Settling: what the bank charged for the installments left, by default their sum. */
  settleAtoms: positiveAtoms.optional(),
});

/** Up to which date to create the occurrences of recurring rules (and, for charge-due, charge them). */
export const scheduleHorizon = z.object({ until: isoDate });

/**
 * Confirms a fixed charge the bank charged by itself (auto-pay): records it as it
 * really happened. Each field defaults to what was expected: the due date, the
 * account of the fixed charge, and the expected amount.
 */
export const confirmOccurrence = z.object({
  date: isoDate.optional(),
  /** The financial account it was charged to, when not the expected one. */
  accountId: id.optional(),
  amountAtoms: positiveAtoms.optional(),
});

export const occurrencesQuery = z.object({
  state: z.enum(['SCHEDULED', 'FULFILLED', 'SKIPPED', 'CANCELLED']).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
});

export const balancesQuery = z.object({ asOf: isoDate.optional() });
/** What is pending on a date, with statements due within `days` after it (default 15: a fortnight). */
export const pendingQuery = z.object({ asOf: isoDate, days: z.coerce.number().int().min(0).max(366).default(15) });
export const spendingQuery = z.object({ month });
/**
 * What is coming from `asOf` on: up to `until`, or by default until the statement
 * of the last MSI installment is due.
 */
export const projectionQuery = z.object({
  asOf: isoDate,
  until: isoDate.optional(),
  /**
   * Which simulations to add: "active" (default) for every active scenario,
   * "none" for what is real only, or scenario ids separated by commas.
   */
  scenarios: z.union([z.enum(['active', 'none']), z.string().regex(/^[0-9a-f-]{36}(,[0-9a-f-]{36})*$/, 'Scenario ids separated by commas')]).default('active'),
});

/** A period of dates, both included. */
export const dateRange = z.object({ from: isoDate, to: isoDate }).refine((r) => r.from <= r.to, 'from must not be after to');

/** A simulation that groups hypothetical plans. Creating it again by name returns it. */
export const createScenario = z.object({ name: z.string().min(1) });
export const debtReportQuery = z.object({ from: isoDate.optional(), to: isoDate.optional() });

/**
 * The budget from a month on: discretionary spending (not MSI, fixed charges, or
 * what others owe) and the month's total that calls for attention. Setting it
 * again for the same month changes it.
 */
export const setBudget = z.object({
  startsOn: month,
  discretionaryAtoms: positiveAtoms,
  alertAtoms: positiveAtoms,
});
/** Months to report, by the month statements close (and cash moves). */
export const budgetReportQuery = z.object({ from: month, to: month }).refine((q) => q.from <= q.to, 'from must not be after to');

export type CreateCardInput = z.input<typeof createCard>;
export type CreateCycleInput = z.input<typeof createCycle>;
export type ConfirmOccurrenceInput = z.input<typeof confirmOccurrence>;
export type SetBudgetInput = z.input<typeof setBudget>;
export type CreateScenarioInput = z.input<typeof createScenario>;
export type ConfirmOccurrence = z.output<typeof confirmOccurrence>;
export type CancelPurchaseInput = z.input<typeof cancelPurchase>;
export type CancelPurchase = z.output<typeof cancelPurchase>;
export type UpdateCardInput = z.input<typeof updateCard>;
export type EditTransactionInput = z.input<typeof editTransaction>;
export type CorrectTransactionInput = z.input<typeof correctTransaction>;
export type UpdateCycleInput = z.input<typeof updateCycle>;
export type PostTransactionInput = z.input<typeof postTransaction>;
export type CreateScheduleInput = z.input<typeof createSchedule>;
export type CreateSchedule = z.output<typeof createSchedule>;
export type PostTransaction = z.output<typeof postTransaction>;
