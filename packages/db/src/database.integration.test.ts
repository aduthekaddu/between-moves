import { expect, it } from 'vitest';
import { createDatabase } from './database';
import { requireTestDatabaseUrl } from './test-database';

it.each([
  { workload: 'runtime', seconds: 30 },
  { workload: 'migration', seconds: 300 },
] as const)('bounds $workload statements and idle transactions', async ({ workload, seconds }) => {
  const database = createDatabase(
    requireTestDatabaseUrl(),
    workload === 'migration' ? { workload } : {},
  );
  try {
    const result = await database.pool.query(
      `select extract(epoch from current_setting('statement_timeout')::interval)::int as statement_seconds,
              extract(epoch from current_setting('idle_in_transaction_session_timeout')::interval)::int as idle_seconds`,
    );
    expect(result.rows).toEqual([{ statement_seconds: seconds, idle_seconds: 60 }]);
  } finally {
    await database.close();
  }
});
