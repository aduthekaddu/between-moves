import { expect, it, vi } from 'vitest';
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

it('survives a connection that PostgreSQL ends inside a transaction', async () => {
  const database = createDatabase(requireTestDatabaseUrl(), { maxConnections: 1 });
  const other = createDatabase(requireTestDatabaseUrl(), { maxConnections: 1 });
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const client = await database.pool.connect();
    try {
      const { rows } = await client.query<{ pid: number }>('select pg_backend_pid() as pid');
      await client.query('begin');
      const ended = new Promise((resolve) => client.once('end', resolve));
      await other.pool.query('select pg_terminate_backend($1)', [rows[0]!.pid]);
      await ended;
      await expect(client.query('select 1')).rejects.toThrow();
    } finally {
      client.release();
    }
    expect(await database.checkHealth()).toEqual({ status: 'reachable' });
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      event: 'db.connection-failed',
      error_code: '57P01',
    });
  } finally {
    log.mockRestore();
    await database.close();
    await other.close();
  }
});

it('logs one line when PostgreSQL ends an idle connection', async () => {
  const database = createDatabase(requireTestDatabaseUrl(), { maxConnections: 1 });
  const other = createDatabase(requireTestDatabaseUrl(), { maxConnections: 1 });
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const { rows } = await database.pool.query<{ pid: number }>('select pg_backend_pid() as pid');
    await other.pool.query('select pg_terminate_backend($1)', [rows[0]!.pid]);
    await vi.waitFor(() => expect(database.pool.totalCount).toBe(0), { timeout: 5_000 });

    expect(await database.checkHealth()).toEqual({ status: 'reachable' });
    expect(log).toHaveBeenCalledOnce();
  } finally {
    log.mockRestore();
    await database.close();
    await other.close();
  }
});
