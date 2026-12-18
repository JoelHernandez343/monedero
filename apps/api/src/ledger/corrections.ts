import type { EditTransactionInput } from '@monedero/contract';
import type { Database } from '../db/client.ts';
import { isUniqueViolation } from '../db/writes.ts';
import { uuidv7 } from '../ids.ts';
import { LedgerError } from './errors.ts';
import { checkTransaction, findByIdempotencyKey, postTransaction, type PostTransactionInput } from './post-transaction.ts';
import { completeFinishedPlans } from './plan-status.ts';

// Correcting what was recorded. Money is never edited: a reversal mirrors the
// original on its own date, and the right version is recorded again. What only
// describes a transaction (description, note, merchant, a line's category, the
// statement a payment applies to) is edited in place and stamps edited_at.

async function findReversal(db: Database, workspaceId: string, originalId: string) {
  return db
    .selectFrom('financial_transaction')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('reversal_of_id', '=', originalId)
    .executeTakeFirst();
}

/**
 * Reverses a transaction: a mirror with every amount negated, on the same date,
 * in the same card cycles and categories, so every report nets to zero. What the
 * original paid (an MSI installment, a fixed charge) is pending again. Reversing
 * twice returns the first reversal.
 */
export async function reverseTransaction(db: Database, workspaceId: string, id: string, description?: string) {
  const original = await db
    .selectFrom('financial_transaction')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', id)
    .executeTakeFirst();
  if (!original) throw new LedgerError('UNKNOWN_TRANSACTION', `Unknown transaction ${id}`);
  if (original.reversal_of_id) {
    throw new LedgerError('CANNOT_REVERSE', 'This is a reversal; to undo it, record the original movement again');
  }
  const existing = await findReversal(db, workspaceId, id);
  if (existing) return { transactionId: existing.id, created: false };

  const entries = await db
    .selectFrom('ledger_entry')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('transaction_id', '=', id)
    .orderBy('line_no')
    .execute();

  const reversalId = uuidv7();
  const now = new Date();
  try {
    await db.transaction().execute(async (trx) => {
      await trx.insertInto('financial_transaction').values({
        id: reversalId,
        workspace_id: workspaceId,
        transaction_type: original.transaction_type,
        status: 'POSTED',
        reality: original.reality,
        scenario_id: original.scenario_id,
        occurred_at: now,
        effective_date: original.effective_date,
        description: description ?? `Reversal of: ${original.description}`,
        merchant_party_id: original.merchant_party_id,
        reversal_of_id: id,
        idempotency_key: `reversal:${id}`,
        posted_at: now,
      }).execute();
      await trx.insertInto('ledger_entry').values(entries.map((entry) => ({
        id: uuidv7(),
        workspace_id: workspaceId,
        transaction_id: reversalId,
        line_no: entry.line_no,
        ledger_account_id: entry.ledger_account_id,
        category_id: entry.category_id,
        card_cycle_id: entry.card_cycle_id,
        amount_atoms: -entry.amount_atoms,
        currency: entry.currency,
        effective_date: entry.effective_date,
        reality: entry.reality,
        scenario_id: entry.scenario_id,
        status: 'POSTED',
        memo: entry.memo,
        // A bank reference belongs to the original line only.
        external_ref: null,
      }))).execute();

      // What the original paid is pending again, and its plan with it. A new
      // attempt lets charge-due charge it again under a new idempotency key.
      const reopened = await trx
        .updateTable('schedule_occurrence')
        .set((eb) => ({ state: 'SCHEDULED', fulfilled_transaction_id: null, fulfilled_at: null, attempt: eb('attempt', '+', 1) }))
        .where('workspace_id', '=', workspaceId)
        .where('fulfilled_transaction_id', '=', id)
        .returning('schedule_id')
        .execute();
      if (reopened.length > 0) {
        await trx.updateTable('schedule')
          .set({ status: 'ACTIVE' })
          .where('workspace_id', '=', workspaceId)
          .where('id', 'in', reopened.map((o) => o.schedule_id))
          .where('status', '=', 'COMPLETED')
          .execute();
      }
    });
  } catch (error) {
    // A concurrent request reversed it first.
    if (isUniqueViolation(error)) {
      const winner = await findReversal(db, workspaceId, id);
      if (winner) return { transactionId: winner.id, created: false };
    }
    throw error;
  }
  return { transactionId: reversalId, created: true };
}

/**
 * Reverses a transaction and records its corrected version. The corrected version
 * is checked first, so a bad request leaves the original untouched. Not one
 * database transaction, but retry-safe: both steps are idempotent, so sending the
 * same request again finishes what a failure interrupted.
 */
export async function correctTransaction(db: Database, workspaceId: string, id: string, corrected: PostTransactionInput) {
  const alreadyPosted = await findByIdempotencyKey(db, workspaceId, corrected.idempotencyKey);
  if (!alreadyPosted) await checkTransaction(db, workspaceId, corrected, { replacing: id });
  const reversal = await reverseTransaction(db, workspaceId, id);
  const result = await postTransaction(db, workspaceId, corrected);
  return { reversalId: reversal.transactionId, ...result };
}

/** Edits what describes a transaction. Lines of a reversed transaction or a reversal keep their classification, so both stay mirrors. */
export async function editTransaction(db: Database, workspaceId: string, id: string, input: EditTransactionInput) {
  const header = await db
    .selectFrom('financial_transaction')
    .select(['id', 'transaction_type', 'reversal_of_id'])
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', id)
    .executeTakeFirst();
  if (!header) throw new LedgerError('UNKNOWN_TRANSACTION', `Unknown transaction ${id}`);
  const lines = input.lines ?? [];
  if (lines.length > 0 && (header.reversal_of_id || await findReversal(db, workspaceId, id))) {
    throw new LedgerError('INVALID_EDIT', 'This transaction is reversed or is a reversal; its lines can no longer change');
  }

  const entries = await db
    .selectFrom('ledger_entry as e')
    .innerJoin('ledger_account as a', 'a.id', 'e.ledger_account_id')
    .select(['e.id', 'e.line_no', 'e.category_id', 'e.external_ref', 'a.account_class', 'a.role', 'a.financial_account_id'])
    .where('e.workspace_id', '=', workspaceId)
    .where('e.transaction_id', '=', id)
    .execute();
  const changes = await Promise.all(lines.map(async (line) => {
    const entry = entries.find((e) => e.line_no === line.lineNo);
    if (!entry) throw new LedgerError('INVALID_EDIT', `The transaction has no line ${line.lineNo}`);
    if (line.categoryId !== undefined) {
      if (entry.account_class !== 'EXPENSE' && entry.category_id === null) {
        throw new LedgerError('INVALID_EDIT', `Line ${line.lineNo} has no category to change`);
      }
      const category = await db.selectFrom('category').select('id')
        .where('workspace_id', '=', workspaceId).where('id', '=', line.categoryId).executeTakeFirst();
      if (!category) throw new LedgerError('INVALID_EDIT', `Unknown category ${line.categoryId}`);
    }
    if (line.cardCycleId !== undefined) {
      if (header.transaction_type !== 'CARD_PAYMENT' || entry.role !== 'CARD_LIABILITY') {
        throw new LedgerError('INVALID_EDIT', 'Only the card line of a card payment can move to another statement');
      }
      const cycle = await db.selectFrom('card_cycle').select('id')
        .where('workspace_id', '=', workspaceId).where('id', '=', line.cardCycleId)
        .where('account_id', '=', entry.financial_account_id!).executeTakeFirst();
      if (!cycle) throw new LedgerError('INVALID_EDIT', 'That cycle is not a cycle of the paid card');
    }
    if (line.externalRef !== undefined && entry.external_ref !== null && entry.external_ref !== line.externalRef) {
      throw new LedgerError('INVALID_EDIT', `Line ${line.lineNo} already has an external reference; it can only be set once`);
    }
    return { entryId: entry.id, currentExternalRef: entry.external_ref, line };
  }));

  if (input.fulfillsOccurrenceId) {
    const paysSomething = await db.selectFrom('schedule_occurrence').select('id').where('workspace_id', '=', workspaceId).where('fulfilled_transaction_id', '=', id).executeTakeFirst();
    if (paysSomething) throw new LedgerError('INVALID_EDIT', 'This transaction already pays a scheduled occurrence');
    if (header.reversal_of_id) throw new LedgerError('INVALID_EDIT', 'A reversal pays nothing');
    if (await findReversal(db, workspaceId, id)) throw new LedgerError('INVALID_EDIT', 'A reversed transaction pays nothing');
    const simulated = await db.selectFrom('schedule_occurrence as o').innerJoin('schedule as s', 's.id', 'o.schedule_id')
      .select('s.scenario_id').where('o.workspace_id', '=', workspaceId).where('o.id', '=', input.fulfillsOccurrenceId).executeTakeFirst();
    if (simulated?.scenario_id) throw new LedgerError('INVALID_EDIT', 'A simulated charge is paid by nothing: accept its scenario first');
  }
  await db.transaction().execute(async (trx) => {
    await trx.updateTable('financial_transaction')
      .set({
        edited_at: new Date(),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
        ...(input.merchantPartyId !== undefined ? { merchant_party_id: input.merchantPartyId } : {}),
      })
      .where('workspace_id', '=', workspaceId)
      .where('id', '=', id)
      .execute();
    if (input.fulfillsOccurrenceId) {
      // Linking a payment made by hand to what it paid; it moves no money.
      const linked = await trx.updateTable('schedule_occurrence')
        .set({ state: 'FULFILLED', fulfilled_transaction_id: id, fulfilled_at: new Date() })
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', input.fulfillsOccurrenceId)
        .where('state', '=', 'SCHEDULED')
        .executeTakeFirst();
      if (linked.numUpdatedRows !== 1n) throw new LedgerError('OCCURRENCE_NOT_SCHEDULED', 'That occurrence is not pending');
    }
    for (const { entryId, currentExternalRef, line } of changes.filter(({ line }) =>
      line.categoryId !== undefined || line.cardCycleId !== undefined || line.externalRef !== undefined)) {
      const setExternalRef = line.externalRef !== undefined && currentExternalRef === null;
      if (line.categoryId === undefined && line.cardCycleId === undefined && !setExternalRef) continue;
      await trx.updateTable('ledger_entry')
        .set({
          ...(line.categoryId !== undefined ? { category_id: line.categoryId } : {}),
          ...(line.cardCycleId !== undefined ? { card_cycle_id: line.cardCycleId } : {}),
          ...(setExternalRef ? { external_ref: line.externalRef } : {}),
        })
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', entryId)
        .execute();
    }
  });
  if (input.fulfillsOccurrenceId) await completeFinishedPlans(db, workspaceId);
}
