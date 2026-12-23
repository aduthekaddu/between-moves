import {
  closeSeason,
  createAuthorizeHouseAction,
  createOutboxDispatcher,
  createSeasonScoringConsumer,
  publishHousePuzzle,
} from '@between-moves/application';
import {
  migrateDown,
  migrateUp,
  PgHouseAuthorizationMembershipRepository,
  PgHousePuzzleRepository,
  PgOutboxRepository,
  PgSeasonRepository,
  PgSeasonScoringRepository,
} from '@between-moves/db';
import { requireTestDatabaseUrl } from '@between-moves/db/test-database';
import { twoHousesWithMembers } from '@between-moves/db/testing';
import { createDeliveryMetricStubs } from '@between-moves/observability';
import { fakeAuthorizationContext } from '@between-moves/domain/testing';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCloseSeasonHandler } from '../modules/seasons/close';
import { createPuzzlePublishHandler } from './puzzle-publish-handler';

const testDatabaseUrl = requireTestDatabaseUrl();
const migrationsDirectory = fileURLToPath(
  new URL('../../../../packages/db/migrations', import.meta.url),
);
const id = (number: number) => `01941f29-7c00-7000-8000-${String(number).padStart(12, '0')}`;
const now = new Date();
const fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

describe('BM-046 confirm, publish, and score', () => {
  const database = new Pool({ connectionString: testDatabaseUrl });
  const puzzles = new PgHousePuzzleRepository(database);
  let houseId: string;
  let otherHouseId: string;
  let userId: string;
  let memberId: string;

  beforeEach(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await migrateUp(database, { migrationsDirectory });
    const world = await twoHousesWithMembers(database);
    houseId = world.first.houseId;
    otherHouseId = world.second.houseId;
    userId = world.first.member.userId;
    memberId = world.first.member.membershipId;
    await database.query(
      `insert into seasons (id,house_id,title,state,created_at,updated_at)
      values ($1,$2,'Puzzle season','draft',$3,$3)`,
      [id(4601), houseId, now],
    );
    await database.query(
      `insert into season_charters
      (id,season_id,version,correspondence_pace_hours,night_recurrence,points_recipe,published_at,created_at)
      values ($1,$2,1,24,'{"weekday":2,"localTime":"19:30","count":4}',
      '{"completedGame":1,"win":2,"draw":1,"nightAttendance":1,"publishedPuzzle":1,"caps":{"games":8,"nights":4,"puzzles":2}}',$3,$3)`,
      [id(4602), id(4601), now],
    );
    await database.query(
      `update seasons set state='active',starts_at=$2,ends_at=$3,published_charter_version=1 where id=$1`,
      [id(4601), new Date(now.getTime() - 86_400_000), new Date(now.getTime() + 86_400_000)],
    );
    await database.query(
      `insert into games (id,house_id,season_id,mode,state,white_membership_id,
      black_membership_id,clock_policy,current_ply,created_at,completed_at)
      values ($1,$2,$3,'correspondence','completed',$4,$5,$6,3,$7,$7)`,
      [
        id(4603),
        houseId,
        id(4601),
        memberId,
        world.first.nonOwner.membershipId,
        { kind: 'correspondence', perMoveHours: 24 },
        now,
      ],
    );
    await database.query(
      `insert into analysis_jobs
      (id,source_event_id,game_id,house_id,engine_version,state,result,created_at,completed_at)
      values ($1,$2,$3,$4,'v1','completed','{"swings":[]}',$5,$5)`,
      [id(4604), id(4605), id(4603), houseId, now],
    );
    for (let index = 1; index <= 3; index += 1) {
      await database.query(
        `insert into puzzle_candidates
        (id,analysis_job_id,game_id,house_id,season_id,source_ply,position_fen,
        best_line,evaluation_swing_cp,created_at)
        values ($1,$2,$3,$4,$5,$6,$7,'["e2e4"]',300,$8)`,
        [id(4610 + index), id(4604), id(4603), houseId, id(4601), index, fen, now],
      );
    }
  });

  afterAll(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await database.end();
  });

  function commands() {
    let next = 4900;
    const ids = { generate: () => id(next++) };
    const clock = { now: () => now };
    const authorizeHouseAction = createAuthorizeHouseAction({
      memberships: new PgHouseAuthorizationMembershipRepository(database),
      nightHosts: { isAssignedNightHost: async () => false },
      denials: { record: () => undefined },
    });
    const viewer = { kind: 'authenticated' as const, userId, displayName: 'Ada', imageUrl: null };
    const origin = 'https://betweenmoves.example';
    const boundary = { expectedOrigin: origin, requireViewer: async () => viewer };
    const publish = createPuzzlePublishHandler({
      ...boundary,
      publish: (_, houseId, input) =>
        publishHousePuzzle(
          { houseId, viewer, ...input },
          { authorizeHouseAction, puzzles, ids, clock },
        ),
      recordPublished: () => undefined,
    });
    const close = createCloseSeasonHandler({
      ...boundary,
      closeSeason: (request) =>
        closeSeason(request, {
          authorizeHouseAction,
          seasons: new PgSeasonRepository(database),
          ids,
          clock,
          transitions: { record: () => undefined },
        }),
      clock,
      logger: { log: () => undefined },
    });
    const post = (path: string, body?: unknown) =>
      new Request(`${origin}/api/houses/${houseId}/${path}`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const consumer = createSeasonScoringConsumer({
      scoring: new PgSeasonScoringRepository(database),
      ids,
      clock,
      events: { record: () => undefined },
    });
    return {
      consumer,
      publish: () =>
        publish(
          post('puzzles', {
            candidateId: id(4611),
            prompt: 'What is the move?',
            positionConfirmed: true,
          }),
          houseId,
        ),
      close: () => close(post(`seasons/${id(4601)}/close`), houseId, id(4601)),
      score: () =>
        createOutboxDispatcher({
          batchSize: 1,
          repository: new PgOutboxRepository(database),
          consumer,
          clock,
          metrics: createDeliveryMetricStubs(),
        }).dispatchBatch(),
    };
  }

  async function blockedBy(pid: number) {
    return vi.waitFor(
      async () => {
        const result = await database.query<{ pid: number }>(
          'select pid from pg_stat_activity where datname=current_database() and $1=any(pg_blocking_pids(pid))',
          [pid],
        );
        expect(result.rows).toHaveLength(1);
        return result.rows[0]!.pid;
      },
      { timeout: 2000 },
    );
  }

  async function race<T>(
    pause: 'house_puzzles' | 'season_final_standings' | 'opponent',
    first: () => Promise<T>,
    second: () => Promise<Response>,
  ) {
    const gate = await database.connect();
    let earlier: Promise<T> | undefined;
    let later: Promise<Response> | undefined;
    try {
      await gate.query('begin');
      if (pause === 'opponent') {
        await gate.query(
          'select id from memberships where id=(select black_membership_id from games where id=$1) for update',
          [id(4603)],
        );
      } else {
        await gate.query(`lock table ${pause} in share mode`);
      }
      const result = await gate.query<{ pid: number }>('select pg_backend_pid() as pid');
      earlier = first();
      const firstPid = await blockedBy(result.rows[0]!.pid);
      later = second();
      await blockedBy(firstPid);
    } finally {
      try {
        await gate.query('rollback');
      } finally {
        gate.release();
        await Promise.allSettled([earlier, later]);
      }
    }
    return Promise.all([earlier, later]);
  }

  it('waits for publication, then refuses to close until the puzzle scores', async () => {
    const { publish, close, score } = commands();
    const [published, pending] = await race('house_puzzles', publish, close);
    expect(published.status).toBe(201);
    expect(pending.status).toBe(409);
    expect(await pending.json()).toMatchObject({ code: 'season_conflict' });
    const board = await puzzles.read(fakeAuthorizationContext({ houseId, viewerId: userId }));
    expect(board.candidates).toHaveLength(2);
    expect(board.published).toHaveLength(1);
    await expect(score()).resolves.toMatchObject({ sent: 1, failed: 0, retried: 0 });
    const closed = await close();
    expect(closed.status).toBe(200);
    expect(await closed.json()).toMatchObject({
      state: 'closed',
      standings: expect.arrayContaining([
        expect.objectContaining({ membershipId: memberId, points: 1 }),
      ]),
    });
  });

  it('rejects publication when closing acquired the Season first', async () => {
    const { publish, close } = commands();
    const [closed, rejected] = await race('season_final_standings', close, publish);
    expect(closed.status).toBe(200);
    expect(rejected.status).toBe(404);
    expect(await puzzles.read(fakeAuthorizationContext({ houseId, viewerId: userId }))).toEqual({
      candidates: [],
      published: [],
    });
    expect(
      (await database.query("select 1 from outbox_events where topic='puzzle.published'")).rowCount,
    ).toBe(0);
  });

  it('lets game scoring and puzzle publication finish for the same Member', async () => {
    await database.query(
      "update games set result='white_win', result_reason='resign', season_completion_sequence=1 where id=$1",
      [id(4603)],
    );
    const { consumer, publish } = commands();
    const scoreGame = () =>
      consumer.consume({
        id: id(4605),
        topic: 'game.completed',
        aggregateId: id(4603),
        sequence: 1n,
        houseId,
        payload: {},
        availableAt: now,
        occurredAt: now,
        attempts: 1,
      });
    const [scored, published] = await race('opponent', scoreGame, publish);
    expect(scored).toBe('processed');
    expect(published.status).toBe(201);
    const award = await database.query(
      'select points from season_score_ledger where season_id=$1 and membership_id=$2',
      [id(4601), memberId],
    );
    expect(award.rows).toEqual([{ points: 3 }]);
  });

  it('commits each confirmed puzzle and scores only the first two', async () => {
    const context = fakeAuthorizationContext({ houseId, viewerId: userId });
    const consumer = createSeasonScoringConsumer({
      scoring: new PgSeasonScoringRepository(database),
      ids: {
        generate: (() => {
          let next = 4700;
          return () => id(next++);
        })(),
      },
      clock: { now: () => now },
      events: { record: () => undefined },
    });
    expect((await puzzles.read(context)).candidates).toHaveLength(3);
    for (let index = 1; index <= 3; index += 1) {
      const puzzle = await puzzles.publish(context, {
        candidateId: id(4610 + index),
        puzzleId: id(4620 + index),
        eventId: id(4630 + index),
        prompt: `What is the move ${index}?`,
        now,
      });
      expect(puzzle.contributorName).toBe('Ada');
      const outbox = await database.query<{
        id: string;
        aggregate_id: string;
        payload: Record<string, unknown>;
      }>(`select id::text,aggregate_id::text,payload from outbox_events where id=$1`, [
        id(4630 + index),
      ]);
      const event = outbox.rows[0]!;
      await consumer.consume({
        id: event.id,
        topic: 'puzzle.published',
        aggregateId: event.aggregate_id,
        sequence: 1n,
        houseId,
        payload: event.payload,
        availableAt: now,
        occurredAt: now,
        attempts: 1,
      });
    }
    const board = await puzzles.read(context);
    expect(board.candidates).toHaveLength(0);
    expect(board.published).toHaveLength(3);
    const points = await database.query<{ count: number }>(
      `select count(*)::int as count from season_score_ledger where house_id=$1 and membership_id=$2 and source_kind='puzzle_published'`,
      [houseId, memberId],
    );
    expect(points.rows[0]?.count).toBe(2);
    await expect(
      puzzles.publish(context, {
        candidateId: id(4611),
        puzzleId: id(4690),
        eventId: id(4691),
        prompt: 'Again?',
        now,
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('scores a puzzle in the Season it was published in after the next Season opened', async () => {
    const context = fakeAuthorizationContext({ houseId, viewerId: userId });
    await puzzles.publish(context, {
      candidateId: id(4611),
      puzzleId: id(4621),
      eventId: id(4631),
      prompt: 'What is the move?',
      now,
    });
    await database.query(`update seasons set state='closed',closed_at=$2 where id=$1`, [
      id(4601),
      now,
    ]);
    await database.query(
      `insert into seasons (id,house_id,title,state,created_at,updated_at)
      values ($1,$2,'Next season','draft',$3,$3)`,
      [id(4641), houseId, now],
    );
    await database.query(
      `insert into season_charters
      (id,season_id,version,correspondence_pace_hours,night_recurrence,points_recipe,published_at,created_at)
      select $1,$2,1,correspondence_pace_hours,night_recurrence,points_recipe,$3,$3
        from season_charters where season_id=$4`,
      [id(4642), id(4641), now, id(4601)],
    );
    await database.query(
      `update seasons set state='active',starts_at=$2,ends_at=$3,published_charter_version=1 where id=$1`,
      [id(4641), new Date(now.getTime() - 3_600_000), new Date(now.getTime() + 28 * 86_400_000)],
    );
    const outbox = await database.query<{ payload: Record<string, unknown> }>(
      `select payload from outbox_events where id=$1`,
      [id(4631)],
    );
    const consumer = createSeasonScoringConsumer({
      scoring: new PgSeasonScoringRepository(database),
      ids: {
        generate: (() => {
          let next = 4800;
          return () => id(next++);
        })(),
      },
      clock: { now: () => new Date(now.getTime() + 7_200_000) },
      events: { record: () => undefined },
    });

    await consumer.consume({
      id: id(4631),
      topic: 'puzzle.published',
      aggregateId: id(4621),
      sequence: 1n,
      houseId,
      payload: outbox.rows[0]!.payload,
      availableAt: now,
      occurredAt: now,
      attempts: 1,
    });

    const ledger = await database.query<{ season_id: string }>(
      `select season_id::text from season_score_ledger
        where house_id=$1 and source_kind='puzzle_published'`,
      [houseId],
    );
    expect(ledger.rows).toEqual([{ season_id: id(4601) }]);
  });

  it.each(['before the start', 'after the end'])(
    'keeps review and publication open %s while the Season is active',
    async (window) => {
      const context = fakeAuthorizationContext({ houseId, viewerId: userId });
      const startsAt = new Date(
        now.getTime() + (window === 'before the start' ? 1 : -29) * 86_400_000,
      );
      await database.query(`update seasons set starts_at=$2, ends_at=$3 where id=$1`, [
        id(4601),
        startsAt,
        new Date(startsAt.getTime() + 28 * 86_400_000),
      ]);
      const publish = (index: number) =>
        puzzles.publish(context, {
          candidateId: id(4610 + index),
          puzzleId: id(4620 + index),
          eventId: id(4630 + index),
          prompt: 'What is the move?',
          now,
        });

      expect((await puzzles.read(context)).candidates).toHaveLength(3);
      await expect(publish(1)).resolves.toMatchObject({ id: id(4621) });
      for (const state of ['closing', 'closed']) {
        await database.query(`update seasons set state=$2, closed_at=$3 where id=$1`, [
          id(4601),
          state,
          state === 'closed' ? now : null,
        ]);
        const board = await puzzles.read(context);
        expect(board.candidates).toHaveLength(0);
        expect(board.published).toHaveLength(1);
        await expect(publish(2)).rejects.toMatchObject({ code: 'not_found' });
      }
    },
  );

  it('denies cross-House reads and publication', async () => {
    const outsider = fakeAuthorizationContext({ houseId: otherHouseId, viewerId: userId });
    expect(await puzzles.read(outsider)).toEqual({ candidates: [], published: [] });
    await expect(
      puzzles.publish(outsider, {
        candidateId: id(4611),
        puzzleId: id(4690),
        eventId: id(4691),
        prompt: 'Foreign?',
        now,
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(
      (await puzzles.read(fakeAuthorizationContext({ houseId, viewerId: userId }))).candidates,
    ).toHaveLength(3);
  });
});
