import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { migrateDown } from './migrations';

const migrationsDirectory = fileURLToPath(new URL('../migrations', import.meta.url));

function disconnectOnCleanup(failMigration: boolean) {
  const migrationError = new Error('Migration stopped');
  const release = vi.fn();
  const client = {
    release,
    async query(sql: string) {
      if (sql.includes('pg_advisory_unlock') || sql === 'rollback') throw new Error('Disconnected');
      if (sql.startsWith('select name from'))
        return { rows: [{ name: '0000_database_foundation' }] };
      if (failMigration && sql === 'commit') throw migrationError;
      return { rows: [] };
    },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  return { pool, release, migrationError };
}

it('preserves the migration error when rollback and lock cleanup lose their connection', async () => {
  const { pool, release, migrationError } = disconnectOnCleanup(true);
  await expect(migrateDown(pool, { migrationsDirectory })).rejects.toBe(migrationError);
  expect(release).toHaveBeenCalledExactlyOnceWith(true);
});

it('reports a failed advisory unlock and discards the connection', async () => {
  const { pool, release } = disconnectOnCleanup(false);
  await expect(migrateDown(pool, { migrationsDirectory })).rejects.toThrow('Disconnected');
  expect(release).toHaveBeenCalledExactlyOnceWith(true);
});
