import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { DB } from './types.ts';

// Money columns are int8: read them as bigint, never as a JS number.
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => BigInt(value));
// Financial dates stay 'YYYY-MM-DD' strings; a JS Date would shift with the timezone.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export type Database = Kysely<DB>;

export function createDatabase(connectionString: string): Database {
  return new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString, max: 5 }),
    }),
  });
}
