import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from './db/client.ts';
import { LedgerError, type LedgerErrorCode } from './ledger/post-transaction.ts';
import { catalogRoutes } from './routes/catalog.ts';
import { reportRoutes } from './routes/reports.ts';
import { scheduleRoutes } from './routes/schedules.ts';
import { transactionRoutes } from './routes/transactions.ts';

const ERROR_STATUS: Record<LedgerErrorCode, 404 | 409 | 422> = {
  UNBALANCED: 422,
  UNKNOWN_ACCOUNT: 422,
  ACCOUNT_NOT_POSTABLE: 422,
  DUPLICATE_EXTERNAL_REF: 409,
  OCCURRENCE_NOT_SCHEDULED: 409,
  INVALID_SCHEDULE: 422,
  CARD_CYCLE_UNKNOWN: 422,
  INVALID_CYCLE: 422,
  UNKNOWN_CYCLE: 404,
  UNKNOWN_TRANSACTION: 404,
  CANNOT_REVERSE: 409,
  INVALID_EDIT: 422,
  UNKNOWN_SCHEDULE: 404,
  UNKNOWN_OCCURRENCE: 404,
};

export function createApp(db: Database, workspaceId: string): Hono {
  const app = new Hono();

  app.onError((error, c) => {
    if (error instanceof LedgerError) {
      return c.json({ error: error.code, message: error.message }, ERROR_STATUS[error.code]);
    }
    console.error(error);
    return c.json({ error: 'INTERNAL', message: 'Unexpected error' }, 500);
  });

  app.get('/health', async (c) => {
    await sql`select 1`.execute(db);
    return c.json({ status: 'ok' });
  });

  app.route('/', catalogRoutes(db, workspaceId));
  app.route('/', transactionRoutes(db, workspaceId));
  app.route('/', scheduleRoutes(db, workspaceId));
  app.route('/', reportRoutes(db, workspaceId));

  return app;
}
