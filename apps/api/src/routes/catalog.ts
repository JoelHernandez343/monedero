import { requests, type responses } from '@monedero/contract';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../db/client.ts';
import { todayIn } from '../dates.ts';
import { workspaceTimeZone } from '../workspace.ts';
import { type Body, money, slug, validator } from '../http.ts';
import { isUniqueViolation, retryOnConflict } from '../db/writes.ts';
import { uuidv7 } from '../ids.ts';
import { createCycle, updateCycle } from '../ledger/card-cycles.ts';
import { LedgerError } from '../ledger/errors.ts';

/** Accounts, ledger accounts, categories, and card cycles. */
export function catalogRoutes(db: Database, workspaceId: string): Hono {
  const app = new Hono();

  app.get('/ledger-accounts', async (c) => {
    const rows = await db
      .selectFrom('ledger_account')
      .select(['id', 'code', 'display_name', 'account_class', 'role', 'normal_balance', 'allows_direct_posting', 'financial_account_id', 'party_id'])
      .where('workspace_id', '=', workspaceId)
      .orderBy('code')
      .execute();
    return c.json(rows satisfies Body<typeof responses.ledgerAccount>[]);
  });

  app.get('/parties', async (c) => {
    const rows = await db
      .selectFrom('party')
      .select(['id', 'kind', 'display_name'])
      .where('workspace_id', '=', workspaceId)
      .orderBy('display_name')
      .execute();
    return c.json(rows satisfies Body<typeof responses.party>[]);
  });

  app.get('/categories', async (c) => {
    const rows = await db
      .selectFrom('category')
      .select(['id', 'parent_id', 'code', 'display_name'])
      .where('workspace_id', '=', workspaceId)
      .orderBy('code')
      .execute();
    return c.json(rows satisfies Body<typeof responses.category>[]);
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
    return c.json(accounts.map((row) => ({ ...row, credit_limit_atoms: row.credit_limit_atoms?.toString() ?? null })) satisfies Body<typeof responses.account>[]);
  });

  // Creates a credit card and its liability ledger account. Idempotent by name.
  app.post('/accounts', validator('json', requests.createCard), async (c) => retryOnConflict(async () => {
    const input = c.req.valid('json');
    const existing = await findCard(db, workspaceId, input.name, input.aliases);
    if (existing) return c.json({ ...existing, created: false } satisfies Body<typeof responses.cardCreated>, 200);

    const owner = await db
      .selectFrom('party')
      .select('id')
      .where('workspace_id', '=', workspaceId)
      .where('kind', '=', 'SELF')
      .executeTakeFirstOrThrow();

    const financialAccountId = uuidv7();
    const ledgerAccountId = uuidv7();
    try {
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
    } catch (error) {
      // A concurrent request created the same card first.
      const winner = isUniqueViolation(error) ? await findCard(db, workspaceId, input.name, input.aliases) : undefined;
      if (winner) return c.json({ ...winner, created: false } satisfies Body<typeof responses.cardCreated>, 200);
      throw error;
    }
    return c.json({ financialAccountId, ledgerAccountId, created: true } satisfies Body<typeof responses.cardCreated>, 201);
  }));

  // Creates a card cycle. Idempotent by card and closing date.
  app.post('/card-cycles', validator('json', requests.createCycle), async (c) => retryOnConflict(async () => {
    const result = await createCycle(db, workspaceId, c.req.valid('json'));
    return c.json(result satisfies Body<typeof responses.cycleCreated>, result.created ? 201 : 200);
  }));

  app.get('/accounts/:id', validator('param', requests.idParam), async (c) => {
    const card = await cardDetail(db, workspaceId, c.req.valid('param').id);
    return card ? c.json(card satisfies Body<typeof responses.card>) : c.json({ error: 'NOT_FOUND', message: 'Unknown card' }, 404);
  });

  // Changes a card's terms, name, status, or aliases. Closing day and payment
  // window only shape the cycles created from now on; existing cycles keep theirs.
  app.patch('/accounts/:id', validator('param', requests.idParam), validator('json', requests.updateCard), async (c) => retryOnConflict(async () => {
    const id = c.req.valid('param').id;
    const input = c.req.valid('json');
    const current = await cardDetail(db, workspaceId, id);
    if (!current) return c.json({ error: 'NOT_FOUND', message: 'Unknown card' }, 404);
    await db.transaction().execute(async (trx) => {
      const changes = {
        ...(input.name !== undefined ? { stable_name: input.name } : {}),
        ...(input.creditLimitAtoms !== undefined ? { credit_limit_atoms: input.creditLimitAtoms } : {}),
        ...(input.closingDay !== undefined ? { closing_day: input.closingDay } : {}),
        ...(input.paymentWindowDays !== undefined ? { payment_window_days: input.paymentWindowDays } : {}),
        ...(input.status !== undefined && input.status !== current.status
          ? { status: input.status, closed_on: input.status === 'CLOSED' ? todayIn(await workspaceTimeZone(db, workspaceId)) : null }
          : {}),
      };
      if (Object.keys(changes).length > 0) {
        await trx.updateTable('financial_account').set(changes).where('workspace_id', '=', workspaceId).where('id', '=', id).execute();
      }
      for (const a of input.removeAliases) {
        await trx.deleteFrom('account_alias')
          .where('workspace_id', '=', workspaceId).where('account_id', '=', id).where('alias', '=', a.alias).where('source_system', '=', a.sourceSystem).execute();
      }
      if (input.addAliases.length > 0) {
        const taken = await trx.selectFrom('account_alias').select(['alias', 'source_system'])
          .where('workspace_id', '=', workspaceId)
          .where('account_id', '<>', id)
          .where((eb) => eb.or(input.addAliases.map((a) => eb.and([eb('alias', '=', a.alias), eb('source_system', '=', a.sourceSystem)]))))
          .executeTakeFirst();
        if (taken) throw new LedgerError('DUPLICATE_ALIAS', `Another card already goes by "${taken.alias}" in ${taken.source_system}`);
        await trx.insertInto('account_alias')
          .values(input.addAliases.map((a) => ({ workspace_id: workspaceId, account_id: id, alias: a.alias, source_system: a.sourceSystem })))
          .onConflict((oc) => oc.doNothing())
          .execute();
      }
    });
    return c.json((await cardDetail(db, workspaceId, id))! satisfies Body<typeof responses.card>);
  }));

  // New dates for a cycle, e.g. once the statement shows the real closing date.
  app.patch('/card-cycles/:id', validator('param', requests.idParam), validator('json', requests.updateCycle), async (c) => retryOnConflict(async () => {
    const updated = await updateCycle(db, workspaceId, c.req.valid('param').id, c.req.valid('json'));
    return c.json(updated satisfies Body<typeof responses.cycleUpdated>);
  }));

  // Use case 1: what is pending on each billing cycle of a card.
  app.get('/cards/:accountId/cycles', validator('param', requests.cardParam), async (c) => {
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
      .where('c.account_id', '=', c.req.valid('param').accountId)
      .groupBy(['c.id', 'c.starts_on', 'c.closes_on', 'c.due_on'])
      .orderBy('c.closes_on')
      .execute();
    // Purchases are credits (negative) and payments debits (positive) on the card.
    return c.json(rows.map(({ net_atoms, ...cycle }) => ({ ...cycle, pending_atoms: money(-net_atoms) })) satisfies Body<typeof responses.cardCycle>[]);
  });

  return app;
}

/** An existing card: by one of its aliases first (so a renamed card is still found), then by name. */
async function findCard(db: Database, workspaceId: string, name: string, aliases: { alias: string; sourceSystem: string }[] = []) {
  const byAlias = aliases.length === 0 ? undefined : await db
    .selectFrom('account_alias as x')
    .innerJoin('ledger_account as l', 'l.financial_account_id', 'x.account_id')
    .select(['x.account_id as financialAccountId', 'l.id as ledgerAccountId'])
    .where('x.workspace_id', '=', workspaceId)
    .where('l.role', '=', 'CARD_LIABILITY')
    .where((eb) => eb.or(aliases.map((a) => eb.and([eb('x.alias', '=', a.alias), eb('x.source_system', '=', a.sourceSystem)]))))
    .executeTakeFirst();
  if (byAlias) return byAlias;
  return db
    .selectFrom('financial_account as f')
    .innerJoin('ledger_account as l', 'l.financial_account_id', 'f.id')
    .select(['f.id as financialAccountId', 'l.id as ledgerAccountId'])
    .where('f.workspace_id', '=', workspaceId)
    .where('f.stable_name', '=', name)
    .where('l.role', '=', 'CARD_LIABILITY')
    .executeTakeFirst();
}

async function cardDetail(db: Database, workspaceId: string, id: string) {
  const card = await db
    .selectFrom('financial_account')
    .select(['id', 'stable_name', 'status', 'credit_limit_atoms', 'closing_day', 'payment_window_days', 'closed_on'])
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', id)
    .where('account_type', '=', 'CREDIT_CARD')
    .executeTakeFirst();
  if (!card) return undefined;
  const aliases = await db
    .selectFrom('account_alias')
    .select(['alias', 'source_system'])
    .where('workspace_id', '=', workspaceId)
    .where('account_id', '=', id)
    .orderBy('alias')
    .execute();
  return { ...card, credit_limit_atoms: card.credit_limit_atoms?.toString() ?? null, aliases };
}
