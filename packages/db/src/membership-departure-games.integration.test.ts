import { NUDGE_DUE_TOPIC, type RulesAdapter } from '@between-moves/domain';
import { fakeAuthorizationContext } from '@between-moves/domain/testing';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDown, migrateUp } from './migrations';
import { PgAccountDataRightsRepository } from './pg-account-data-rights-repository';
import { PgGameCompletionRepository } from './pg-game-completion-repository';
import { PgMembershipAdminRepository } from './pg-membership-admin-repository';
import { PgNudgeRepository } from './pg-nudge-repository';
import { PgSeasonScoringRepository } from './pg-season-scoring-repository';
import { PgSubmitMoveRepository } from './pg-submit-move-repository';
import { sequentialIds, twoHousesWithMembers, type TwoHousesWithMembers } from './testing';
import { requireTestDatabaseUrl } from './test-database';

const testDatabaseUrl = requireTestDatabaseUrl();
const migrationsDirectory = fileURLToPath(new URL('../migrations', import.meta.url));
const departedAt = new Date('2026-09-12T18:00:00.000Z');
const moveDueAt = new Date('2026-09-13T18:00:00.000Z');

function id(suffix: number): string {
  return `01941f29-7c00-7000-8000-${suffix.toString().padStart(12, '0')}`;
}

const seasonId = id(7_001);
const charterId = id(7_002);
const secondSeasonId = id(7_003);
const secondCharterId = id(7_004);
/** Bea is White and to move; Ada waits. */
const correspondenceGameId = id(7_010);
/** Bea is Black; Ada is White and to move. */
const reversedGameId = id(7_011);
/** A live Game where both clocks still have time. */
const liveGameId = id(7_012);
/** A live Game where Ada, the side to move, is already out of time. */
const flaggedGameId = id(7_013);
/** A Game in the second House, for Mira, who belongs to both. */
const secondHouseGameId = id(7_014);

interface GameState {
  readonly state: string;
  readonly result: string | null;
  readonly result_reason: string | null;
  readonly completed_at: Date | null;
  readonly move_due_at: Date | null;
  readonly season_completion_sequence: string | null;
}

async function publishSeason(
  database: Pool,
  houseId: string,
  season: string,
  charter: string,
): Promise<void> {
  await database.query(
    `insert into seasons (id, house_id, title, state, created_at, updated_at)
     values ($1,$2,'Departure season','draft',$3,$3)`,
    [season, houseId, departedAt],
  );
  await database.query(
    `insert into season_charters
      (id, season_id, version, correspondence_pace_hours, night_recurrence, points_recipe,
       published_at, created_at)
     values ($1, $2, 1, 48, '{"weekday":5,"localTime":"19:30","count":4}', '{}', $3, $3)`,
    [charter, season, departedAt],
  );
  await database.query(
    `update seasons
        set state = 'active', starts_at = $2, ends_at = $3,
            published_charter_version = 1, updated_at = $2
      where id = $1`,
    [season, new Date('2026-09-01T00:00:00.000Z'), new Date('2026-10-08T00:00:00.000Z')],
  );
}

async function correspondenceGame(
  database: Pool,
  game: string,
  houseId: string,
  season: string,
  white: string,
  black: string,
): Promise<void> {
  await database.query(
    `insert into games
      (id, house_id, season_id, mode, state, white_membership_id, black_membership_id,
       clock_policy, move_due_at, created_at)
     values ($1,$2,$3,'correspondence','active',$4,$5,
             '{"kind":"correspondence","perMoveHours":48}',$6,$7)`,
    [game, houseId, season, white, black, moveDueAt, departedAt],
  );
}

async function liveGame(
  database: Pool,
  game: string,
  houseId: string,
  white: string,
  black: string,
  input: { readonly sideToMove: 'white' | 'black'; readonly clockMs: number },
): Promise<void> {
  await database.query(
    `insert into games
      (id, house_id, season_id, mode, state, white_membership_id, black_membership_id,
       side_to_move, clock_policy, white_clock_ms, black_clock_ms, turn_started_at, created_at)
     values ($1,$2,$3,'live','active',$4,$5,$6,
             '{"kind":"live","initialMs":300000,"incrementMs":0}',$7,$8,$9,$10)`,
    [
      game,
      houseId,
      seasonId,
      white,
      black,
      input.sideToMove,
      input.sideToMove === 'white' ? input.clockMs : 300_000,
      input.sideToMove === 'black' ? input.clockMs : 300_000,
      new Date(departedAt.getTime() - 60_000),
      departedAt,
    ],
  );
}

describe('BM-015 Games in play when a Member departs', () => {
  const database = new Pool({ connectionString: testDatabaseUrl, max: 8 });
  const memberships = new PgMembershipAdminRepository(database);
  const accounts = new PgAccountDataRightsRepository(database);
  let world: TwoHousesWithMembers;

  const ada = () => world.first.member;
  const bea = () => world.first.nonOwner;

  function as(userId: string, houseId = world.first.houseId) {
    return fakeAuthorizationContext({ viewerId: userId, houseId });
  }

  async function gameState(game: string): Promise<GameState> {
    const result = await database.query<GameState>(
      `select state, result, result_reason, completed_at, move_due_at,
              season_completion_sequence::text as season_completion_sequence
         from games where id = $1`,
      [game],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error('Game is unavailable');
    return row;
  }

  async function topicsFor(game: string): Promise<readonly string[]> {
    const result = await database.query<{ topic: string }>(
      `select topic from outbox_events where aggregate_id = $1 order by sequence`,
      [game],
    );
    return result.rows.map((row) => row.topic);
  }

  beforeEach(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await migrateUp(database, { migrationsDirectory });
    world = await twoHousesWithMembers(database);
    await publishSeason(database, world.first.houseId, seasonId, charterId);
    await correspondenceGame(
      database,
      correspondenceGameId,
      world.first.houseId,
      seasonId,
      bea().membershipId,
      ada().membershipId,
    );
    await correspondenceGame(
      database,
      reversedGameId,
      world.first.houseId,
      seasonId,
      ada().membershipId,
      bea().membershipId,
    );
  });

  afterAll(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await database.end();
  });

  it('[BM-015] gives every Game in play to the opponent when a Member leaves by choice', async () => {
    await expect(
      memberships.leave(as(bea().userId), {
        auditId: id(7_100),
        leftAt: departedAt,
        gameEventIds: sequentialIds(7_200),
      }),
    ).resolves.toEqual({ membershipId: bea().membershipId, leftNow: true });

    await expect(gameState(correspondenceGameId)).resolves.toMatchObject({
      state: 'completed',
      result: 'black_win',
      result_reason: 'resign',
      completed_at: departedAt,
      move_due_at: null,
    });
    await expect(gameState(reversedGameId)).resolves.toMatchObject({
      state: 'completed',
      result: 'white_win',
      result_reason: 'resign',
    });
    await expect(topicsFor(correspondenceGameId)).resolves.toEqual([
      'game.completed',
      'game.analysis-requested',
    ]);
    await expect(topicsFor(reversedGameId)).resolves.toEqual([
      'game.completed',
      'game.analysis-requested',
    ]);
  });

  it('[BM-015] ends every Game in play with no result when an Owner removes a Member', async () => {
    await expect(
      memberships.remove(as(ada().userId), {
        targetMembershipId: bea().membershipId,
        auditId: id(7_101),
        removedAt: departedAt,
        gameEventIds: sequentialIds(7_210),
      }),
    ).resolves.toMatchObject({ removedNow: true });

    for (const game of [correspondenceGameId, reversedGameId]) {
      await expect(gameState(game)).resolves.toMatchObject({
        state: 'completed',
        result: 'aborted',
        result_reason: 'abort',
        completed_at: departedAt,
      });
      await expect(topicsFor(game)).resolves.toEqual(['game.completed', 'game.analysis-requested']);
    }
  });

  it('[BM-015] ends Games in play in every House when a Member deletes their account', async () => {
    await publishSeason(database, world.second.houseId, secondSeasonId, secondCharterId);
    await correspondenceGame(
      database,
      secondHouseGameId,
      world.second.houseId,
      secondSeasonId,
      world.switchingMember.secondMembershipId,
      world.second.member.membershipId,
    );
    await correspondenceGame(
      database,
      id(7_015),
      world.first.houseId,
      seasonId,
      ada().membershipId,
      world.switchingMember.firstMembershipId,
    );

    await expect(
      accounts.deleteAccount({
        userId: world.switchingMember.userId,
        deletedAt: departedAt,
        auditIds: sequentialIds(7_300),
        gameEventIds: sequentialIds(7_320),
      }),
    ).resolves.toMatchObject({ deletedNow: true, membershipsLeft: 2 });

    for (const game of [secondHouseGameId, id(7_015)]) {
      await expect(gameState(game)).resolves.toMatchObject({
        state: 'completed',
        result: 'aborted',
        result_reason: 'abort',
      });
    }
    // the Games Bea and Ada are still playing are untouched
    await expect(gameState(correspondenceGameId)).resolves.toMatchObject({ state: 'active' });
  });

  it('[BM-015] [BM-041] lets the clock decide a live Game that already ran out of time', async () => {
    await liveGame(
      database,
      liveGameId,
      world.first.houseId,
      bea().membershipId,
      ada().membershipId,
      {
        sideToMove: 'white',
        clockMs: 300_000,
      },
    );
    await liveGame(
      database,
      flaggedGameId,
      world.first.houseId,
      bea().membershipId,
      ada().membershipId,
      { sideToMove: 'black', clockMs: 1_000 },
    );

    await memberships.remove(as(ada().userId), {
      targetMembershipId: bea().membershipId,
      auditId: id(7_102),
      removedAt: departedAt,
      gameEventIds: sequentialIds(7_220),
    });

    // Ada's clock was out before the removal, so the flag ends that Game, not the abort
    await expect(gameState(flaggedGameId)).resolves.toMatchObject({
      state: 'completed',
      result: 'white_win',
      result_reason: 'flag',
    });
    await expect(gameState(liveGameId)).resolves.toMatchObject({
      state: 'completed',
      result: 'aborted',
      result_reason: 'abort',
    });
  });

  it('[BM-015] leaves a Game ended by a departure out of the Season score', async () => {
    const scoring = new PgSeasonScoringRepository(database);
    await memberships.remove(as(ada().userId), {
      targetMembershipId: bea().membershipId,
      auditId: id(7_103),
      removedAt: departedAt,
      gameEventIds: sequentialIds(7_230),
    });

    await expect(
      scoring.findCompletedGame(world.first.houseId, correspondenceGameId),
    ).resolves.toMatchObject({ gameId: correspondenceGameId, result: 'aborted' });
    const standings = await scoring.readStandings(as(ada().userId), seasonId);
    expect(standings).toMatchObject({ finalized: false, standings: [] });
  });

  it('[BM-015] [BM-029] stops the Nudge waiting on a Game the departure ended', async () => {
    const nudges = new PgNudgeRepository(database);
    const findDue = () =>
      nudges.findDue({
        now: new Date(moveDueAt.getTime() + 1_000),
        advanceCutoff: new Date(moveDueAt.getTime() + 1_000),
        limit: 10,
      });
    // Ada stays, so only the end of her Game can stop her Nudge
    await expect(findDue()).resolves.toMatchObject([
      { gameId: correspondenceGameId, recipientMembershipId: bea().membershipId },
      { gameId: reversedGameId, recipientMembershipId: ada().membershipId },
    ]);

    await memberships.leave(as(bea().userId), {
      auditId: id(7_104),
      leftAt: departedAt,
      gameEventIds: sequentialIds(7_240),
    });

    await expect(findDue()).resolves.toEqual([]);
  });

  it('[BM-015] ends each Game once, however often the departure is repeated', async () => {
    const leave = {
      auditId: id(7_105),
      leftAt: departedAt,
      gameEventIds: sequentialIds(7_250),
    };
    await memberships.leave(as(bea().userId), leave);
    await expect(
      memberships.leave(as(bea().userId), { ...leave, auditId: id(7_106) }),
    ).resolves.toEqual({ membershipId: bea().membershipId, leftNow: false });

    await expect(topicsFor(correspondenceGameId)).resolves.toEqual([
      'game.completed',
      'game.analysis-requested',
    ]);
    await expect(gameState(correspondenceGameId)).resolves.toMatchObject({
      completed_at: departedAt,
      result: 'black_win',
    });
  });

  it('[BM-015] [BM-047] ends a Game in a closing Season after the standings were frozen', async () => {
    await database.query(
      `insert into season_final_standings
        (season_id, house_id, membership_id, rank, points, finalized_at)
       values ($1,$2,$3,1,0,$4)`,
      [seasonId, world.first.houseId, ada().membershipId, departedAt],
    );
    await database.query(`update seasons set state = 'closing' where id = $1`, [seasonId]);

    await memberships.leave(as(bea().userId), {
      auditId: id(7_107),
      leftAt: departedAt,
      gameEventIds: sequentialIds(7_260),
    });

    // the ending lands after the frozen cutoff, so the final table keeps its points
    const ended = await gameState(correspondenceGameId);
    expect(ended.result).toBe('black_win');
    expect(ended.completed_at?.getTime()).toBe(departedAt.getTime() + 1);
    const frozen = await database.query<{ points: number }>(
      `select points from season_final_standings where season_id = $1`,
      [seasonId],
    );
    expect(frozen.rows).toEqual([{ points: 0 }]);
  });

  it('[BM-015] locks Games before the Season row, the order a Move takes', async () => {
    const blocker = await database.connect();
    try {
      const pid = await blocker.query<{ pid: number }>('select pg_backend_pid() as pid');
      const blockerPid = pid.rows[0]?.pid;
      await blocker.query('begin');
      await blocker.query('select id from games where id = $1 for update', [correspondenceGameId]);

      const departure = memberships
        .leave(as(bea().userId), {
          auditId: id(7_108),
          leftAt: departedAt,
          gameEventIds: sequentialIds(7_270),
        })
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );

      let blocked = false;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const waiting = await database.query(
          'select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))',
          [blockerPid],
        );
        if (waiting.rowCount !== 0) {
          blocked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(blocked).toBe(true);

      // the Season row is still free while the departure waits for the Game
      const season = await database.query(
        `select id from seasons where id = $1 for update nowait`,
        [seasonId],
      );
      expect(season.rowCount).toBe(1);

      await blocker.query('rollback');
      await expect(departure).resolves.toMatchObject({
        value: { membershipId: bea().membershipId, leftNow: true },
      });
    } finally {
      blocker.release();
    }
  }, 20_000);

  const departures = [
    {
      departure: 'leaving',
      depart: () =>
        memberships.leave(as(bea().userId), {
          auditId: id(7_120),
          leftAt: departedAt,
          gameEventIds: sequentialIds(7_280),
        }),
    },
    {
      departure: 'removal',
      depart: () =>
        memberships.remove(as(ada().userId), {
          targetMembershipId: bea().membershipId,
          auditId: id(7_120),
          removedAt: departedAt,
          gameEventIds: sequentialIds(7_280),
        }),
    },
    {
      departure: 'account deletion',
      depart: () =>
        accounts.deleteAccount({
          userId: bea().userId,
          auditIds: sequentialIds(7_120),
          deletedAt: departedAt,
          gameEventIds: sequentialIds(7_280),
        }),
    },
  ];
  const e4: RulesAdapter = {
    applyMove: () => ({
      legal: true,
      uci: 'e2e4',
      san: 'e4',
      fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
      sideToMove: 'black',
      ply: 1,
      terminalState: 'ongoing',
      terminalReason: null,
    }),
  };
  const playE4 = (userId: string, gameId: string) =>
    new PgSubmitMoveRepository(database).submit(as(userId), {
      gameId,
      expectedPly: 0,
      clientCommandId: id(7_300),
      move: { from: 'e2', to: 'e4' },
      moveId: id(7_301),
      outboxEventId: id(7_302),
      completedEventId: id(7_303),
      analysisEventId: id(7_304),
      receivedAt: departedAt,
      rules: e4,
    });
  const writers = [
    {
      writer: "the Member's own Move",
      gameId: correspondenceGameId,
      write: () => playE4(bea().userId, correspondenceGameId),
    },
    {
      // a live Move stamps the clock with a second update, which locks both players' rows
      writer: "the opponent's live Move",
      gameId: liveGameId,
      write: () => playE4(ada().userId, liveGameId),
    },
    {
      writer: "the Member's own resignation",
      gameId: correspondenceGameId,
      write: () =>
        new PgGameCompletionRepository(database).resign(as(bea().userId), {
          gameId: correspondenceGameId,
          clientCommandId: id(7_310),
          completedAt: departedAt,
          completedEventId: id(7_311),
          analysisEventId: id(7_312),
        }),
    },
    {
      writer: "the Member's Nudge",
      gameId: correspondenceGameId,
      write: () =>
        new PgNudgeRepository(database).enqueue(
          {
            gameId: correspondenceGameId,
            houseId: world.first.houseId,
            ply: 0,
            recipientMembershipId: bea().membershipId,
            stage: 'overdue',
            moveDueAt,
          },
          {
            id: id(7_320),
            topic: NUDGE_DUE_TOPIC,
            aggregateId: correspondenceGameId,
            houseId: world.first.houseId,
            payload: {},
            availableAt: moveDueAt,
            occurredAt: moveDueAt,
          },
        ),
    },
  ];

  it.each(departures.flatMap((left) => writers.map((right) => ({ ...left, ...right }))))(
    '[BM-015] finishes $departure and $writer at the same moment without a deadlock',
    async ({ depart, write, gameId }) => {
      await liveGame(
        database,
        liveGameId,
        world.first.houseId,
        ada().membershipId,
        bea().membershipId,
        { sideToMove: 'white', clockMs: 300_000 },
      );
      const blocker = await database.connect();
      const untilWaiting = (sessions: number) =>
        vi.waitFor(
          async () => {
            const waiting = await database.query(
              `select 1 from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'`,
            );
            expect(waiting.rowCount).toBe(sessions);
          },
          { timeout: 3_000, interval: 25 },
        );
      try {
        // hold the Game so that both queue up, the write first, and then let them go together
        await blocker.query('begin');
        await blocker.query('select id from games where id = $1 for update', [gameId]);
        const written = Promise.allSettled<unknown>([write()]);
        await untilWaiting(1);
        const departed = Promise.allSettled<unknown>([depart()]);
        await untilWaiting(2);
        await blocker.query('rollback');
        const results = [...(await written), ...(await departed)];
        expect(results.map((result) => ('reason' in result ? result.reason : 'done'))).toEqual([
          'done',
          'done',
        ]);
      } finally {
        await blocker.query('rollback');
        blocker.release();
      }
      await expect(gameState(gameId)).resolves.toMatchObject({ state: 'completed' });
    },
    20_000,
  );
});
