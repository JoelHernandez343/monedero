// Writing safely on Aurora DSQL, which runs locally on PostgreSQL just the same.

/** DSQL reports an optimistic-concurrency conflict as a serialization failure, as PostgreSQL does under SERIALIZABLE. */
const SERIALIZATION_FAILURE = '40001';
const UNIQUE_VIOLATION = '23505';
const MAX_ATTEMPTS = 4;
/** DSQL changes at most 3,000 rows in one transaction: big inserts go in batches well below it. */
export const BATCH_ROWS = 1_000;

const hasCode = (error: unknown, code: string) =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === code;

const isConflict = (error: unknown) => hasCode(error, SERIALIZATION_FAILURE);

/** A unique constraint rejected the write: usually a concurrent request created the same thing first. */
export const isUniqueViolation = (error: unknown) => hasCode(error, UNIQUE_VIOLATION);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs a write again when it lost a concurrency conflict, after a short pause that
 * grows and varies, so competing requests do not collide again. Only for writes
 * that are safe to repeat, as every write of the API is: creates are idempotent
 * and updates conditional.
 */
export async function retryOnConflict<T>(operation: () => Promise<T>, attempt = 1): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!isConflict(error) || attempt >= MAX_ATTEMPTS) throw error;
    await pause(10 * 2 ** (attempt - 1) + Math.random() * 10);
    return retryOnConflict(operation, attempt + 1);
  }
}

/** Rows split into batches of at most `size`. */
export const batches = <T>(rows: readonly T[], size = BATCH_ROWS): T[][] =>
  Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => rows.slice(i * size, (i + 1) * size));
