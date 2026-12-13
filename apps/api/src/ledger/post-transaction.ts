import type { TransactionType } from '@monedero/contract';
import type { Database } from '../db/client.ts';
import { isUniqueViolation, retryOnConflict } from '../db/writes.ts';
import { uuidv7 } from '../ids.ts';
import { cycleFor } from './card-cycles.ts';
import { LedgerError } from './errors.ts';
import { completeFinishedPlans } from './plan-status.ts';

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

export { LedgerError, type LedgerErrorCode } from './errors.ts';

/** Sum of the entries; a balanced transaction (debits = credits) returns 0n. */
export function imbalance(entries: readonly Pick<EntryInput, 'amountAtoms'>[]): bigint {
  return entries.reduce((sum, entry) => sum + entry.amountAtoms, 0n);
}

const CURRENCY = 'MXN';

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

  return retryOnConflict(() => attemptPost(db, workspaceId, input));
}

async function attemptPost(
  db: Database,
  workspaceId: string,
  input: PostTransactionInput,
): Promise<PostTransactionResult> {
  const existing = await findByIdempotencyKey(db, workspaceId, input.idempotencyKey);
  if (existing) return { transactionId: existing, created: false };

  const accounts = await checkTransaction(db, workspaceId, input);

  // A charge or a refund to a card without a cycle goes to the cycle of its date.
  // Payments name their cycle: a payment made on the 10th usually pays the
  // previous cycle, not the one containing the 10th.
  const dated = (entry: EntryInput) => entry.amountAtoms < 0n || input.type === 'REFUND';
  const entries = await Promise.all(input.entries.map(async (entry) => {
    const account = accounts.get(entry.ledgerAccountId);
    if (entry.cardCycleId || account?.role !== 'CARD_LIABILITY' || !dated(entry) || !account.financial_account_id) return entry;
    return { ...entry, cardCycleId: await cycleFor(db, workspaceId, account.financial_account_id, input.effectiveDate) };
  }));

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
          entries.map((entry, index) => ({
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
    if (isUniqueViolation(error)) {
      // A concurrent request with the same key won the race.
      const winner = await findByIdempotencyKey(db, workspaceId, input.idempotencyKey);
      if (winner) return { transactionId: winner, created: false };
      if (await externalRefTaken(db, workspaceId, entries)) {
        throw new LedgerError('DUPLICATE_EXTERNAL_REF', 'A bank line with this external reference was already recorded');
      }
    }
    throw error;
  }

  // Paying the last installment completes its plan.
  if (input.fulfillsOccurrenceId) await completeFinishedPlans(db, workspaceId);
  return { transactionId, created: true };
}

type PostableAccount = { id: string; code: string; role: string; financial_account_id: string | null };

/**
 * Checks a transaction before anything is written: balance, postable accounts,
 * card cycles, and the occurrence it pays. `replacing` is the transaction a
 * correction reverses: the occurrence it pays counts as pending, since the
 * reversal reopens it. Returns the accounts by id.
 */
export async function checkTransaction(
  db: Database,
  workspaceId: string,
  input: PostTransactionInput,
  options: { replacing?: string } = {},
): Promise<Map<string, PostableAccount>> {
  const difference = imbalance(input.entries);
  if (difference !== 0n) {
    throw new LedgerError('UNBALANCED', `Entries must sum to zero; they sum to ${difference} atoms`);
  }
  const accounts = await postableAccounts(db, workspaceId, input.entries);
  await checkCycles(db, workspaceId, input, accounts);
  if (input.fulfillsOccurrenceId) await checkOccurrence(db, workspaceId, input.fulfillsOccurrenceId, options.replacing);
  return accounts;
}

async function postableAccounts(db: Database, workspaceId: string, entries: readonly EntryInput[]) {
  const accountIds = [...new Set(entries.map((entry) => entry.ledgerAccountId))];
  const rows = await db
    .selectFrom('ledger_account')
    .select(['id', 'code', 'role', 'financial_account_id', 'allows_direct_posting', 'active'])
    .where('workspace_id', '=', workspaceId)
    .where('id', 'in', accountIds)
    .execute();
  const accounts = new Map(rows.map((row) => [row.id, row]));
  for (const id of accountIds) {
    const account = accounts.get(id);
    if (!account) throw new LedgerError('UNKNOWN_ACCOUNT', `Unknown ledger account ${id}`);
    if (!account.allows_direct_posting || !account.active) {
      throw new LedgerError('ACCOUNT_NOT_POSTABLE', `Ledger account ${account.code} does not accept postings`);
    }
  }
  return accounts;
}

/**
 * A cycle belongs on a card's liability line, and to that card; a payment's card
 * line must name the cycle it pays.
 */
async function checkCycles(db: Database, workspaceId: string, input: PostTransactionInput, accounts: Map<string, PostableAccount>) {
  const cycleIds = [...new Set(input.entries.flatMap((entry) => (entry.cardCycleId ? [entry.cardCycleId] : [])))];
  const cycles = cycleIds.length === 0 ? [] : await db
    .selectFrom('card_cycle')
    .select(['id', 'account_id'])
    .where('workspace_id', '=', workspaceId)
    .where('id', 'in', cycleIds)
    .execute();
  const cardOfCycle = new Map(cycles.map((cycle) => [cycle.id, cycle.account_id]));

  for (const entry of input.entries) {
    const account = accounts.get(entry.ledgerAccountId);
    const isCardLine = account?.role === 'CARD_LIABILITY';
    if (!entry.cardCycleId) {
      if (isCardLine && input.type === 'CARD_PAYMENT') {
        throw new LedgerError('INVALID_CYCLE', `A card payment must name the cycle it pays (line to ${account.code})`);
      }
      continue;
    }
    if (!isCardLine) {
      throw new LedgerError('INVALID_CYCLE', `Only a card's liability line has a card cycle (line to ${account?.code ?? entry.ledgerAccountId})`);
    }
    const card = cardOfCycle.get(entry.cardCycleId);
    if (card === undefined) throw new LedgerError('INVALID_CYCLE', `Unknown card cycle ${entry.cardCycleId}`);
    if (card !== account.financial_account_id) {
      throw new LedgerError('INVALID_CYCLE', `Cycle ${entry.cardCycleId} is not a cycle of the card of ${account.code}`);
    }
  }
}

/** The occurrence must be pending, or paid by the transaction a correction replaces. */
async function checkOccurrence(db: Database, workspaceId: string, occurrenceId: string, replacing: string | undefined) {
  const occurrence = await db
    .selectFrom('schedule_occurrence as o')
    .innerJoin('schedule as s', 's.id', 'o.schedule_id')
    .select(['o.state', 'o.fulfilled_transaction_id', 's.scenario_id'])
    .where('o.workspace_id', '=', workspaceId)
    .where('o.id', '=', occurrenceId)
    .executeTakeFirst();
  if (occurrence?.scenario_id) throw new LedgerError('OCCURRENCE_NOT_SCHEDULED', `Occurrence ${occurrenceId} is simulated`);
  const pending = occurrence?.state === 'SCHEDULED'
    || (replacing !== undefined && occurrence?.fulfilled_transaction_id === replacing);
  if (!pending) throw new LedgerError('OCCURRENCE_NOT_SCHEDULED', `Occurrence ${occurrenceId} is not scheduled`);
}

export async function findByIdempotencyKey(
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

/** Whether one of the bank lines of these entries was already recorded on its account. */
async function externalRefTaken(db: Database, workspaceId: string, entries: readonly EntryInput[]): Promise<boolean> {
  const referenced = entries.flatMap((entry) => (entry.externalRef ? [{ account: entry.ledgerAccountId, ref: entry.externalRef }] : []));
  if (referenced.length === 0) return false;
  const taken = await db
    .selectFrom('ledger_entry')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where((eb) => eb.or(referenced.map(({ account, ref }) => eb.and([eb('ledger_account_id', '=', account), eb('external_ref', '=', ref)]))))
    .executeTakeFirst();
  return taken !== undefined;
}
