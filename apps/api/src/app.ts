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
  DUPLICATE_ALIAS: 409,
  UNKNOWN_SCENARIO: 404,
  INVALID_SCENARIO: 422,
};

/**
 * A database rule the API did not check first is still the client's mistake, not
 * a server failure: unique, reference, and check violations, and malformed values.
 */
const DATABASE_ERRORS: Record<string, { status: 400 | 409 | 422; error: string; message: string }> = {
  '23505': { status: 409, error: 'CONFLICT', message: 'It conflicts with something already recorded' },
  '23503': { status: 422, error: 'UNKNOWN_REFERENCE', message: 'It refers to something that does not exist' },
  '23514': { status: 422, error: 'INVALID', message: 'It breaks a rule of the ledger' },
  '23502': { status: 422, error: 'INVALID', message: 'A required value is missing' },
  '22P02': { status: 400, error: 'INVALID_REQUEST', message: 'A value is malformed' },
  '22003': { status: 400, error: 'INVALID_REQUEST', message: 'A number is out of range' },
  '22007': { status: 400, error: 'INVALID_REQUEST', message: 'A date is malformed' },
  '22008': { status: 400, error: 'INVALID_REQUEST', message: 'A date is out of range' },
};

const databaseError = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? DATABASE_ERRORS[error.code]
    : undefined;

export function createApp(db: Database, workspaceId: string): Hono {
  const app = new Hono();

  app.onError((error, c) => {
    if (error instanceof LedgerError) {
      return c.json({ error: error.code, message: error.message }, ERROR_STATUS[error.code]);
    }
    const known = databaseError(error);
    if (known) return c.json({ error: known.error, message: known.message }, known.status);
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
