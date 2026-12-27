import { EventEmitter } from 'node:events';
import type { PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { assertTlsDatabaseUrl, createDatabase } from './database';

describe('database connection configuration', () => {
  it('[BM-004] accepts a PostgreSQL URL that requires TLS', () => {
    expect(() =>
      assertTlsDatabaseUrl('postgresql://app:test@db.example.test/app?sslmode=require'),
    ).not.toThrow();
  });

  it('[BM-004] rejects a non-TLS PostgreSQL URL with a generic error', () => {
    expect(() =>
      assertTlsDatabaseUrl('postgresql://app:do-not-log@db.example.test/app?sslmode=disable'),
    ).toThrow('DATABASE_URL must be a PostgreSQL URL with sslmode=require');
  });

  it('[BM-004] rejects a malformed URL without echoing credentials', () => {
    const malformed = 'postgresql://app:do-not-log@[';

    try {
      assertTlsDatabaseUrl(malformed);
      expect.unreachable('Expected malformed database URL to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        'DATABASE_URL must be a PostgreSQL URL with sslmode=require',
      );
      expect(JSON.stringify(error)).not.toContain('do-not-log');
    }
  });

  it('logs a broken connection once, without throwing or exposing the connection string', async () => {
    const url = 'postgresql://localhost/example?sslmode=require';
    const database = createDatabase(url);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const error = Object.assign(new Error(url), { code: 'ECONNRESET' });
      const client = new EventEmitter();
      database.pool.emit('connect', client as PoolClient);
      expect(() => client.emit('error', error)).not.toThrow();
      expect(() => client.emit('error', error)).not.toThrow();
      expect(log).toHaveBeenCalledOnce();
      const line = log.mock.calls[0]?.[0];
      expect(JSON.parse(line)).toMatchObject({
        event: 'db.connection-failed',
        error_code: 'ECONNRESET',
      });
      expect(line).not.toContain(url);
    } finally {
      log.mockRestore();
      await database.close();
    }
  });
});
