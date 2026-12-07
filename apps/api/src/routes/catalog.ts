import { zValidator } from '@hono/zod-validator';
import { Hono } from 'hono';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/client.ts';
import { isoDate, money, positiveAtoms, slug } from '../http.ts';
import { uuidv7 } from '../ids.ts';

const createCardSchema = z.object({
  name: z.string().min(1),
  type: z.literal('CREDIT_CARD'),
  creditLimitAtoms: positiveAtoms.optional(),
  closingDay: z.number().int().min(1).max(31).optional(),
  paymentWindowDays: z.number().int().min(0).optional(),
  aliases: z.array(z.object({ alias: z.string().min(1), sourceSystem: z.string().min(1) })).default([]),
});

const createCycleSchema = z.object({
  accountId: z.uuid(),
  startsOn: isoDate,
  closesOn: isoDate,
  dueOn: isoDate,
});

/** Accounts, ledger accounts, categories, and card cycles. */
export function catalogRoutes(db: Database, workspaceId: string): Hono {
  const app = new Hono();

  app.get('/ledger-accounts', async (c) => {
    const rows = await db
      .selectFrom('ledger_account')
      .select(['id', 'code', 'display_name', 'account_class', 'role', 'normal_balance', 'allows_direct_posting', 'financial_account_id'])
      .where('workspace_id', '=', workspaceId)
      .orderBy('code')
      .execute();
    return c.json(rows);
  });

  app.get('/parties', async (c) => {
    const rows = await db
      .selectFrom('party')
      .select(['id', 'kind', 'display_name'])
      .where('workspace_id', '=', workspaceId)
      .orderBy('display_name')
      .execute();
    return c.json(rows);
  });

  app.get('/categories', async (c) => {
    const rows = await db
      .selectFrom('category')
      .select(['id', 'parent_id', 'code', 'display_name'])
      .where('workspace_id', '=', workspaceId)
      .orderBy('code')
      .execute();
    return c.json(rows);
  });

  app.get('/accounts', async (c) => {
    const accounts = await db
      .selectFrom('financial_account as f')
      .leftJoin('ledger_account as l', (join) =>
        join.onRef('l.financial_account_id', '=', 'f.id').on('l.allows_direct_posting', '=', true))
      .select([
        'f.id', 'f.stable_name', 'f.account_type', 'f.status', 'f.credit_limit_atoms', 'f.closing_day',
        'f.payment_window_days', 'l.id as ledger_account_id', 'l.code as ledger_account_code', 'l.role',
      ])
      .where('f.workspace_id', '=', workspaceId)
      .orderBy('f.stable_name')
      .orderBy('l.code')
      .execute();
    return c.json(accounts.map((row) => ({ ...row, credit_limit_atoms: row.credit_limit_atoms?.toString() ?? null })));
  });

  // Creates a credit card and its liability ledger account. Idempotent by name.
  app.post('/accounts', zValidator('json', createCardSchema), async (c) => {
    const input = c.req.valid('json');
    const existing = await findCard(db, workspaceId, input.name);
    if (existing) return c.json({ ...existing, created: false }, 200);

    const owner = await db
      .selectFrom('party')
      .select('id')
      .where('workspace_id', '=', workspaceId)
      .where('kind', '=', 'SELF')
      .executeTakeFirstOrThrow();

    const financialAccountId = uuidv7();
    const ledgerAccountId = uuidv7();
    await db.transaction().execute(async (trx) => {
      await trx.insertInto('financial_account').values({
        id: financialAccountId,
        workspace_id: workspaceId,
        owner_party_id: owner.id,
        account_type: 'CREDIT_CARD',
        stable_name: input.name,
        currency: 'MXN',
        status: 'ACTIVE',
        credit_limit_atoms: input.creditLimitAtoms ?? null,
        closing_day: input.closingDay ?? null,
        payment_window_days: input.paymentWindowDays ?? null,
      }).execute();
      await trx.insertInto('ledger_account').values({
        id: ledgerAccountId,
        workspace_id: workspaceId,
        financial_account_id: financialAccountId,
        code: `liability:card:${slug(input.name)}`,
        account_class: 'LIABILITY',
        role: 'CARD_LIABILITY',
        normal_balance: 'CREDIT',
      }).execute();
      if (input.aliases.length > 0) {
        await trx.insertInto('account_alias')
          .values(input.aliases.map((a) => ({
            workspace_id: workspaceId, account_id: financialAccountId, alias: a.alias, source_system: a.sourceSystem,
          })))
          .execute();
      }
    });
    return c.json({ financialAccountId, ledgerAccountId, created: true }, 201);
  });

  // Creates a card cycle. Idempotent by card and closing date.
  app.post('/card-cycles', zValidator('json', createCycleSchema), async (c) => {
    const input = c.req.valid('json');
    const inserted = await db
      .insertInto('card_cycle')
      .values({
        id: uuidv7(),
        workspace_id: workspaceId,
        account_id: input.accountId,
        starts_on: input.startsOn,
        ends_on: input.closesOn,
        closes_on: input.closesOn,
        due_on: input.dueOn,
      })
      .onConflict((oc) => oc.columns(['account_id', 'closes_on']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (inserted) return c.json({ cycleId: inserted.id, created: true }, 201);

    const existing = await db
      .selectFrom('card_cycle')
      .select('id')
      .where('workspace_id', '=', workspaceId)
      .where('account_id', '=', input.accountId)
      .where('closes_on', '=', input.closesOn)
      .executeTakeFirstOrThrow();
    return c.json({ cycleId: existing.id, created: false }, 200);
  });

  // Use case 1: what is pending on each billing cycle of a card.
  app.get('/cards/:accountId/cycles', async (c) => {
    const rows = await db
      .selectFrom('card_cycle as c')
      .leftJoin('ledger_entry as e', (join) =>
        join
          .onRef('e.card_cycle_id', '=', 'c.id')
          .on('e.status', '=', 'POSTED')
          .on('e.reality', '=', 'ACTUAL'))
      .select((eb) => [
        'c.id', 'c.starts_on', 'c.closes_on', 'c.due_on',
        // sum(bigint) is numeric in PostgreSQL; cast back to bigint atoms.
        sql<bigint>`coalesce(sum(${eb.ref('e.amount_atoms')}), 0)::bigint`.as('net_atoms'),
      ])
      .where('c.workspace_id', '=', workspaceId)
      .where('c.account_id', '=', c.req.param('accountId'))
      .groupBy(['c.id', 'c.starts_on', 'c.closes_on', 'c.due_on'])
      .orderBy('c.closes_on')
      .execute();
    // Purchases are credits (negative) and payments debits (positive) on the card.
    return c.json(rows.map(({ net_atoms, ...cycle }) => ({ ...cycle, pending_atoms: money(-net_atoms) })));
  });

  return app;
}

async function findCard(db: Database, workspaceId: string, name: string) {
  const row = await db
    .selectFrom('financial_account as f')
    .innerJoin('ledger_account as l', 'l.financial_account_id', 'f.id')
    .select(['f.id as financialAccountId', 'l.id as ledgerAccountId'])
    .where('f.workspace_id', '=', workspaceId)
    .where('f.stable_name', '=', name)
    .where('l.role', '=', 'CARD_LIABILITY')
    .executeTakeFirst();
  return row;
}
