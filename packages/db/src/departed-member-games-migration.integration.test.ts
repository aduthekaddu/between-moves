import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { migrateDown, migrateUp } from './migrations';
import { twoHousesWithMembers, type TwoHousesWithMembers } from './testing';
import { requireTestDatabaseUrl } from './test-database';

const testDatabaseUrl = requireTestDatabaseUrl();
const migrationsDirectory = fileURLToPath(new URL('../migrations', import.meta.url));
const at = new Date('2026-09-12T18:00:00.000Z');
const moveDueAt = new Date('2026-09-13T18:00:00.000Z');

function id(suffix: number): string {
  return `01941f29-7c00-7000-8000-${suffix.toString().padStart(12, '0')}`;
}

const seasonId = id(8_001);
const charterId = id(8_002);
/** Left in play by a Member who is no longer active. */
const stuckGameId = id(8_010);
/** The same, so the two take different Season numbers. */
const secondStuckGameId = id(8_011);
/** Still playable: both players are active. */
const playableGameId = id(8_012);

interface GameRow {
  readonly id: string;
  readonly state: string;
  readonly result: string | null;
  readonly result_reason: string | null;
  readonly move_due_at: Date | null;
  readonly season_completion_sequence: string | null;
}

describe('BM-015 migration for Games left in play by a departed Member', () => {
  const database = new Pool({ connectionString: testDatabaseUrl });

  async function game(
    world: TwoHousesWithMembers,
    gameId: string,
    white: string,
    black: string,
  ): Promise<void> {
    await database.query(
      `insert into games
        (id, house_id, season_id, mode, state, white_membership_id, black_membership_id,
         clock_policy, move_due_at, created_at)
       values ($1,$2,$3,'correspondence','active',$4,$5,
               '{"kind":"correspondence","perMoveHours":48}',$6,$7)`,
      [gameId, world.first.houseId, seasonId, white, black, moveDueAt, at],
    );
  }

  async function games(): Promise<readonly GameRow[]> {
    const result = await database.query<GameRow>(
      `select id::text, state, result, result_reason, move_due_at,
              season_completion_sequence::text as season_completion_sequence
         from games order by id`,
    );
    return result.rows;
  }

  beforeEach(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await migrateUp(database, { migrationsDirectory });
    // Reverse the newest migration so the stuck fixture exists before it runs.
    const [reverted] = await migrateDown(database, { migrationsDirectory });
    expect(reverted).toBe('0032_departed_member_games');

    const world = await twoHousesWithMembers(database);
    await database.query(
      `insert into seasons (id, house_id, title, state, created_at, updated_at)
       values ($1,$2,'Stuck season','draft',$3,$3)`,
      [seasonId, world.first.houseId, at],
    );
    await database.query(
      `insert into season_charters
        (id, season_id, version, correspondence_pace_hours, night_recurrence, points_recipe,
         published_at, created_at)
       values ($1,$2,1,48,'{"weekday":5,"localTime":"19:30","count":4}','{}',$3,$3)`,
      [charterId, seasonId, at],
    );
    const ada = world.first.member.membershipId;
    const bea = world.first.nonOwner.membershipId;
    const mira = world.switchingMember.firstMembershipId;
    await game(world, stuckGameId, ada, mira);
    await game(world, secondStuckGameId, bea, mira);
    await game(world, playableGameId, ada, bea);
    await database.query(`update memberships set status = 'left', left_at = $2 where id = $1`, [
      mira,
      at,
    ]);
  });

  afterAll(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await database.end();
  });

  it('[BM-015] ends each stuck Game once, with no points and no events', async () => {
    await expect(migrateUp(database, { migrationsDirectory })).resolves.toEqual([
      '0032_departed_member_games',
    ]);

    const ended = {
      state: 'completed',
      result: 'aborted',
      result_reason: 'abort',
      move_due_at: null,
    };
    expect(await games()).toEqual([
      { id: stuckGameId, ...ended, season_completion_sequence: '1' },
      { id: secondStuckGameId, ...ended, season_completion_sequence: '2' },
      {
        id: playableGameId,
        state: 'active',
        result: null,
        result_reason: null,
        move_due_at: moveDueAt,
        season_completion_sequence: null,
      },
    ]);
    await expect(
      database.query('select count(*)::int as count from outbox_events'),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });
    await expect(
      database.query('select count(*)::int as count from season_score_ledger'),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });
    // the Season numbers taken are reserved, so the next completion cannot reuse them
    await expect(
      database.query('select game_completion_sequence::text as value from seasons'),
    ).resolves.toMatchObject({ rows: [{ value: '2' }] });
  });

  it('[BM-015] puts the Games it ended back in play, without their deadline', async () => {
    await migrateUp(database, { migrationsDirectory });

    expect(await migrateDown(database, { migrationsDirectory })).toEqual([
      '0032_departed_member_games',
    ]);

    expect(await games()).toEqual([
      {
        id: stuckGameId,
        state: 'active',
        result: null,
        result_reason: null,
        move_due_at: null,
        season_completion_sequence: null,
      },
      {
        id: secondStuckGameId,
        state: 'active',
        result: null,
        result_reason: null,
        move_due_at: null,
        season_completion_sequence: null,
      },
      {
        id: playableGameId,
        state: 'active',
        result: null,
        result_reason: null,
        move_due_at: moveDueAt,
        season_completion_sequence: null,
      },
    ]);
  });

  it('[BM-015] leaves an aborted Game the application ended alone', async () => {
    await migrateUp(database, { migrationsDirectory });
    await database.query(
      `insert into outbox_events
        (id, topic, aggregate_id, sequence, house_id, payload, available_at, created_at)
       select $1, 'game.completed', g.id, 1, g.house_id, '{}'::jsonb, $3, $3
         from games g where g.id = $2`,
      [id(8_100), stuckGameId, at],
    );

    await migrateDown(database, { migrationsDirectory });

    const [stuck, second] = await games();
    expect(stuck).toMatchObject({ id: stuckGameId, state: 'completed', result: 'aborted' });
    expect(second).toMatchObject({ id: secondStuckGameId, state: 'active', result: null });
  });
});
