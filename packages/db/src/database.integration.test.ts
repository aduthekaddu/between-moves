import { expect, it } from 'vitest';
import { createDatabase, type DatabaseOptions } from './database';
import { requireTestDatabaseUrl } from './test-database';

/** The settings this connection sent while it opened, apart from the ones every pooler accepts. */
async function startupSettings(options: DatabaseOptions): Promise<unknown[]> {
  const database = createDatabase(requireTestDatabaseUrl(), options);
  try {
    const result = await database.pool.query(
      `select name, setting from pg_settings
        where source = 'client' and name not in ('application_name', 'client_encoding')
        order by name`,
    );
    return result.rows;
  } finally {
    await database.close();
  }
}

it('opens a runtime connection without settings that a transaction pooler refuses', async () => {
  expect(await startupSettings({})).toEqual([]);
});

it('bounds migration statements and idle transactions', async () => {
  expect(await startupSettings({ workload: 'migration' })).toEqual([
    { name: 'idle_in_transaction_session_timeout', setting: '60000' },
    { name: 'statement_timeout', setting: '300000' },
  ]);
});
