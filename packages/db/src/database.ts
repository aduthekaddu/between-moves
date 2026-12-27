import { Pool } from 'pg';
import {
  checkDatabaseHealth,
  logConnectionFailure,
  type DatabaseHealth,
  type HealthPool,
} from './health';

const DEFAULT_MAX_CONNECTIONS = 10;
const TLS_DATABASE_URL_ERROR = 'DATABASE_URL must be a PostgreSQL URL with sslmode=require';

export interface Database {
  readonly pool: Pool;
  checkHealth(): Promise<DatabaseHealth>;
  close(): Promise<void>;
}

export interface DatabaseOptions {
  readonly workload?: 'runtime' | 'migration';
  readonly maxConnections?: number;
  readonly connectionTimeoutMillis?: number;
  readonly idleTimeoutMillis?: number;
}

/** Runtime connections fail closed unless PostgreSQL TLS is required by the URL. */
export function assertTlsDatabaseUrl(connectionString: string): void {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error(TLS_DATABASE_URL_ERROR);
  }

  const isPostgres = url.protocol === 'postgres:' || url.protocol === 'postgresql:';
  if (!isPostgres || url.searchParams.get('sslmode') !== 'require') {
    throw new Error(TLS_DATABASE_URL_ERROR);
  }
}

function healthPool(pool: Pool, maxConnections: number): HealthPool {
  return {
    query: (sql) => pool.query(sql),
    get totalCount() {
      return pool.totalCount;
    },
    get idleCount() {
      return pool.idleCount;
    },
    get waitingCount() {
      return pool.waitingCount;
    },
    maxConnections,
  };
}

export function createDatabase(connectionString: string, options: DatabaseOptions = {}): Database {
  assertTlsDatabaseUrl(connectionString);
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const migration = options.workload === 'migration';
  const statementTimeout = migration ? 5 * 60_000 : 30_000;
  const pool = new Pool({
    connectionString,
    max: maxConnections,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 30_000,
    query_timeout: statementTimeout + 5_000,
    // `pg` sends these two while it connects, and a transaction pooler such as Neon's refuses the
    // connection. Migrations need a direct connection anyway, for their session lock. The runtime
    // role carries its own limits: see ops/deploy.md.
    ...(migration
      ? { statement_timeout: statementTimeout, idle_in_transaction_session_timeout: 60_000 }
      : {}),
    allowExitOnIdle: true,
  });
  // A broken connection emits `error` more than once, also while a repository holds it. Without a
  // listener on the connection itself, Node would stop the process. The repository's next query
  // rejects, and the pool drops the connection on release.
  pool.on('connect', (client) => {
    client.once('error', (error) => logConnectionFailure(error, 0));
    client.on('error', () => undefined);
  });
  // The pool repeats the error of an idle connection, which is already logged.
  pool.on('error', () => undefined);

  return {
    pool,
    checkHealth: () => checkDatabaseHealth(healthPool(pool, maxConnections)),
    close: () => pool.end(),
  };
}
