import { scoreCompletedGame } from '@between-moves/domain';
import { fakeAuthorizationContext, FakeClock } from '@between-moves/domain/testing';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDown, migrateUp } from './migrations';
import { PgNightAttendanceRepository } from './pg-night-attendance-repository';
import { PgNightLifecycleRepository } from './pg-night-lifecycle-repository';
import { PgSeasonScoringRepository } from './pg-season-scoring-repository';
import { PgSeasonRepository } from './pg-season-repository';
import { twoHousesWithMembers, type TwoHousesWithMembers } from './testing';
import { requireTestDatabaseUrl } from './test-database';

const testDatabaseUrl = requireTestDatabaseUrl();
const migrationsDirectory = fileURLToPath(new URL('../migrations', import.meta.url));

function id(suffix: number): string {
  return `01941f29-7c00-7000-8000-${suffix.toString().padStart(12, '0')}`;
}

describe('PostgreSQL Between Moves Night attendance', () => {
  const database = new Pool({ connectionString: testDatabaseUrl, max: 8 });
  const seasonId = id(960);
  const charterId = id(961);
  const nightIds = [id(962), id(963), id(964), id(965)] as const;
  const startedAt = new Date('2026-09-04T14:00:00.000Z');
  let world: TwoHousesWithMembers;

  beforeEach(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await migrateUp(database, { migrationsDirectory });
    world = await twoHousesWithMembers(database);
    const seasons = new PgSeasonRepository(database);
    const ownerContext = fakeAuthorizationContext({
      viewerId: world.first.member.userId,
      houseId: world.first.houseId,
    });
    await seasons.draft(ownerContext, {
      seasonId,
      title: 'Attendance season',
      idempotencyKey: null,
      createdAt: startedAt,
    });
    await seasons.draftCharter(ownerContext, {
      charterId,
      seasonId,
      correspondencePaceHours: 24,
      nightRecurrence: { weekday: 5, localTime: '19:30', count: 4 },
      pointsRecipe: {
        completedGame: 1,
        win: 2,
        draw: 1,
        nightAttendance: 1,
        publishedPuzzle: 1,
        caps: { games: 8, nights: 4, puzzles: 2 },
      },
      createdAt: startedAt,
    });
    await seasons.publish(ownerContext, {
      seasonId,
      title: 'Attendance season',
      startsAt: new Date('2026-09-04T00:00:00.000Z'),
      endsAt: new Date('2026-10-02T00:00:00.000Z'),
      publishedAt: startedAt,
      nightIds,
    });
    await database.query(
      `update house_nights
          set state = 'live', started_at = $2, updated_at = $2
        where id = $1`,
      [nightIds[0], startedAt],
    );
  });

  afterAll(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await database.end();
  });

  async function blockedBy(pid: number): Promise<number> {
    return vi.waitFor(
      async () => {
        const { rows } = await database.query<{ pid: number }>(
          'select pid from pg_stat_activity where datname=current_database() and $1=any(pg_blocking_pids(pid))',
          [pid],
        );
        expect(rows).toHaveLength(1);
        return rows[0]!.pid;
      },
      { timeout: 2000 },
    );
  }

  async function race(
    pause: 'opponent' | 'join' | 'end',
    first: () => Promise<unknown>,
    second: () => Promise<unknown>,
  ) {
    const gate = await database.connect();
    let earlier: Promise<unknown> | undefined;
    let later: Promise<unknown> | undefined;
    try {
      await gate.query('begin');
      if (pause === 'opponent') {
        // Scoring has the first player's membership when it waits for the second.
        await gate.query('select id from memberships where id=$1 for update', [
          world.first.nonOwner.membershipId,
        ]);
      } else if (pause === 'join') {
        await gate.query('lock table night_attendance_events in share mode');
      } else {
        await gate.query('lock table outbox_events in share mode');
      }
      const { rows } = await gate.query<{ pid: number }>('select pg_backend_pid() as pid');
      earlier = first();
      const worker = await blockedBy(rows[0]!.pid);
      later = second();
      await blockedBy(worker);
    } finally {
      try {
        await gate.query('rollback');
      } finally {
        gate.release();
        await Promise.allSettled([earlier, later]);
      }
    }
    return [earlier, later] as const;
  }

  it.each(['join', 'end'] as const)(
    'settles only joins that precede the Night ending (%s first)',
    async (first) => {
      const { houseId, member, nonOwner } = world.first;
      const nightId = nightIds[0];
      const viewer = fakeAuthorizationContext({ houseId, viewerId: nonOwner.userId });
      const host = fakeAuthorizationContext({ houseId, viewerId: member.userId });
      const attendance = new PgNightAttendanceRepository(database);
      const join = () =>
        attendance.join(viewer, {
          nightId,
          attendanceId: id(970),
          eventId: id(971),
          joinedAt: startedAt,
        });
      const at = new Date(startedAt.getTime() + 900_000);
      let nextId = 980;
      const end = () =>
        new PgNightLifecycleRepository(database).end(host, {
          nightId,
          eventId: id(972),
          at,
          settlementIds: { generate: () => id(nextId++) },
        });
      if (first === 'join') {
        const [joined, ended] = await race(first, join, end);
        await expect(joined).resolves.toMatchObject({ joinedNow: true });
        await expect(ended).resolves.toMatchObject({ changedNow: true });
        await expect(attendance.readViewerAttendance(viewer, nightId)).resolves.toMatchObject({
          currentJoinedAt: null,
          qualifiedAt: at,
        });
      } else {
        const [ended, joined] = await race(first, end, join);
        await expect(ended).resolves.toMatchObject({ changedNow: true });
        await expect(joined).rejects.toMatchObject({ code: 'not_found' });
        await expect(attendance.readViewerAttendance(viewer, nightId)).resolves.toBeNull();
      }
    },
  );

  it.each(['join', 'leave', 'qualify', 'end', 'host'] as const)(
    'allows %s and game scoring for the same Member to finish',
    async (operation) => {
      const { houseId, member, nonOwner } = world.first;
      const nightId = nightIds[0];
      const membershipId = member.membershipId;
      const context = fakeAuthorizationContext({ houseId, viewerId: member.userId });
      const attendance = new PgNightAttendanceRepository(database);
      const nights = new PgNightLifecycleRepository(database);
      const at = new Date(startedAt.getTime() + 900_000);
      const join = () =>
        attendance.join(context, {
          attendanceId: id(970),
          eventId: id(971),
          nightId,
          joinedAt: startedAt,
        });
      if (operation === 'leave' || operation === 'end') await join();
      const gameId = id(972);
      await database.query(
        `insert into games
          (id, house_id, season_id, mode, state, white_membership_id, black_membership_id,
           result, result_reason, clock_policy, created_at, completed_at, season_completion_sequence)
         values ($1,$2,$3,'correspondence','completed',$4,$5,'white_win','resign',
           '{"kind":"correspondence","perMoveHours":24}', $6,$6,1)`,
        [gameId, houseId, seasonId, membershipId, nonOwner.membershipId, startedAt],
      );
      const awards = scoreCompletedGame({
        gameId,
        houseId,
        seasonId,
        whiteMembershipId: membershipId,
        blackMembershipId: nonOwner.membershipId,
        result: 'white_win',
      });
      const score = () =>
        new PgSeasonScoringRepository(database).append({
          houseId,
          seasonId,
          entries: awards.map((award, index) => ({ ...award, id: id(973 + index) })),
          createdAt: startedAt,
          recordedAt: at,
          resultEventId: id(975),
          sourceEventId: id(976),
          sourceTopic: 'game.completed',
        });
      let nextId = 980;
      const commands = {
        join,
        leave: () =>
          attendance.leave(context, {
            nightId,
            eventId: id(977),
            scoringEventId: id(978),
            leftAt: at,
          }),
        qualify: () =>
          attendance.qualify({
            houseId,
            nightId,
            membershipId,
            attendanceId: id(970),
            scoringEventId: id(978),
            qualifiedAt: at,
            reason: 'completed_live_game',
          }),
        end: () =>
          nights.end(context, {
            nightId,
            eventId: id(979),
            at,
            settlementIds: { generate: () => id(nextId++) },
          }),
        host: () =>
          nights.assignHost(context, { nightId, hostMembershipId: membershipId, assignedAt: at }),
      };
      const [scored, changed] = await race('opponent', score, commands[operation]);
      await expect(scored).resolves.toMatchObject({ outcome: 'recorded' });
      await expect(changed).resolves.toMatchObject(
        operation === 'join'
          ? { joinedNow: true }
          : operation === 'leave' || operation === 'qualify'
            ? { scoringEventEmitted: true }
            : { changedNow: true },
      );
      if (operation === 'end') {
        await expect(attendance.readViewerAttendance(context, nightId)).resolves.toMatchObject({
          currentJoinedAt: null,
          qualifiedAt: at,
        });
      }
    },
  );

  it('[BM-033] [DR-NIGHT-02/05] emits one scoring event at 15 durable minutes', async () => {
    const clock = new FakeClock(startedAt);
    const attendance = new PgNightAttendanceRepository(database);
    const context = fakeAuthorizationContext({
      houseId: world.first.houseId,
      viewerId: world.first.nonOwner.userId,
    });

    await attendance.join(context, {
      attendanceId: id(970),
      eventId: id(969),
      nightId: nightIds[0],
      joinedAt: clock.now(),
    });
    clock.advance(899_000);
    await expect(
      attendance.qualify({
        houseId: world.first.houseId,
        nightId: nightIds[0],
        membershipId: world.first.nonOwner.membershipId,
        scoringEventId: id(971),
        qualifiedAt: clock.now(),
        reason: 'duration',
      }),
    ).resolves.toMatchObject({ scoringEventEmitted: false });
    expect(
      await database.query('select count(*)::int as count from outbox_events where topic=$1', [
        'night.attendance-qualified',
      ]),
    ).toMatchObject({ rows: [{ count: 0 }] });

    clock.advance(1_000);
    await expect(
      attendance.qualify({
        houseId: world.first.houseId,
        nightId: nightIds[0],
        membershipId: world.first.nonOwner.membershipId,
        scoringEventId: id(972),
        qualifiedAt: clock.now(),
        reason: 'duration',
      }),
    ).resolves.toMatchObject({
      accumulatedSeconds: 900,
      currentJoinedAt: new Date('2026-09-04T14:15:00.000Z'),
      qualifiedAt: new Date('2026-09-04T14:15:00.000Z'),
      qualificationReason: 'duration',
      scoringEventEmitted: true,
    });
    await expect(
      attendance.leave(context, {
        nightId: nightIds[0],
        eventId: id(968),
        scoringEventId: id(973),
        leftAt: clock.now(),
      }),
    ).resolves.toMatchObject({
      accumulatedSeconds: 900,
      scoringEventEmitted: false,
    });

    const event = await database.query(
      `select topic, aggregate_id::text as aggregate_id, house_id::text as house_id,
              sequence::text as sequence, payload
         from outbox_events where topic = 'night.attendance-qualified'`,
    );
    expect(event.rows).toEqual([
      {
        topic: 'night.attendance-qualified',
        aggregate_id: id(970),
        house_id: world.first.houseId,
        sequence: '1',
        payload: {
          membershipId: world.first.nonOwner.membershipId,
          nightId: nightIds[0],
          points: 1,
          qualificationReason: 'duration',
          seasonId,
          sourceKey: `night:${nightIds[0]}`,
          sourceKind: 'night_attendance',
        },
      },
    ]);
  });

  it('[BM-033] [BM-036] [DR-SCORE-08] keeps repeated joins/leaves unique and scores once', async () => {
    const clock = new FakeClock(startedAt);
    const repository = new PgNightAttendanceRepository(database);
    const context = fakeAuthorizationContext({
      houseId: world.first.houseId,
      viewerId: world.first.nonOwner.userId,
    });
    let nextId = 980;
    const join = () =>
      repository.join(context, {
        attendanceId: id(nextId++),
        eventId: id(nextId++),
        nightId: nightIds[0],
        joinedAt: clock.now(),
      });
    const leave = () =>
      repository.leave(context, {
        nightId: nightIds[0],
        eventId: id(nextId++),
        scoringEventId: id(nextId++),
        leftAt: clock.now(),
      });

    const first = await join();
    const repeated = await join();
    expect(repeated.attendanceId).toBe(first.attendanceId);
    expect(first.joinedNow).toBe(true);
    expect(repeated.joinedNow).toBe(false);
    clock.advance(600_000);
    await leave();
    await leave();
    await join();
    clock.advance(300_000);
    const thresholdLeaves = await Promise.all([leave(), leave()]);
    expect(thresholdLeaves.filter((result) => result?.scoringEventEmitted)).toHaveLength(1);
    await join();
    clock.advance(60_000);
    await leave();

    const attendance = await database.query(
      `select count(*)::int as count, max(accumulated_seconds)::int as accumulated_seconds
         from night_attendance where night_id=$1 and membership_id=$2`,
      [nightIds[0], world.first.nonOwner.membershipId],
    );
    const events = await database.query(
      "select count(*)::int as count from outbox_events where topic='night.attendance-qualified'",
    );
    const joinLeave = await database.query(
      `select kind, count(*)::int as count
         from night_attendance_events
        where night_id=$1 and membership_id=$2
        group by kind
        order by kind`,
      [nightIds[0], world.first.nonOwner.membershipId],
    );
    expect(attendance.rows).toEqual([{ count: 1, accumulated_seconds: 960 }]);
    expect(events.rows).toEqual([{ count: 1 }]);
    expect(joinLeave.rows).toEqual([
      { kind: 'join', count: 3 },
      { kind: 'leave', count: 3 },
    ]);
  });

  it('[BM-033] [DR-NIGHT-05] defines the completed-live-Game qualification seam', async () => {
    const repository = new PgNightAttendanceRepository(database);
    const context = fakeAuthorizationContext({
      houseId: world.first.houseId,
      viewerId: world.first.member.userId,
    });
    await repository.join(context, {
      attendanceId: id(990),
      eventId: id(989),
      nightId: nightIds[0],
      joinedAt: startedAt,
    });

    await expect(
      repository.qualify({
        houseId: world.first.houseId,
        nightId: nightIds[0],
        membershipId: world.first.member.membershipId,
        scoringEventId: id(991),
        qualifiedAt: startedAt,
        reason: 'completed_live_game',
      }),
    ).resolves.toMatchObject({
      qualificationReason: 'completed_live_game',
      scoringEventEmitted: true,
      sourceKey: `night:${nightIds[0]}`,
    });
    await expect(
      repository.qualify({
        houseId: world.first.houseId,
        nightId: nightIds[0],
        membershipId: world.first.member.membershipId,
        scoringEventId: id(992),
        qualifiedAt: startedAt,
        reason: 'completed_live_game',
      }),
    ).resolves.toMatchObject({ scoringEventEmitted: false });
  });

  it('[BM-033] [DR-NIGHT-05] counts a completed live Game for a player who never joined', async () => {
    const repository = new PgNightAttendanceRepository(database);
    const completedAt = new Date('2026-09-04T14:40:00.000Z');
    const liveGameId = id(1_010);
    await database.query(
      `insert into games
        (id, house_id, season_id, night_id, mode, state, white_membership_id,
         black_membership_id, clock_policy, white_clock_ms, black_clock_ms, result,
         result_reason, completed_at, created_at)
       values ($1, $2, $3, $4, 'live', 'completed', $5, $6,
               '{"kind":"live","initialMs":600000,"incrementMs":5000}', 1000, 2000,
               'white_win', 'resign', $7, $8)`,
      [
        liveGameId,
        world.first.houseId,
        seasonId,
        nightIds[0],
        world.first.member.membershipId,
        world.first.nonOwner.membershipId,
        completedAt,
        startedAt,
      ],
    );
    await expect(
      repository.readCompletedLiveGame({ houseId: world.first.houseId, gameId: liveGameId }),
    ).resolves.toEqual({
      houseId: world.first.houseId,
      gameId: liveGameId,
      nightId: nightIds[0],
      completedAt,
      membershipIds: [world.first.member.membershipId, world.first.nonOwner.membershipId],
    });
    await expect(
      repository.readCompletedLiveGame({ houseId: world.second.houseId, gameId: liveGameId }),
    ).resolves.toBeNull();

    // Bea pulled up a chair only after the flag fell; Ada never did
    await repository.join(
      fakeAuthorizationContext({
        houseId: world.first.houseId,
        viewerId: world.first.nonOwner.userId,
      }),
      {
        attendanceId: id(1_011),
        eventId: id(1_012),
        nightId: nightIds[0],
        joinedAt: new Date('2026-09-04T14:41:00.000Z'),
      },
    );
    const qualify = (membershipId: string, suffix: number) =>
      repository.qualify({
        houseId: world.first.houseId,
        nightId: nightIds[0],
        membershipId,
        attendanceId: id(suffix),
        scoringEventId: id(suffix + 1),
        qualifiedAt: completedAt,
        reason: 'completed_live_game',
      });

    await expect(qualify(world.first.member.membershipId, 1_020)).resolves.toMatchObject({
      attendanceId: id(1_020),
      firstJoinedAt: completedAt,
      currentJoinedAt: null,
      accumulatedSeconds: 0,
      qualifiedAt: completedAt,
      qualificationReason: 'completed_live_game',
      scoringEventEmitted: true,
    });
    await expect(qualify(world.first.nonOwner.membershipId, 1_022)).resolves.toMatchObject({
      attendanceId: id(1_011),
      currentJoinedAt: new Date('2026-09-04T14:41:00.000Z'),
      qualifiedAt: new Date('2026-09-04T14:41:00.000Z'),
      scoringEventEmitted: true,
    });
    await expect(qualify(world.first.member.membershipId, 1_024)).resolves.toMatchObject({
      scoringEventEmitted: false,
    });

    const scoring = await database.query(
      `select payload->>'membershipId' as membership_id, payload->>'qualificationReason' as reason
         from outbox_events where topic = 'night.attendance-qualified'
        order by payload->>'membershipId'`,
    );
    expect(scoring.rows).toEqual(
      [world.first.member.membershipId, world.first.nonOwner.membershipId]
        .sort()
        .map((membershipId) => ({ membership_id: membershipId, reason: 'completed_live_game' })),
    );
    const rows = await database.query(
      'select count(*)::int as count from night_attendance where night_id = $1',
      [nightIds[0]],
    );
    expect(rows.rows).toEqual([{ count: 2 }]);
  });

  it('[BM-033] [DR-NIGHT-05] creates no attendance on a scheduled Night or for a former Member', async () => {
    const repository = new PgNightAttendanceRepository(database);
    const qualifiedAt = new Date('2026-09-04T15:00:00.000Z');
    await expect(
      repository.qualify({
        houseId: world.first.houseId,
        nightId: nightIds[1],
        membershipId: world.first.member.membershipId,
        attendanceId: id(1_030),
        scoringEventId: id(1_031),
        qualifiedAt,
        reason: 'completed_live_game',
      }),
    ).resolves.toBeNull();
    await database.query(`update memberships set status = 'left', left_at = now() where id = $1`, [
      world.first.nonOwner.membershipId,
    ]);
    await expect(
      repository.qualify({
        houseId: world.first.houseId,
        nightId: nightIds[0],
        membershipId: world.first.nonOwner.membershipId,
        attendanceId: id(1_032),
        scoringEventId: id(1_033),
        qualifiedAt,
        reason: 'completed_live_game',
      }),
    ).resolves.toBeNull();
    await expect(
      database.query('select count(*)::int as count from night_attendance'),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });
  });

  it('[BM-036] [DR-NIGHT-02] refuses a join on a Night that is not live or by a former Member', async () => {
    const repository = new PgNightAttendanceRepository(database);
    const context = fakeAuthorizationContext({
      houseId: world.first.houseId,
      viewerId: world.first.nonOwner.userId,
    });
    const join = (nightId: string, attendanceId: string, eventId: string) =>
      repository.join(context, { attendanceId, eventId, nightId, joinedAt: startedAt });

    // nightIds[1] is still scheduled
    await expect(join(nightIds[1], id(1_040), id(1_041))).rejects.toMatchObject({
      code: 'not_found',
    });
    await database.query(`update house_nights set state = 'ended', ended_at = $2 where id = $1`, [
      nightIds[0],
      startedAt,
    ]);
    await expect(join(nightIds[0], id(1_042), id(1_043))).rejects.toMatchObject({
      code: 'not_found',
    });
    await database.query(`update house_nights set state = 'live', ended_at = null where id = $1`, [
      nightIds[0],
    ]);
    await database.query(`update memberships set status = 'left', left_at = now() where id = $1`, [
      world.first.nonOwner.membershipId,
    ]);
    await expect(join(nightIds[0], id(1_044), id(1_045))).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      database.query('select count(*)::int as count from night_attendance'),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });
    await expect(
      database.query('select count(*)::int as count from night_attendance_events'),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });
  });

  it('[BM-033] [DR-DELIV-01] rolls attendance back when its outbox append fails', async () => {
    const clock = new FakeClock(startedAt);
    const repository = new PgNightAttendanceRepository(database);
    const context = fakeAuthorizationContext({
      houseId: world.first.houseId,
      viewerId: world.first.nonOwner.userId,
    });
    await repository.join(context, {
      attendanceId: id(993),
      eventId: id(992),
      nightId: nightIds[0],
      joinedAt: clock.now(),
    });
    clock.advance(900_000);
    await database.query(
      `insert into outbox_events
        (id, topic, aggregate_id, sequence, house_id, payload, available_at, created_at)
       values ($1, 'test.conflict', $2, 1, $3, '{}'::jsonb, $4, $4)`,
      [id(994), id(995), world.first.houseId, startedAt],
    );

    await expect(
      repository.qualify({
        houseId: world.first.houseId,
        nightId: nightIds[0],
        membershipId: world.first.nonOwner.membershipId,
        scoringEventId: id(994),
        qualifiedAt: clock.now(),
        reason: 'duration',
      }),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      database.query(
        `select current_joined_at, accumulated_seconds, qualified_at
           from night_attendance where id=$1`,
        [id(993)],
      ),
    ).resolves.toMatchObject({
      rows: [{ current_joined_at: startedAt, accumulated_seconds: 0, qualified_at: null }],
    });
    await expect(
      repository.qualify({
        houseId: world.first.houseId,
        nightId: nightIds[0],
        membershipId: world.first.nonOwner.membershipId,
        scoringEventId: id(996),
        qualifiedAt: clock.now(),
        reason: 'duration',
      }),
    ).resolves.toMatchObject({ scoringEventEmitted: true });
  });

  it("[BM-033] [BM-036] [DR-SEC-01] denies another House's Member and Night pairing", async () => {
    const clock = new FakeClock(startedAt);
    const repository = new PgNightAttendanceRepository(database);
    const context = fakeAuthorizationContext({
      houseId: world.second.houseId,
      viewerId: world.second.member.userId,
    });

    await expect(
      repository.join(context, {
        attendanceId: id(997),
        eventId: id(996),
        nightId: nightIds[0],
        joinedAt: clock.now(),
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      repository.qualify({
        houseId: world.second.houseId,
        nightId: nightIds[0],
        membershipId: world.first.nonOwner.membershipId,
        scoringEventId: id(998),
        qualifiedAt: clock.now(),
        reason: 'completed_live_game',
      }),
    ).resolves.toBeNull();
    await expect(
      database.query('select count(*)::int as count from night_attendance'),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });
    await expect(
      database.query('select count(*)::int as count from night_attendance_events'),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });
  });

  it('[BM-036] concurrent first joins share one attendance row and one join event', async () => {
    const clock = new FakeClock(startedAt);
    const repository = new PgNightAttendanceRepository(database);
    const context = fakeAuthorizationContext({
      houseId: world.first.houseId,
      viewerId: world.first.nonOwner.userId,
    });

    const results = await Promise.all([
      repository.join(context, {
        attendanceId: id(930),
        eventId: id(931),
        nightId: nightIds[0],
        joinedAt: clock.now(),
      }),
      repository.join(context, {
        attendanceId: id(932),
        eventId: id(933),
        nightId: nightIds[0],
        joinedAt: clock.now(),
      }),
    ]);

    expect(new Set(results.map((result) => result.attendanceId)).size).toBe(1);
    expect(results.filter((result) => result.joinedNow)).toHaveLength(1);
    await expect(
      database.query(
        `select count(*)::int as count from night_attendance_events
          where night_id=$1 and membership_id=$2 and kind='join'`,
        [nightIds[0], world.first.nonOwner.membershipId],
      ),
    ).resolves.toMatchObject({ rows: [{ count: 1 }] });
  });

  it('[BM-036] [DR-NIGHT-02/05] accrues 15 minutes on leave and fires attendance once', async () => {
    const clock = new FakeClock(startedAt);
    const repository = new PgNightAttendanceRepository(database);
    const context = fakeAuthorizationContext({
      houseId: world.first.houseId,
      viewerId: world.first.nonOwner.userId,
    });

    const joined = await repository.join(context, {
      attendanceId: id(940),
      eventId: id(941),
      nightId: nightIds[0],
      joinedAt: clock.now(),
    });
    expect(joined).toMatchObject({
      joinedNow: true,
      firstJoinedAt: startedAt,
      currentJoinedAt: startedAt,
      lastLeftAt: null,
      accumulatedSeconds: 0,
    });

    clock.advance(900_000);
    const left = await repository.leave(context, {
      nightId: nightIds[0],
      eventId: id(942),
      scoringEventId: id(943),
      leftAt: clock.now(),
    });
    expect(left).toMatchObject({
      attendanceId: id(940),
      firstJoinedAt: startedAt,
      currentJoinedAt: null,
      lastLeftAt: new Date('2026-09-04T14:15:00.000Z'),
      accumulatedSeconds: 900,
      qualifiedAt: new Date('2026-09-04T14:15:00.000Z'),
      qualificationReason: 'duration',
      leftNow: true,
      scoringEventEmitted: true,
      sourceKey: `night:${nightIds[0]}`,
    });

    await expect(
      repository.leave(context, {
        nightId: nightIds[0],
        eventId: id(944),
        scoringEventId: id(945),
        leftAt: clock.now(),
      }),
    ).resolves.toMatchObject({ leftNow: false, scoringEventEmitted: false });

    const events = await database.query(
      `select kind, occurred_at
         from night_attendance_events
        where attendance_id=$1
        order by occurred_at, kind`,
      [id(940)],
    );
    const scoring = await database.query(
      "select count(*)::int as count from outbox_events where topic='night.attendance-qualified'",
    );
    const rows = await database.query(
      `select count(*)::int as count from night_attendance
        where night_id=$1 and membership_id=$2`,
      [nightIds[0], world.first.nonOwner.membershipId],
    );
    expect(events.rows).toEqual([
      { kind: 'join', occurred_at: startedAt },
      { kind: 'leave', occurred_at: new Date('2026-09-04T14:15:00.000Z') },
    ]);
    expect(scoring.rows).toEqual([{ count: 1 }]);
    expect(rows.rows).toEqual([{ count: 1 }]);
  });

  it('[BM-036] clamps skewed join, leave, and duration qualification timestamps', async () => {
    const repository = new PgNightAttendanceRepository(database);
    const context = fakeAuthorizationContext({
      houseId: world.first.houseId,
      viewerId: world.first.nonOwner.userId,
    });
    const earlierLeave = new Date(startedAt.getTime() - 500);
    const earlierRejoin = new Date(startedAt.getTime() - 1_000);

    await repository.join(context, {
      attendanceId: id(950),
      eventId: id(951),
      nightId: nightIds[0],
      joinedAt: startedAt,
    });
    await expect(
      repository.leave(context, {
        nightId: nightIds[0],
        eventId: id(952),
        scoringEventId: id(953),
        leftAt: earlierLeave,
      }),
    ).resolves.toMatchObject({
      leftNow: true,
      lastLeftAt: startedAt,
      accumulatedSeconds: 0,
      scoringEventEmitted: false,
    });
    await expect(
      repository.join(context, {
        attendanceId: id(954),
        eventId: id(955),
        nightId: nightIds[0],
        joinedAt: earlierRejoin,
      }),
    ).resolves.toMatchObject({
      joinedNow: true,
      firstJoinedAt: startedAt,
      currentJoinedAt: startedAt,
    });
    await expect(
      repository.qualify({
        houseId: world.first.houseId,
        nightId: nightIds[0],
        membershipId: world.first.nonOwner.membershipId,
        scoringEventId: id(956),
        qualifiedAt: earlierRejoin,
        reason: 'duration',
      }),
    ).resolves.toMatchObject({
      scoringEventEmitted: false,
      accumulatedSeconds: 0,
    });
  });

  it('[BM-036] clamps skewed rejoin to last_left_at so prior attendance time is not counted twice', async () => {
    const repository = new PgNightAttendanceRepository(database);
    const context = fakeAuthorizationContext({
      houseId: world.first.houseId,
      viewerId: world.first.nonOwner.userId,
    });
    const firstLeaveAt = new Date(startedAt.getTime() + 8 * 60_000);
    const skewedRejoinAt = new Date(startedAt.getTime() - 60_000);
    const secondLeaveAt = new Date(startedAt.getTime() + 9 * 60_000);

    await repository.join(context, {
      attendanceId: id(960),
      eventId: id(961),
      nightId: nightIds[0],
      joinedAt: startedAt,
    });
    await expect(
      repository.leave(context, {
        nightId: nightIds[0],
        eventId: id(962),
        scoringEventId: id(963),
        leftAt: firstLeaveAt,
      }),
    ).resolves.toMatchObject({
      leftNow: true,
      lastLeftAt: firstLeaveAt,
      accumulatedSeconds: 480,
      scoringEventEmitted: false,
    });
    await expect(
      repository.join(context, {
        attendanceId: id(964),
        eventId: id(965),
        nightId: nightIds[0],
        joinedAt: skewedRejoinAt,
      }),
    ).resolves.toMatchObject({
      joinedNow: true,
      firstJoinedAt: startedAt,
      currentJoinedAt: firstLeaveAt,
    });
    await expect(
      repository.leave(context, {
        nightId: nightIds[0],
        eventId: id(966),
        scoringEventId: id(967),
        leftAt: secondLeaveAt,
      }),
    ).resolves.toMatchObject({
      leftNow: true,
      lastLeftAt: secondLeaveAt,
      accumulatedSeconds: 540,
      qualifiedAt: null,
      scoringEventEmitted: false,
    });
  });

  it('[BM-036] locks memberships before seasons on Night join to match Season scoring', async () => {
    const repository = new PgNightAttendanceRepository(database);
    const context = fakeAuthorizationContext({
      houseId: world.first.houseId,
      viewerId: world.first.nonOwner.userId,
    });
    const blocker = await database.connect();
    try {
      const pidResult = await blocker.query<{ pid: number }>('select pg_backend_pid() as pid');
      const blockerPid = pidResult.rows[0]!.pid;
      await blocker.query('begin');
      await blocker.query('select id from memberships where id = $1 for update', [
        world.first.nonOwner.membershipId,
      ]);

      const joinOutcome = repository
        .join(context, {
          attendanceId: id(957),
          eventId: id(958),
          nightId: nightIds[0],
          joinedAt: startedAt,
        })
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );

      let blocked = false;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const waiting = await database.query(
          'select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))',
          [blockerPid],
        );
        if (waiting.rowCount !== 0) {
          blocked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true);

      await blocker.query('select 1 from seasons where id = $1 for update', [seasonId]);
      await blocker.query('commit');

      expect(await joinOutcome).toMatchObject({ value: { joinedNow: true } });
    } finally {
      await blocker.query('rollback').catch(() => undefined);
      blocker.release();
    }
  });
});
