import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateUp } from './migrations';
import { requireTestDatabaseUrl } from './test-database';

const testDatabaseUrl = requireTestDatabaseUrl();
const migrationsDirectory = fileURLToPath(new URL('../migrations', import.meta.url));
const queryFile = new URL('../../../ops/alert-signals.sql', import.meta.url);

describe('[BM-052] alert signals', () => {
  const database = new Pool({ connectionString: testDatabaseUrl });
  const neighbour = new URL(testDatabaseUrl);
  neighbour.pathname = '/postgres';
  const otherDatabase = new Pool({ connectionString: neighbour.toString(), max: 5 });

  beforeAll(async () => {
    await migrateUp(database, { migrationsDirectory });
  });
  afterAll(async () => {
    await Promise.all([database.end(), otherDatabase.end()]);
  });

  it('counts connections to every database, because they share one limit', async () => {
    const clients = await Promise.all(Array.from({ length: 5 }, () => otherDatabase.connect()));
    try {
      const limit = await database.query<{ connections: number }>(
        `select current_setting('max_connections')::integer as connections`,
      );
      const result = await database.query<{ signals: string }>(await readFile(queryFile, 'utf8'));
      const signals = JSON.parse(result.rows[0]!.signals) as {
        db_saturation: number;
        outbox_age_seconds: number;
      };
      expect(signals.db_saturation * limit.rows[0]!.connections).toBeGreaterThanOrEqual(6);
      expect(signals.db_saturation).toBeLessThanOrEqual(1);
      expect(signals.outbox_age_seconds).toBeGreaterThanOrEqual(0);
    } finally {
      for (const client of clients) client.release();
    }
  });
});
