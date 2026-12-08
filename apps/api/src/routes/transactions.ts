import { zValidator } from '@hono/zod-validator';
import { requests, type responses } from '@monedero/contract';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../db/client.ts';
import { type Body, money } from '../http.ts';
import { postTransaction } from '../ledger/post-transaction.ts';

export function transactionRoutes(db: Database, workspaceId: string): Hono {
  const app = new Hono();

  app.post('/transactions', zValidator('json', requests.postTransaction), async (c) => {
    const result = await postTransaction(db, workspaceId, c.req.valid('json'));
    return c.json(result satisfies Body<typeof responses.transactionPosted>, result.created ? 201 : 200);
  });

  // Newest first; `amount_atoms` is the sum of the debit lines (the size of the movement).
  app.get('/transactions', zValidator('query', requests.listTransactions), async (c) => {
    const { from, to, limit, offset, type } = c.req.valid('query');
    let query = db
      .selectFrom('financial_transaction as t')
      .innerJoin('ledger_entry as e', 'e.transaction_id', 't.id')
      .select((eb) => [
        't.id', 't.transaction_type', 't.effective_date', 't.description', 't.idempotency_key',
        sql<bigint>`sum(greatest(${eb.ref('e.amount_atoms')}, 0))::bigint`.as('amount_atoms'),
      ])
      .where('t.workspace_id', '=', workspaceId)
      .groupBy(['t.id', 't.transaction_type', 't.effective_date', 't.description', 't.idempotency_key'])
      .orderBy('t.effective_date', 'desc')
      .orderBy('t.id', 'desc')
      .limit(limit)
      .offset(offset);
    if (from) query = query.where('t.effective_date', '>=', from);
    if (to) query = query.where('t.effective_date', '<=', to);
    if (type) query = query.where('t.transaction_type', '=', type);
    const rows = await query.execute();
    return c.json(rows.map((row) => ({ ...row, amount_atoms: money(row.amount_atoms) })) satisfies Body<typeof responses.transactionSummary>[]);
  });

  app.get('/transactions/:id', async (c) => {
    const id = c.req.param('id');
    const header = await db
      .selectFrom('financial_transaction')
      .selectAll()
      .where('workspace_id', '=', workspaceId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!header) return c.json({ error: 'NOT_FOUND' }, 404);

    const entries = await db
      .selectFrom('ledger_entry as e')
      .innerJoin('ledger_account as a', 'a.id', 'e.ledger_account_id')
      .select([
        'e.line_no', 'e.ledger_account_id', 'a.code as ledger_account_code',
        'e.category_id', 'e.card_cycle_id', 'e.amount_atoms', 'e.memo', 'e.external_ref',
      ])
      .where('e.transaction_id', '=', id)
      .orderBy('e.line_no')
      .execute();

    return c.json({
      ...header,
      occurred_at: header.occurred_at.toISOString(),
      created_at: header.created_at.toISOString(),
      posted_at: header.posted_at?.toISOString() ?? null,
      entries: entries.map((entry) => ({ ...entry, amount_atoms: money(entry.amount_atoms) })),
    } satisfies Body<typeof responses.transactionDetail>);
  });

  return app;
}
