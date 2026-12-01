import type { Database } from '@between-moves/db/database';

/** The two fixture Houses `twoHousesWithMembers` seeds. */
const fixtureHouseIds = [
  '01941f29-7c00-7000-8000-000000000601',
  '01941f29-7c00-7000-8000-000000000602',
];

/**
 * The points ledger is immutable by design, so a Season that scored can never be deleted.
 * Test cleanup alone lifts the trigger for one transaction to let the shared reset run again.
 */
export async function purgeFixtureLedger(db: Database): Promise<void> {
  const client = await db.pool.connect();
  try {
    await client.query('begin');
    await client.query('set local session_replication_role = replica');
    await client.query('delete from season_score_ledger where house_id = any($1::uuid[])', [
      fixtureHouseIds,
    ]);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}
