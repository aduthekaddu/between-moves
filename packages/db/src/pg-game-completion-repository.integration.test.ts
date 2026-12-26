import type { GameCompletionInput } from '@between-moves/domain';
import { fakeAuthorizationContext } from '@between-moves/domain/testing';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { migrateDown, migrateUp } from './migrations';
import { PgGameCompletionRepository } from './pg-game-completion-repository';
import {
  resetTwoHousesWithMembers,
  twoHousesWithMembers,
  type TwoHousesWithMembers,
} from './testing';
import { requireTestDatabaseUrl } from './test-database';

const testDatabaseUrl = requireTestDatabaseUrl();
const migrationsDirectory = fileURLToPath(new URL('../migrations', import.meta.url));
const seasonId = '01941f29-7c00-7000-8000-000000000701';
const charterId = '01941f29-7c00-7000-8000-000000000702';
const gameId = '01941f29-7c00-7000-8000-000000000703';
const completedAt = new Date('2026-09-10T08:00:00.000Z');

function id(suffix: number): string {
  return `01941f29-7c00-7000-8000-${suffix.toString().padStart(12, '0')}`;
}

function input(
  command: number,
  targetGameId = gameId,
): GameCompletionInput & { readonly offerEventId: string } {
  return {
    gameId: targetGameId,
    clientCommandId: id(800 + command),
    completedEventId: id(900 + command * 2),
    analysisEventId: id(901 + command * 2),
    offerEventId: id(1_100 + command),
    completedAt: new Date(completedAt.getTime() + command * 1_000),
  };
}

function context(world: TwoHousesWithMembers, actor: 'white' | 'black' | 'spectator') {
  const viewerId =
    actor === 'white'
      ? world.first.member.userId
      : actor === 'black'
        ? world.first.nonOwner.userId
        : world.switchingMember.userId;
  return fakeAuthorizationContext({ viewerId, houseId: world.first.houseId });
}

async function createActiveGame(database: Pool, world: TwoHousesWithMembers): Promise<void> {
  await database.query(
    `insert into seasons (id, house_id, title, state, created_at, updated_at)
     values ($1,$2,'Completion season','draft',$3,$3)`,
    [seasonId, world.first.houseId, completedAt],
  );
  await database.query(
    `insert into season_charters
      (id, season_id, version, correspondence_pace_hours, night_recurrence, points_recipe,
       published_at, created_at)
     values ($1, $2, 1, 48, '{"weekday":5,"localTime":"19:30","count":4}', '{}', $3, $3)`,
    [charterId, seasonId, completedAt],
  );
  await database.query(
    `update seasons
        set state = 'active', starts_at = $2, ends_at = $3,
            published_charter_version = 1, updated_at = $2
      where id = $1`,
    [seasonId, completedAt, new Date('2026-10-08T08:00:00.000Z')],
  );
  await database.query(
    `insert into games
      (id, house_id, season_id, mode, state, white_membership_id, black_membership_id,
       clock_policy, move_due_at, created_at)
     values ($1,$2,$3,'correspondence','active',$4,$5,$6,$7,$7)`,
    [
      gameId,
      world.first.houseId,
      seasonId,
      world.first.member.membershipId,
      world.first.nonOwner.membershipId,
      { kind: 'correspondence', perMoveHours: 48 },
      completedAt,
    ],
  );
}

async function events(database: Pool) {
  return database.query(
    `select topic, sequence::text, payload from outbox_events
      where aggregate_id=$1 order by sequence`,
    [gameId],
  );
}

describe('PostgreSQL Game completion repository', () => {
  const database = new Pool({ connectionString: testDatabaseUrl, max: 8 });
  const repository = new PgGameCompletionRepository(database);
  let world: TwoHousesWithMembers;

  beforeEach(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await migrateUp(database, { migrationsDirectory });
    world = await twoHousesWithMembers(database);
    await createActiveGame(database, world);
  });

  afterAll(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await database.end();
  });

  it('resets the fixture after a resignation, so the same command starts fresh', async () => {
    const command = input(1);
    await repository.resign(context(world, 'white'), command);

    await resetTwoHousesWithMembers(database);
    const nextWorld = await twoHousesWithMembers(database);
    await createActiveGame(database, nextWorld);

    await expect(repository.resign(context(nextWorld, 'white'), command)).resolves.toMatchObject({
      completedNow: true,
      replayed: false,
    });
  });

  it('[BM-028] records the opponent as winner on resignation and emits both completion events', async () => {
    const command = input(1);

    await expect(repository.resign(context(world, 'white'), command)).resolves.toMatchObject({
      state: 'completed',
      result: 'black_win',
      resultReason: 'resign',
      completedAt: command.completedAt,
      completedNow: true,
    });
    await expect(
      database.query(
        `select state, result, result_reason, completed_at, version,
                season_completion_sequence::text
           from games where id=$1`,
        [gameId],
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          state: 'completed',
          result: 'black_win',
          result_reason: 'resign',
          completed_at: command.completedAt,
          version: 1,
          season_completion_sequence: '1',
        },
      ],
    });
    await expect(events(database)).resolves.toMatchObject({
      rows: [
        { topic: 'game.completed', sequence: '1', payload: { result: 'black_win' } },
        { topic: 'game.analysis-requested', sequence: '2', payload: { result: 'black_win' } },
      ],
    });
  });

  it.each([
    ['accept', 3, 'black_win', 'flag', 0],
    ['resign', 4, 'black_win', 'flag', 0],
    ['accept', 2, 'draw', 'agreement', 1000],
    ['resign', 2, 'white_win', 'resign', 1000],
  ] as const)(
    '[BM-041] settles the live clock on %s after %i seconds',
    async (action, seconds, result, resultReason, whiteMs) => {
      await database.query(
        `update games set mode='live', clock_policy=$2, white_clock_ms=3000,
        black_clock_ms=300000, turn_started_at=$3, move_due_at=null where id=$1`,
        [gameId, { kind: 'live', initialMs: 300_000, incrementMs: 2_000 }, completedAt],
      );
      const white = context(world, 'white');
      const black = context(world, 'black');
      if (action === 'accept') await repository.draw(black, { ...input(1), action: 'offer' });
      const submit = () =>
        action === 'accept'
          ? repository.draw(white, { ...input(seconds), action })
          : repository.resign(black, input(seconds));

      await expect(submit()).resolves.toMatchObject({ result, resultReason, completedNow: true });
      await expect(submit()).resolves.toMatchObject({
        result,
        resultReason,
        replayed: true,
        completedNow: false,
      });
      const game = await database.query(
        'select result, result_reason, white_clock_ms, black_clock_ms, turn_started_at from games where id=$1',
        [gameId],
      );
      expect(game.rows).toEqual([
        {
          result,
          result_reason: resultReason,
          white_clock_ms: whiteMs,
          black_clock_ms: 300_000,
          turn_started_at: null,
        },
      ]);
      const completion = (await events(database)).rows.filter(
        (row) => row.topic !== 'game.draw-offer-changed',
      );
      expect(completion).toMatchObject([
        { topic: 'game.completed', payload: { result, resultReason } },
        { topic: 'game.analysis-requested', payload: { result, resultReason } },
      ]);
    },
  );

  it('[BM-041] records a drawn flag when only a king has time left', async () => {
    await database.query(
      `update games set mode='live', clock_policy=$2, white_clock_ms=3000,
        black_clock_ms=300000, turn_started_at=$3, move_due_at=null, initial_fen=$4, current_fen=$4 where id=$1`,
      [
        gameId,
        { kind: 'live', initialMs: 300_000, incrementMs: 2_000 },
        completedAt,
        '7k/8/8/8/8/8/P7/7K w - - 0 1',
      ],
    );
    const result = await repository.resign(context(world, 'white'), input(3));
    expect(result).toMatchObject({ result: 'draw', resultReason: 'flag' });
    expect((await events(database)).rows).toMatchObject([
      { payload: { result: 'draw', resultReason: 'flag' } },
      { payload: { result: 'draw', resultReason: 'flag' } },
    ]);
  });

  describe('claiming a flag', () => {
    async function startLiveClock() {
      await database.query(
        `update games set mode='live', clock_policy=$2, white_clock_ms=3000,
          black_clock_ms=300000, turn_started_at=$3, move_due_at=null where id=$1`,
        [gameId, { kind: 'live', initialMs: 300_000, incrementMs: 2_000 }, completedAt],
      );
    }

    it('[BM-041] ends the Game for the opponent of a player who ran out of time', async () => {
      await startLiveClock();
      const claim = () => repository.claimFlag(context(world, 'black'), input(3));

      const flagged = { state: 'completed', result: 'black_win', resultReason: 'flag' };
      await expect(claim()).resolves.toMatchObject({ ...flagged, completedNow: true });
      await expect(claim()).resolves.toMatchObject({ ...flagged, replayed: true });
      expect(
        (
          await database.query(
            'select state, white_clock_ms, black_clock_ms, turn_started_at from games where id=$1',
            [gameId],
          )
        ).rows,
      ).toEqual([
        {
          state: 'completed',
          white_clock_ms: 0,
          black_clock_ms: 300_000,
          turn_started_at: null,
        },
      ]);
      expect((await events(database)).rows).toMatchObject([
        { topic: 'game.completed', payload: { result: 'black_win', resultReason: 'flag' } },
        { topic: 'game.analysis-requested' },
      ]);
    });

    it('[BM-041] refuses a claim while the clock still has time', async () => {
      await startLiveClock();
      await expect(repository.claimFlag(context(world, 'black'), input(2))).rejects.toMatchObject({
        code: 'conflict',
      });
      expect(
        (await database.query('select state, white_clock_ms from games where id=$1', [gameId]))
          .rows,
      ).toEqual([{ state: 'active', white_clock_ms: 3_000 }]);
      expect((await events(database)).rows).toEqual([]);
    });

    it('[BM-041] ends the Game once when both boards claim the same flag', async () => {
      await startLiveClock();
      const claims = await Promise.allSettled([
        repository.claimFlag(context(world, 'white'), input(3)),
        repository.claimFlag(context(world, 'black'), input(4)),
      ]);
      expect(claims.map((claim) => claim.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect((await events(database)).rows).toHaveLength(2);
    });

    it('[BM-041] keeps the result when the flag migration is rolled back and applied again', async () => {
      await startLiveClock();
      await repository.claimFlag(context(world, 'black'), input(3));

      let reverted: string[] = [];
      while (!reverted.includes('0031_flag_command')) {
        reverted = await migrateDown(database, { migrationsDirectory });
        expect(reverted).toHaveLength(1);
      }
      expect((await database.query('select action from game_lifecycle_commands')).rows).toEqual([]);
      const recordFlag = () =>
        database.query(
          `insert into game_lifecycle_commands
            (client_command_id, game_id, house_id, actor_membership_id, action, command_ply,
             outcome, created_at)
           values ($1,$2,$3,$4,'flag',0,'{}',$5)`,
          [id(890), gameId, world.first.houseId, world.first.nonOwner.membershipId, completedAt],
        );
      await expect(recordFlag()).rejects.toMatchObject({
        constraint: 'game_lifecycle_commands_action_check',
      });

      await migrateUp(database, { migrationsDirectory });
      await expect(recordFlag()).resolves.toMatchObject({ rowCount: 1 });
      expect(
        (
          await database.query('select state, result, result_reason from games where id=$1', [
            gameId,
          ])
        ).rows,
      ).toEqual([{ state: 'completed', result: 'black_win', result_reason: 'flag' }]);
    });

    it('[BM-041] takes no claim from a spectator or on a correspondence Game', async () => {
      await expect(repository.claimFlag(context(world, 'black'), input(3))).rejects.toMatchObject({
        code: 'conflict',
      });
      await startLiveClock();
      await expect(
        repository.claimFlag(context(world, 'spectator'), input(4)),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
    });
  });

  it('[BM-034] serializes concurrent Game completions into a durable Season order', async () => {
    const secondGameId = id(704);
    await database.query(
      `insert into games
        (id, house_id, season_id, mode, state, white_membership_id, black_membership_id,
         clock_policy, move_due_at, created_at)
       select $1, house_id, season_id, mode, state, white_membership_id, black_membership_id,
              clock_policy, move_due_at, created_at
         from games where id=$2`,
      [secondGameId, gameId],
    );

    await Promise.all([
      repository.resign(context(world, 'white'), input(20, gameId)),
      repository.resign(context(world, 'white'), input(21, secondGameId)),
    ]);

    await expect(
      database.query(
        `select season_completion_sequence::text as value
           from games where id in ($1,$2)
          order by season_completion_sequence`,
        [gameId, secondGameId],
      ),
    ).resolves.toMatchObject({ rows: [{ value: '1' }, { value: '2' }] });
  });

  it('[BM-028] [DR-DRAW-01/02] records and accepts a draw offer atomically', async () => {
    const offer = input(2);
    const accept = input(3);

    await expect(
      repository.draw(context(world, 'black'), { ...offer, action: 'offer' }),
    ).resolves.toMatchObject({
      state: 'active',
      pendingDrawOffer: { offeringMembershipId: world.first.nonOwner.membershipId, ply: 0 },
    });
    await expect(
      repository.draw(context(world, 'white'), { ...accept, action: 'accept' }),
    ).resolves.toMatchObject({
      state: 'completed',
      result: 'draw',
      resultReason: 'agreement',
      pendingDrawOffer: null,
      completedNow: true,
    });
    // the offer notice takes the Game's next sequence, so completion follows it
    await expect(events(database)).resolves.toMatchObject({
      rows: [
        {
          topic: 'game.draw-offer-changed',
          sequence: '1',
          payload: {
            change: 'offered',
            offeringMembershipId: world.first.nonOwner.membershipId,
            ply: 0,
          },
        },
        { topic: 'game.completed', sequence: '2', payload: { resultReason: 'agreement' } },
        {
          topic: 'game.analysis-requested',
          sequence: '3',
          payload: { resultReason: 'agreement' },
        },
      ],
    });
  });

  it('[BM-028] makes lifecycle commands idempotent without duplicating events', async () => {
    const command = input(4);
    const first = await repository.resign(context(world, 'black'), command);
    const replay = await repository.resign(context(world, 'black'), command);

    expect(first).toMatchObject({ result: 'white_win', completedNow: true, replayed: false });
    expect(replay).toMatchObject({ result: 'white_win', completedNow: false, replayed: true });
    await expect(events(database)).resolves.toMatchObject({ rowCount: 2 });
  });

  it('[BM-028] [DR-DRAW-02] replays the original offer after the Game advances', async () => {
    const command = input(13);
    const offered = await repository.draw(context(world, 'black'), {
      ...command,
      action: 'offer',
    });
    await database.query(
      `update games
          set current_ply=1, side_to_move='black', version=version+1,
              draw_offer_membership_id=null, draw_offer_ply=null
        where id=$1`,
      [gameId],
    );

    const replayed = await repository.draw(context(world, 'black'), {
      ...command,
      action: 'offer',
    });

    expect(replayed).toEqual({ ...offered, completedNow: false, replayed: true });
  });

  it('[BM-028] rolls back the result and command when completion event insertion fails', async () => {
    const command = input(10);
    await database.query(
      `insert into outbox_events
        (id, topic, aggregate_id, sequence, house_id, payload, available_at, created_at)
       values ($1,'seed.event',$2,1,null,'{}',$3,$3)`,
      [command.completedEventId, id(1_900), command.completedAt],
    );

    await expect(repository.resign(context(world, 'white'), command)).rejects.toMatchObject({
      code: '23505',
    });
    await expect(
      database.query(
        `select g.state, g.result,
                (select count(*)::int from game_lifecycle_commands c where c.game_id=g.id) commands,
                (select count(*)::int from outbox_events o where o.aggregate_id=g.id) events
           from games g where g.id=$1`,
        [gameId],
      ),
    ).resolves.toMatchObject({
      rows: [{ state: 'active', result: null, commands: 0, events: 0 }],
    });
  });

  it.each(['waiting', 'cancelled'])(
    'rejects resignation and draw commands on a %s Game with one seat',
    async (state) => {
      await database.query(
        'update games set state=$2, black_membership_id=null, move_due_at=null where id=$1',
        [gameId, state],
      );
      const creator = context(world, 'white');
      await expect(repository.resign(creator, input(50))).rejects.toMatchObject({
        code: 'conflict',
      });
      for (const action of ['offer', 'accept', 'decline'] as const) {
        await expect(repository.draw(creator, { ...input(51), action })).rejects.toMatchObject({
          code: 'conflict',
        });
      }
      await expect(repository.resign(context(world, 'spectator'), input(52))).rejects.toMatchObject(
        {
          code: 'authorization_denied',
        },
      );
      await expect(events(database)).resolves.toMatchObject({ rowCount: 0 });
    },
  );

  it('[BM-028] [DR-SEC-01] denies non-seated and cross-House lifecycle commands', async () => {
    await expect(repository.resign(context(world, 'spectator'), input(5))).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await expect(
      repository.draw(context(world, 'spectator'), { ...input(11), action: 'offer' }),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await expect(
      repository.draw(context(world, 'spectator'), { ...input(12), action: 'accept' }),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    const otherHouse = fakeAuthorizationContext({
      viewerId: world.second.member.userId,
      houseId: world.second.houseId,
    });
    await expect(repository.resign(otherHouse, input(6))).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(events(database)).resolves.toMatchObject({ rowCount: 0 });
  });

  it('[BM-028] [DR-DRAW-02] rejects self-acceptance and acceptance without an offer', async () => {
    await expect(
      repository.draw(context(world, 'white'), { ...input(7), action: 'accept' }),
    ).rejects.toMatchObject({ code: 'move_conflict' });
    await repository.draw(context(world, 'black'), { ...input(8), action: 'offer' });
    await expect(
      repository.draw(context(world, 'black'), { ...input(9), action: 'accept' }),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
  });

  it('[BM-028] [DR-DRAW-02] declines an offer, announces it, and allows one offer per Move', async () => {
    await repository.draw(context(world, 'black'), { ...input(30), action: 'offer' });
    await expect(
      database.query('select version, current_ply from games where id=$1', [gameId]),
    ).resolves.toMatchObject({ rows: [{ version: 1, current_ply: 0 }] });
    await repository.draw(context(world, 'black'), { ...input(34), action: 'offer' });
    const decline = input(31);

    await expect(
      repository.draw(context(world, 'white'), { ...decline, action: 'decline' }),
    ).resolves.toMatchObject({ state: 'active', pendingDrawOffer: null, replayed: false });
    await expect(
      repository.draw(context(world, 'white'), { ...decline, action: 'decline' }),
    ).resolves.toMatchObject({ state: 'active', pendingDrawOffer: null, replayed: true });
    await expect(
      database.query(
        `select draw_offer_membership_id, draw_offer_ply, outbox_sequence::text, version, current_ply
           from games where id=$1`,
        [gameId],
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          draw_offer_membership_id: null,
          draw_offer_ply: null,
          outbox_sequence: '2',
          version: 2,
          current_ply: 0,
        },
      ],
    });
    await expect(events(database)).resolves.toMatchObject({
      rows: [
        { topic: 'game.draw-offer-changed', sequence: '1', payload: { change: 'offered' } },
        {
          topic: 'game.draw-offer-changed',
          sequence: '2',
          payload: {
            change: 'declined',
            offeringMembershipId: world.first.nonOwner.membershipId,
            ply: 0,
          },
        },
      ],
    });

    await expect(
      repository.draw(context(world, 'black'), { ...input(32), action: 'offer' }),
    ).rejects.toMatchObject({ code: 'conflict' });

    // after White and then Black move, it is White's turn again and Black may offer anew
    await database.query(
      `update games set current_ply=2, side_to_move='white', version=version+2 where id=$1`,
      [gameId],
    );
    await expect(
      repository.draw(context(world, 'black'), { ...input(33), action: 'offer' }),
    ).resolves.toMatchObject({
      pendingDrawOffer: { offeringMembershipId: world.first.nonOwner.membershipId, ply: 2 },
    });
  });

  it('[BM-028] [DR-DRAW-02] lets only the opponent decline a pending offer', async () => {
    await expect(
      repository.draw(context(world, 'white'), { ...input(40), action: 'decline' }),
    ).rejects.toMatchObject({ code: 'move_conflict' });
    await repository.draw(context(world, 'black'), { ...input(41), action: 'offer' });
    await expect(
      repository.draw(context(world, 'black'), { ...input(42), action: 'decline' }),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await expect(
      repository.draw(context(world, 'spectator'), { ...input(43), action: 'decline' }),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await expect(
      database.query(
        `select count(*)::int as count from game_lifecycle_commands where action='draw_decline'`,
      ),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });
  });
});
