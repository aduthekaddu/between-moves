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

  it('counts the sessions of other roles for a monitoring role that cannot see their details', async () => {
    const clients = await Promise.all(Array.from({ length: 5 }, () => otherDatabase.connect()));
    const monitor = await database.connect();
    try {
      // The role lasts for this transaction only.
      await monitor.query(`begin;
        create role alert_signals_monitor;
        grant select on outbox_events to alert_signals_monitor;
        set local role alert_signals_monitor`);
      const hidden = await monitor.query<{ hidden: number; connections: number }>(
        `select count(*) filter (where backend_type is null)::integer as hidden,
                current_setting('max_connections')::integer as connections
           from pg_stat_activity`,
      );
      expect(hidden.rows[0]!.hidden).toBeGreaterThanOrEqual(5);
      const sessions = await monitor.query<{ sessions: number }>(
        `select count(*)::integer as sessions from pg_stat_activity
          where datid is not null and usesysid is not null`,
      );
      const result = await monitor.query<{ signals: string }>(await readFile(queryFile, 'utf8'));
      const signals = JSON.parse(result.rows[0]!.signals) as { db_saturation: number };
      expect(signals.db_saturation * hidden.rows[0]!.connections).toBeGreaterThanOrEqual(6);
      // Server processes, such as autovacuum, have no user or no database.
      expect(Math.round(signals.db_saturation * hidden.rows[0]!.connections)).toBe(
        sessions.rows[0]!.sessions,
      );
    } finally {
      await monitor.query('rollback');
      monitor.release();
      for (const client of clients) client.release();
    }
  });

  it('leaves out server workers, which use no connection slot', async () => {
    const client = await otherDatabase.connect();
    try {
      await client.query('set debug_parallel_query = on');
      const sleeping = client.query('select pg_sleep(1)');
      const backends = () =>
        database.query<{ workers: number; clients: number; connections: number }>(
          `select count(*) filter (where backend_type = 'parallel worker')::integer as workers,
                  count(*) filter (where backend_type = 'client backend')::integer as clients,
                  current_setting('max_connections')::integer as connections
             from pg_stat_activity`,
        );
      await expect.poll(async () => (await backends()).rows[0]!.workers).toBe(1);
      const result = await database.query<{ signals: string }>(await readFile(queryFile, 'utf8'));
      const { clients, connections } = (await backends()).rows[0]!;
      const signals = JSON.parse(result.rows[0]!.signals) as { db_saturation: number };
      expect(Math.round(signals.db_saturation * connections)).toBe(clients);
      await sleeping;
    } finally {
      client.release(true);
    }
  });
});
