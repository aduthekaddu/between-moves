import { fakeAuthorizationContext } from '@between-moves/domain/testing';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateDown, migrateUp } from './migrations';
import { PgHouseReferenceRepository } from './pg-house-reference-repository';
import { requireTestDatabaseUrl } from './test-database';

const testDatabaseUrl = requireTestDatabaseUrl();
const migrationsDirectory = fileURLToPath(new URL('../migrations', import.meta.url));

describe('PostgreSQL foundation', () => {
  const database = new Pool({ connectionString: testDatabaseUrl });

  beforeAll(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
  });

  afterAll(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await database.end();
  });

  it('[BM-004] applies and records the foundation migration on a fresh PostgreSQL 16+ database', async () => {
    const applied = await migrateUp(database, { migrationsDirectory });
    const version = await database.query<{ server_version_num: string }>(
      "select current_setting('server_version_num') as server_version_num",
    );
    const records = await database.query<{ name: string }>(
      'select name from between_moves_migrations order by name',
    );
    const helper = await database.query<{ is_uuid_v7: boolean }>(
      "select is_uuid_v7('01941f29-7c00-7000-8000-000000000000'::uuid) as is_uuid_v7",
    );

    expect(Number(version.rows[0]?.server_version_num)).toBeGreaterThanOrEqual(160_000);
    expect(applied).toContain('0000_database_foundation');
    expect(records.rows).toContainEqual({ name: '0000_database_foundation' });
    expect(helper.rows).toEqual([{ is_uuid_v7: true }]);
  });

  it('[BM-004] executes a parameterized round-trip query on the CI database', async () => {
    const result = await database.query<{ value: string }>('select $1::text as value', [
      'between-moves',
    ]);

    expect(result.rows).toEqual([{ value: 'between-moves' }]);
  });

  it('[BM-005] DR-SEC-01 returns only seeded rows authorized for the viewer and House context', async () => {
    const repository = new PgHouseReferenceRepository(database);
    const authorized = fakeAuthorizationContext({
      viewerId: '01941f29-7c00-7000-8000-000000000002',
      houseId: '01941f29-7c00-7000-8000-000000000001',
    });
    const wrongViewer = fakeAuthorizationContext({
      viewerId: '01941f29-7c00-7000-8000-000000000012',
      houseId: authorized.houseId,
    });
    const wrongHouse = fakeAuthorizationContext({
      viewerId: authorized.viewerId,
      houseId: '01941f29-7c00-7000-8000-000000000011',
    });
    await database.query(
      `insert into house_reference_records
         (id, house_id, authorized_viewer_id, membership_status, label)
       values ($1, $2, $3, 'left', 'Maple House former reference')`,
      ['01941f29-7c00-7000-8000-000000000004', authorized.houseId, authorized.viewerId],
    );

    await expect(repository.list(authorized)).resolves.toEqual([
      {
        id: '01941f29-7c00-7000-8000-000000000003',
        houseId: authorized.houseId,
        label: 'Maple House reference',
      },
    ]);
    await expect(repository.list(wrongViewer)).resolves.toEqual([]);
    await expect(repository.list(wrongHouse)).resolves.toEqual([]);
  });

  it('keeps provider accounts without an issuer unique across a restore rehearsal', async () => {
    await migrateUp(database, { migrationsDirectory });
    const target = '0029_account_provider_unique';
    const later = await database.query<{ name: string }>(
      'select name from between_moves_migrations where name > $1 order by name desc',
      [target],
    );
    for (const { name } of later.rows) {
      expect(await migrateDown(database, { migrationsDirectory })).toEqual([name]);
    }

    const userId = '01941f29-7c00-7000-8000-000000000031';
    const duplicateId = '01941f29-7c00-7000-8000-000000000034';
    await database.query(
      "insert into users (id, display_name, email) values ($1, 'Ada', 'ada@example.test')",
      [userId],
    );
    const insert = (id: string, provider: string) =>
      database.query(
        "insert into accounts (id, provider_id, account_id, user_id) values ($1, $2, 'same', $3)",
        [id, provider, userId],
      );

    try {
      await insert('01941f29-7c00-7000-8000-000000000032', 'email');
      await insert('01941f29-7c00-7000-8000-000000000033', 'other');
      await expect(insert(duplicateId, 'email')).rejects.toMatchObject({ code: '23505' });

      expect(await migrateDown(database, { migrationsDirectory })).toEqual([target]);
      await insert(duplicateId, 'email');
      await database.query('delete from accounts where id = $1', [duplicateId]);
      expect(await migrateUp(database, { migrationsDirectory })).toEqual([
        target,
        ...later.rows.map(({ name }) => name).reverse(),
      ]);
      await expect(insert(duplicateId, 'email')).rejects.toMatchObject({ code: '23505' });
      const accounts = await database.query(
        'select provider_id, issuer from accounts where user_id = $1 order by provider_id',
        [userId],
      );
      expect(accounts.rows).toEqual([
        { provider_id: 'email', issuer: null },
        { provider_id: 'other', issuer: null },
      ]);
    } finally {
      await database.query('delete from users where id = $1', [userId]);
    }
  });

  it('[BM-004] reverses all migrations in test and development databases', async () => {
    const reverted = await migrateDown(database, { migrationsDirectory, all: true });
    const helper = await database.query<{ helper: string | null }>(
      "select to_regprocedure('is_uuid_v7(uuid)')::text as helper",
    );

    expect(reverted).toContain('0000_database_foundation');
    expect(helper.rows).toEqual([{ helper: null }]);
  });
});
