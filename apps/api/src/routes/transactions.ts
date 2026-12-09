import { requests, type responses } from '@monedero/contract';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../db/client.ts';
import { retryOnConflict } from '../db/writes.ts';
import { type Body, money, validator } from '../http.ts';
import { correctTransaction, editTransaction, reverseTransaction } from '../ledger/corrections.ts';
import { postTransaction } from '../ledger/post-transaction.ts';

export function transactionRoutes(db: Database, workspaceId: string): Hono {
  const app = new Hono();

  app.post('/transactions', validator('json', requests.postTransaction), async (c) => {
    const result = await postTransaction(db, workspaceId, c.req.valid('json'));
    return c.json(result satisfies Body<typeof responses.transactionPosted>, result.created ? 201 : 200);
  });

  // Newest first; `amount_atoms` is the sum of the debit lines (the size of the movement).
  app.get('/transactions', validator('query', requests.listTransactions), async (c) => {
    const { from, to, limit, offset, type, includeReversed } = c.req.valid('query');
    let query = db
      .selectFrom('financial_transaction as t')
      .innerJoin('ledger_entry as e', 'e.transaction_id', 't.id')
      .leftJoin('financial_transaction as r', 'r.reversal_of_id', 't.id')
      .select((eb) => [
        't.id', 't.transaction_type', 't.effective_date', 't.description', 't.idempotency_key', 't.reversal_of_id',
        'r.id as reversed_by_id',
        sql<bigint>`sum(greatest(${eb.ref('e.amount_atoms')}, 0))::bigint`.as('amount_atoms'),
      ])
      .where('t.workspace_id', '=', workspaceId)
      .groupBy(['t.id', 't.transaction_type', 't.effective_date', 't.description', 't.idempotency_key', 't.reversal_of_id', 'r.id'])
      .orderBy('t.effective_date', 'desc')
      .orderBy('t.id', 'desc')
      .limit(limit)
      .offset(offset);
    if (from) query = query.where('t.effective_date', '>=', from);
    if (to) query = query.where('t.effective_date', '<=', to);
    if (type) query = query.where('t.transaction_type', '=', type);
    // A reversed transaction and its reversal cancel out: hidden unless asked for.
    if (!includeReversed) query = query.where('t.reversal_of_id', 'is', null).where('r.id', 'is', null);
    const rows = await query.execute();
    return c.json(rows.map((row) => ({ ...row, amount_atoms: money(row.amount_atoms) })) satisfies Body<typeof responses.transactionSummary>[]);
  });

  app.get('/transactions/:id', validator('param', requests.idParam), async (c) => {
    const detail = await transactionDetail(db, workspaceId, c.req.valid('param').id);
    return detail ? c.json(detail satisfies Body<typeof responses.transactionDetail>) : c.json({ error: 'NOT_FOUND' }, 404);
  });

  // A mirror of the transaction on its own date; what it paid is pending again.
  app.post('/transactions/:id/reverse', validator('param', requests.idParam), validator('json', requests.reverseTransaction), async (c) => retryOnConflict(async () => {
    const result = await reverseTransaction(db, workspaceId, c.req.valid('param').id, c.req.valid('json').description);
    return c.json(result satisfies Body<typeof responses.transactionPosted>, result.created ? 201 : 200);
  }));

  // Description, note, merchant, a line's category, or the statement a payment applies to.
  app.patch('/transactions/:id', validator('param', requests.idParam), validator('json', requests.editTransaction), async (c) => retryOnConflict(async () => {
    await editTransaction(db, workspaceId, c.req.valid('param').id, c.req.valid('json'));
    return c.json((await transactionDetail(db, workspaceId, c.req.valid('param').id))! satisfies Body<typeof responses.transactionDetail>);
  }));

  // Reverses the transaction, then records its corrected version (checked first).
  app.post('/transactions/:id/correct', validator('param', requests.idParam), validator('json', requests.correctTransaction), async (c) => retryOnConflict(async () => {
    const result = await correctTransaction(db, workspaceId, c.req.valid('param').id, c.req.valid('json').transaction);
    return c.json(result satisfies Body<typeof responses.transactionCorrected>, result.created ? 201 : 200);
  }));

  return app;
}

/** A transaction with its lines, what reversed it, and what it paid. */
async function transactionDetail(db: Database, workspaceId: string, id: string) {
  const header = await db
    .selectFrom('financial_transaction')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', id)
    .executeTakeFirst();
  if (!header) return undefined;

  const entries = await db
    .selectFrom('ledger_entry as e')
    .innerJoin('ledger_account as a', 'a.id', 'e.ledger_account_id')
    .select([
      'e.line_no', 'e.ledger_account_id', 'a.code as ledger_account_code',
      'e.category_id', 'e.card_cycle_id', 'e.amount_atoms', 'e.memo', 'e.external_ref',
    ])
    .where('e.workspace_id', '=', workspaceId)
    .where('e.transaction_id', '=', id)
    .orderBy('e.line_no')
    .execute();

  const [reversal, occurrence] = await Promise.all([
    db.selectFrom('financial_transaction').select('id').where('workspace_id', '=', workspaceId).where('reversal_of_id', '=', id).executeTakeFirst(),
    db.selectFrom('schedule_occurrence').select('id').where('workspace_id', '=', workspaceId).where('fulfilled_transaction_id', '=', id).executeTakeFirst(),
  ]);
  return {
    ...header,
    reversed_by_id: reversal?.id ?? null,
    fulfills_occurrence_id: occurrence?.id ?? null,
    occurred_at: header.occurred_at.toISOString(),
    created_at: header.created_at.toISOString(),
    posted_at: header.posted_at?.toISOString() ?? null,
    edited_at: header.edited_at?.toISOString() ?? null,
    entries: entries.map((entry) => ({ ...entry, amount_atoms: money(entry.amount_atoms) })),
  };
}
