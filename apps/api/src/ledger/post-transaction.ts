import type { Database } from '../db/client.ts';
import { uuidv7 } from '../ids.ts';

export const TRANSACTION_TYPES = [
  'PURCHASE', 'INCOME', 'YIELD', 'CARD_PAYMENT', 'REIMBURSEMENT',
  'CASH_EXPENSE', 'ENVELOPE_TRANSFER', 'REFUND', 'CORRECTION',
  'REWARD_REDEMPTION', 'OPENING_BALANCE', 'OBLIGATION_RECOGNITION',
] as const;

export type TransactionType = (typeof TRANSACTION_TYPES)[number];

export interface EntryInput {
  ledgerAccountId: string;
  /** Debit positive, credit negative. */
  amountAtoms: bigint;
  categoryId?: string | undefined;
  cardCycleId?: string | undefined;
  memo?: string | undefined;
  externalRef?: string | undefined;
}

export interface PostTransactionInput {
  type: TransactionType;
  effectiveDate: string;
  occurredAt?: Date | undefined;
  description: string;
  merchantPartyId?: string | undefined;
  note?: string | undefined;
  idempotencyKey: string;
  entries: EntryInput[];
  /** Marks this scheduled occurrence (an MSI installment, a fixed charge) as fulfilled. */
  fulfillsOccurrenceId?: string | undefined;
}

export interface PostTransactionResult {
  transactionId: string;
  /** False when the idempotency key was already used: nothing new was written. */
  created: boolean;
}

export type LedgerErrorCode =
  | 'UNBALANCED'
  | 'UNKNOWN_ACCOUNT'
  | 'ACCOUNT_NOT_POSTABLE'
  | 'DUPLICATE_EXTERNAL_REF'
  | 'OCCURRENCE_NOT_SCHEDULED'
  | 'INVALID_SCHEDULE';

export class LedgerError extends Error {
  readonly code: LedgerErrorCode;

  constructor(code: LedgerErrorCode, message: string) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}

/** Sum of the entries; a balanced transaction (debits = credits) returns 0n. */
export function imbalance(entries: readonly Pick<EntryInput, 'amountAtoms'>[]): bigint {
  return entries.reduce((sum, entry) => sum + entry.amountAtoms, 0n);
}

const CURRENCY = 'MXN';
const MAX_ATTEMPTS = 3;

/**
 * Posts a balanced transaction with its entries in one database transaction.
 * Replaces the triggers DSQL does not have: balance, posting permission, and
 * idempotency are checked here.
 */
export async function postTransaction(
  db: Database,
  workspaceId: string,
  input: PostTransactionInput,
): Promise<PostTransactionResult> {
  const difference = imbalance(input.entries);
  if (difference !== 0n) {
    throw new LedgerError('UNBALANCED', `Entries must sum to zero; they sum to ${difference} atoms`);
  }

  for (let attempt = 1; ; attempt++) {
    try {
      return await attemptPost(db, workspaceId, input);
    } catch (error) {
      // DSQL reports optimistic-concurrency conflicts as serialization failures.
      if (pgCode(error) === '40001' && attempt < MAX_ATTEMPTS) continue;
      throw error;
    }
  }
}

async function attemptPost(
  db: Database,
  workspaceId: string,
  input: PostTransactionInput,
): Promise<PostTransactionResult> {
  const existing = await findByIdempotencyKey(db, workspaceId, input.idempotencyKey);
  if (existing) return { transactionId: existing, created: false };

  const accountIds = [...new Set(input.entries.map((entry) => entry.ledgerAccountId))];
  const accounts = await db
    .selectFrom('ledger_account')
    .select(['id', 'code', 'allows_direct_posting', 'active'])
    .where('workspace_id', '=', workspaceId)
    .where('id', 'in', accountIds)
    .execute();
  for (const id of accountIds) {
    const account = accounts.find((row) => row.id === id);
    if (!account) throw new LedgerError('UNKNOWN_ACCOUNT', `Unknown ledger account ${id}`);
    if (!account.allows_direct_posting || !account.active) {
      throw new LedgerError('ACCOUNT_NOT_POSTABLE', `Ledger account ${account.code} does not accept postings`);
    }
  }

  const transactionId = uuidv7();
  const postedAt = new Date();
  try {
    await db.transaction().execute(async (trx) => {
      await trx
        .insertInto('financial_transaction')
        .values({
          id: transactionId,
          workspace_id: workspaceId,
          transaction_type: input.type,
          status: 'POSTED',
          reality: 'ACTUAL',
          occurred_at: input.occurredAt ?? postedAt,
          effective_date: input.effectiveDate,
          description: input.description,
          merchant_party_id: input.merchantPartyId ?? null,
          note: input.note ?? null,
          idempotency_key: input.idempotencyKey,
          posted_at: postedAt,
        })
        .execute();

      await trx
        .insertInto('ledger_entry')
        .values(
          input.entries.map((entry, index) => ({
            id: uuidv7(),
            workspace_id: workspaceId,
            transaction_id: transactionId,
            line_no: index + 1,
            ledger_account_id: entry.ledgerAccountId,
            category_id: entry.categoryId ?? null,
            card_cycle_id: entry.cardCycleId ?? null,
            amount_atoms: entry.amountAtoms,
            currency: CURRENCY,
            effective_date: input.effectiveDate,
            reality: 'ACTUAL',
            status: 'POSTED',
            memo: entry.memo ?? null,
            external_ref: entry.externalRef ?? null,
          })),
        )
        .execute();

      if (input.fulfillsOccurrenceId) {
        // Conditional update instead of a lock: a concurrent duplicate updates
        // zero rows (or conflicts in DSQL) and the whole transaction rolls back.
        const result = await trx
          .updateTable('schedule_occurrence')
          .set({ state: 'FULFILLED', fulfilled_transaction_id: transactionId, fulfilled_at: postedAt })
          .where('workspace_id', '=', workspaceId)
          .where('id', '=', input.fulfillsOccurrenceId)
          .where('state', '=', 'SCHEDULED')
          .executeTakeFirst();
        if (result.numUpdatedRows !== 1n) {
          throw new LedgerError('OCCURRENCE_NOT_SCHEDULED', `Occurrence ${input.fulfillsOccurrenceId} is not scheduled`);
        }
      }
    });
  } catch (error) {
    if (pgCode(error) === '23505') {
      const constraint = (error as { constraint?: string }).constraint ?? '';
      if (constraint.includes('idempotency_key')) {
        // A concurrent request with the same key won the race.
        const winner = await findByIdempotencyKey(db, workspaceId, input.idempotencyKey);
        if (winner) return { transactionId: winner, created: false };
      }
      if (constraint.includes('external_ref')) {
        throw new LedgerError('DUPLICATE_EXTERNAL_REF', 'A bank line with this external reference was already recorded');
      }
    }
    throw error;
  }

  return { transactionId, created: true };
}

async function findByIdempotencyKey(
  db: Database,
  workspaceId: string,
  idempotencyKey: string,
): Promise<string | undefined> {
  const row = await db
    .selectFrom('financial_transaction')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('idempotency_key', '=', idempotencyKey)
    .executeTakeFirst();
  return row?.id;
}

function pgCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined;
}
