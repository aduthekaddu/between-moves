import type { Pool, PoolClient } from 'pg';

/** Run reads in one repeatable-read, read-only transaction so they share a snapshot. */
export async function readOnlySnapshot<T>(
  database: Pool,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await database.connect();
  try {
    await client.query('begin isolation level repeatable read read only');
    const result = await operation(client);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
