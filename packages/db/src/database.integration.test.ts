import { expect, it } from 'vitest';
import { createDatabase } from './database';
import { requireTestDatabaseUrl } from './test-database';

it('limits both statement time and idle transactions on runtime connections', async () => {
  const database = createDatabase(requireTestDatabaseUrl());
  try {
    const result = await database.pool.query(
      `select current_setting('statement_timeout')::interval > interval '0' as statement_limited,
              current_setting('idle_in_transaction_session_timeout')::interval > interval '0' as idle_limited`,
    );
    expect(result.rows).toEqual([{ statement_limited: true, idle_limited: true }]);
  } finally {
    await database.close();
  }
});
