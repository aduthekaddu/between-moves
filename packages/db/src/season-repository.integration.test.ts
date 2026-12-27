import type { AuthorizationContext } from '@between-moves/domain';
import { fakeAuthorizationContext } from '@between-moves/domain/testing';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { migrateDown, migrateUp } from './migrations';
import { PgSeasonRepository } from './pg-season-repository';
import { twoHousesWithMembers, type TwoHousesWithMembers } from './testing';
import { requireTestDatabaseUrl } from './test-database';

const testDatabaseUrl = requireTestDatabaseUrl();
const migrationsDirectory = fileURLToPath(new URL('../migrations', import.meta.url));
const firstSeasonId = '01941f29-7c00-7000-8000-000000000801';
const secondSeasonId = '01941f29-7c00-7000-8000-000000000802';
const firstCharterId = '01941f29-7c00-7000-8000-000000000811';
const secondCharterId = '01941f29-7c00-7000-8000-000000000812';
const nightIds = [
  '01941f29-7c00-7000-8000-000000000821',
  '01941f29-7c00-7000-8000-000000000822',
  '01941f29-7c00-7000-8000-000000000823',
  '01941f29-7c00-7000-8000-000000000824',
] as const;
const otherNightIds = [
  '01941f29-7c00-7000-8000-000000000825',
  '01941f29-7c00-7000-8000-000000000826',
  '01941f29-7c00-7000-8000-000000000827',
  '01941f29-7c00-7000-8000-000000000828',
] as const;
const createdAt = new Date('2026-09-01T12:00:00.000Z');
const startsAt = new Date('2026-09-04T12:00:00.000Z');
const endsAt = new Date('2026-10-02T12:00:00.000Z');
const nightRecurrence = { weekday: 5, localTime: '19:30', count: 4 } as const;
const pointsRecipe = {
  completedGame: 1,
  win: 2,
  draw: 1,
  nightAttendance: 1,
  publishedPuzzle: 1,
  caps: { games: 8, nights: 4, puzzles: 2 },
} as const;

function contextFor(house: TwoHousesWithMembers['first']): AuthorizationContext {
  return fakeAuthorizationContext({ viewerId: house.member.userId, houseId: house.houseId });
}

async function prepareDraft(
  repository: PgSeasonRepository,
  context: AuthorizationContext,
  seasonId: string,
  charterId: string,
) {
  await repository.draft(context, {
    seasonId,
    title: 'Autumn tables',
    idempotencyKey: null,
    createdAt,
  });
  await prepareCharter(repository, context, seasonId, charterId);
}

async function prepareCharter(
  repository: PgSeasonRepository,
  context: AuthorizationContext,
  seasonId: string,
  charterId: string,
) {
  await repository.draftCharter(context, {
    charterId,
    seasonId,
    correspondencePaceHours: 24,
    nightRecurrence,
    pointsRecipe,
    createdAt,
  });
}

describe('PostgreSQL Season repository', () => {
  const database = new Pool({ connectionString: testDatabaseUrl, max: 8 });
  const repository = new PgSeasonRepository(database);
  let world: TwoHousesWithMembers;

  beforeEach(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await migrateUp(database, { migrationsDirectory });
    world = await twoHousesWithMembers(database);
  });

  afterAll(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await database.end();
  });

  async function competingDraft(context: AuthorizationContext) {
    await database.query(
      `insert into seasons (id, house_id, title, state, created_at, updated_at)
       values ($1, $2, 'Older draft', 'draft', $3, $3)`,
      [secondSeasonId, context.houseId, createdAt],
    );
    await prepareCharter(repository, context, secondSeasonId, secondCharterId);
  }

  it('admits one of two simultaneous draft requests for the same House', async () => {
    const context = contextFor(world.first);
    const attempts = await Promise.allSettled(
      [firstSeasonId, secondSeasonId].map((seasonId) =>
        repository.draft(context, {
          seasonId,
          title: 'Autumn tables',
          idempotencyKey: seasonId,
          createdAt,
        }),
      ),
    );

    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find((attempt) => attempt.status === 'rejected')).toMatchObject({
      reason: { code: 'conflict' },
    });
  });

  it('keeps a legacy draft out of renewal and rejects replays after publication', async () => {
    const context = contextFor(world.first);
    const draft = {
      seasonId: firstSeasonId,
      title: 'Autumn tables',
      idempotencyKey: 'first-draft',
      createdAt,
    };
    await repository.draft(context, draft);
    await prepareCharter(repository, context, firstSeasonId, firstCharterId);
    await competingDraft(context);
    await repository.publish(context, {
      seasonId: firstSeasonId,
      title: draft.title,
      startsAt,
      endsAt,
      publishedAt: createdAt,
      nightIds,
    });
    await repository.beginClosing(context, {
      seasonId: firstSeasonId,
      closingAt: endsAt,
      closingEventId: '01941f29-7c00-7000-8000-000000000831',
    });
    await expect(repository.draft(context, draft)).rejects.toMatchObject({ code: 'conflict' });
    await repository.finalize(context, { seasonId: firstSeasonId, closedAt: endsAt });
    await expect(repository.draft(context, draft)).rejects.toMatchObject({ code: 'conflict' });
    await expect(repository.readCurrent(context)).resolves.toBeNull();
    await expect(
      repository.publish(context, {
        seasonId: secondSeasonId,
        title: 'Old title',
        startsAt,
        endsAt,
        publishedAt: createdAt,
        nightIds: otherNightIds,
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
    const renewal = {
      seasonId: '01941f29-7c00-7000-8000-000000000803',
      title: 'Winter tables',
      idempotencyKey: 'winter',
      createdAt: endsAt,
    };
    await repository.draft(context, renewal);
    await expect(repository.readCurrent(context)).resolves.toMatchObject({
      seasonId: renewal.seasonId,
      title: renewal.title,
      state: 'draft',
    });
  });

  it('[BM-018] [DR-SEASON-01..05] drafts, versions, and atomically publishes a Charter', async () => {
    const context = contextFor(world.first);
    await expect(
      repository.draft(context, {
        seasonId: firstSeasonId,
        title: 'Autumn tables',
        idempotencyKey: 'draft-first',
        createdAt,
      }),
    ).resolves.toEqual({
      seasonId: firstSeasonId,
      houseId: world.first.houseId,
      state: 'draft',
      createdNow: true,
    });
    await expect(
      repository.draft(context, {
        seasonId: secondSeasonId,
        title: 'Autumn tables',
        idempotencyKey: 'draft-first',
        createdAt,
      }),
    ).resolves.toEqual({
      seasonId: firstSeasonId,
      houseId: world.first.houseId,
      state: 'draft',
      createdNow: false,
    });
    await expect(
      repository.draft(context, {
        seasonId: secondSeasonId,
        title: 'A different draft',
        idempotencyKey: 'draft-first',
        createdAt,
      }),
    ).rejects.toEqual(expect.objectContaining({ code: 'idempotency_conflict' }));
    await expect(
      repository.draftCharter(context, {
        charterId: firstCharterId,
        seasonId: firstSeasonId,
        correspondencePaceHours: 24,
        nightRecurrence,
        pointsRecipe,
        createdAt,
      }),
    ).resolves.toEqual({ seasonId: firstSeasonId, version: 1 });
    await expect(
      repository.draftCharter(context, {
        charterId: secondCharterId,
        seasonId: firstSeasonId,
        correspondencePaceHours: 48,
        nightRecurrence: { ...nightRecurrence, localTime: '20:00' },
        pointsRecipe,
        createdAt,
      }),
    ).resolves.toEqual({ seasonId: firstSeasonId, version: 2 });

    await expect(
      repository.publish(context, {
        seasonId: firstSeasonId,
        title: 'Published Autumn tables',
        startsAt,
        endsAt,
        publishedAt: createdAt,
        nightIds,
      }),
    ).resolves.toEqual({
      seasonId: firstSeasonId,
      houseId: world.first.houseId,
      state: 'active',
      publishedCharterVersion: 2,
      activatedNow: true,
      actorMembershipId: world.first.member.membershipId,
    });
    await expect(
      repository.publish(context, {
        seasonId: firstSeasonId,
        title: 'Ignored replay title',
        startsAt,
        endsAt,
        publishedAt: new Date('2026-09-01T12:01:00.000Z'),
        nightIds,
      }),
    ).resolves.toEqual({
      seasonId: firstSeasonId,
      houseId: world.first.houseId,
      state: 'active',
      publishedCharterVersion: 2,
      activatedNow: false,
      actorMembershipId: world.first.member.membershipId,
    });
    await expect(
      repository.draft(context, {
        seasonId: secondSeasonId,
        title: 'Autumn tables',
        idempotencyKey: 'draft-first',
        createdAt,
      }),
    ).rejects.toMatchObject({ code: 'conflict' });

    const persisted = await database.query(
      `select s.state, s.starts_at, s.ends_at, s.published_charter_version,
              c.version, c.correspondence_pace_hours, c.published_at, c.points_recipe
         from seasons s
         join season_charters c
           on c.season_id = s.id and c.version = s.published_charter_version
        where s.id = $1`,
      [firstSeasonId],
    );
    expect(persisted.rows).toEqual([
      {
        state: 'active',
        starts_at: startsAt,
        ends_at: endsAt,
        published_charter_version: 2,
        version: 2,
        correspondence_pace_hours: 48,
        published_at: createdAt,
        points_recipe: pointsRecipe,
      },
    ]);
    const nights = await database.query<{ count: number }>(
      'select count(*)::integer as count from house_nights where season_id = $1',
      [firstSeasonId],
    );
    expect(nights.rows).toEqual([{ count: 4 }]);

    await expect(repository.readCurrent(context)).resolves.toEqual({
      seasonId: firstSeasonId,
      title: 'Published Autumn tables',
      state: 'active',
      startsAt,
      endsAt,
      charter: {
        version: 2,
        correspondencePaceHours: 48,
        nightRecurrence: { ...nightRecurrence, localTime: '20:00' },
        pointsRecipe,
      },
    });
  });

  it('[BM-018] refuses a Charter draft once the House is deleted', async () => {
    const context = contextFor(world.first);
    await repository.draft(context, {
      seasonId: firstSeasonId,
      title: 'Autumn tables',
      idempotencyKey: null,
      createdAt,
    });
    await database.query("update houses set status = 'deleted', deleted_at = $2 where id = $1", [
      world.first.houseId,
      createdAt,
    ]);

    await expect(
      prepareCharter(repository, context, firstSeasonId, firstCharterId),
    ).rejects.toMatchObject({ code: 'not_found' });
    const saved = await database.query('select 1 from season_charters');
    expect(saved.rowCount).toBe(0);
  });

  it('[BM-019] returns no current Season for another House', async () => {
    await prepareDraft(repository, contextFor(world.first), firstSeasonId, firstCharterId);

    await expect(repository.readCurrent(contextFor(world.second))).resolves.toBeNull();
  });

  describe.each([
    { timeZone: 'Pacific/Pago_Pago', offsetMinutes: -660 },
    { timeZone: 'Pacific/Kiritimati', offsetMinutes: 840 },
    { timeZone: 'Asia/Kolkata', offsetMinutes: 330 },
    { timeZone: 'UTC', offsetMinutes: 0 },
  ])('opening a Season in $timeZone', ({ timeZone, offsetMinutes }) => {
    const local = (minute: string) =>
      new Date(Date.parse(`${minute}:00.000Z`) - offsetMinutes * 60_000);
    const window = (date: string) => {
      const start = local(`${date}T00:00`);
      return { startsAt: start, endsAt: new Date(start.getTime() + 28 * 86_400_000) };
    };
    const fridayNights = [
      local('2026-09-11T19:30'),
      local('2026-09-18T19:30'),
      local('2026-09-25T19:30'),
      local('2026-10-02T19:30'),
    ];

    async function nightsOf(seasonId: string): Promise<Date[]> {
      const nights = await database.query<{ scheduled_start: Date }>(
        'select scheduled_start from house_nights where season_id = $1 order by scheduled_start',
        [seasonId],
      );
      return nights.rows.map(({ scheduled_start }) => scheduled_start);
    }

    beforeEach(async () => {
      await database.query('update houses set time_zone = $2 where id = $1', [
        world.first.houseId,
        timeZone,
      ]);
    });

    it('[BM-019] opens on a non-Night day with four Nights inside the Season', async () => {
      const context = contextFor(world.first);
      await prepareDraft(repository, context, firstSeasonId, firstCharterId);
      const saturday = window('2026-09-05');

      await expect(
        repository.publish(context, {
          seasonId: firstSeasonId,
          title: 'Autumn tables',
          ...saturday,
          publishedAt: local('2026-09-05T10:00'),
          nightIds,
        }),
      ).resolves.toMatchObject({ state: 'active', activatedNow: true });
      const nights = await nightsOf(firstSeasonId);
      expect(nights).toEqual(fridayNights);
      expect(nights.every((night) => night >= saturday.startsAt && night < saturday.endsAt)).toBe(
        true,
      );
    });

    it('[BM-019] keeps the Season in draft after its first Night started and names the date that works', async () => {
      const context = contextFor(world.first);
      await prepareDraft(repository, context, firstSeasonId, firstCharterId);
      const opening = {
        seasonId: firstSeasonId,
        title: 'Autumn tables',
        ...window('2026-09-04'),
        publishedAt: local('2026-09-04T20:00'),
        nightIds,
      };

      await expect(repository.publish(context, opening)).rejects.toMatchObject({
        code: 'validation_failed',
        message: 'The first Night has already started. Choose a start date of 5 September 2026.',
      });
      await expect(repository.readCurrent(context)).resolves.toMatchObject({
        state: 'draft',
        startsAt: null,
        endsAt: null,
      });
      const draft = await database.query(
        `select published_at,
                (select count(*)::int from house_nights where season_id = $1) as nights
           from season_charters where season_id = $1`,
        [firstSeasonId],
      );
      expect(draft.rows).toEqual([{ published_at: null, nights: 0 }]);

      await expect(
        repository.publish(context, { ...opening, ...window('2026-09-05') }),
      ).resolves.toMatchObject({ state: 'active', publishedCharterVersion: 1, activatedNow: true });
      await expect(nightsOf(firstSeasonId)).resolves.toEqual(fridayNights);
    });
  });

  it('[BM-019] [DR-SEC-01] rechecks active membership on the current Season read', async () => {
    await prepareDraft(repository, contextFor(world.first), firstSeasonId, firstCharterId);
    const memberContext = fakeAuthorizationContext({
      viewerId: world.first.nonOwner.userId,
      houseId: world.first.houseId,
    });
    await expect(repository.readCurrent(memberContext)).resolves.toMatchObject({
      seasonId: firstSeasonId,
    });

    await database.query(
      `update memberships set status = 'removed', left_at = $2, updated_at = $2 where id = $1`,
      [world.first.nonOwner.membershipId, createdAt],
    );

    await expect(repository.readCurrent(memberContext)).resolves.toBeNull();
  });

  it('[BM-018] [DR-SEASON-04] rejects a second active Season in the same House', async () => {
    const context = contextFor(world.first);
    await prepareDraft(repository, context, firstSeasonId, firstCharterId);
    await competingDraft(context);
    await repository.publish(context, {
      seasonId: firstSeasonId,
      title: 'First',
      startsAt,
      endsAt,
      publishedAt: createdAt,
      nightIds,
    });

    await expect(
      repository.publish(context, {
        seasonId: secondSeasonId,
        title: 'Second',
        startsAt,
        endsAt,
        publishedAt: createdAt,
        nightIds: otherNightIds,
      }),
    ).rejects.toEqual(expect.objectContaining({ code: 'conflict' }));
  });

  it('[BM-018] [DR-SEASON-04] permits at most one concurrent activation per House', async () => {
    const context = contextFor(world.first);
    await prepareDraft(repository, context, firstSeasonId, firstCharterId);
    await competingDraft(context);

    const attempts = await Promise.allSettled([
      repository.publish(context, {
        seasonId: firstSeasonId,
        title: 'First',
        startsAt,
        endsAt,
        publishedAt: createdAt,
        nightIds,
      }),
      repository.publish(context, {
        seasonId: secondSeasonId,
        title: 'Second',
        startsAt,
        endsAt,
        publishedAt: createdAt,
        nightIds: otherNightIds,
      }),
    ]);
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.filter((attempt) => attempt.status === 'rejected')).toHaveLength(1);
    const active = await database.query<{ count: number }>(
      `select count(*)::integer as count
         from seasons
        where house_id = $1 and state in ('active', 'closing')`,
      [world.first.houseId],
    );
    expect(active.rows).toEqual([{ count: 1 }]);
  });

  it('[BM-018] [DR-SEC-01] cannot mutate a Season through another House context', async () => {
    const firstContext = contextFor(world.first);
    const secondContext = contextFor(world.second);
    await prepareDraft(repository, firstContext, firstSeasonId, firstCharterId);

    await expect(
      repository.draftCharter(secondContext, {
        charterId: secondCharterId,
        seasonId: firstSeasonId,
        correspondencePaceHours: 48,
        nightRecurrence,
        pointsRecipe,
        createdAt,
      }),
    ).rejects.toEqual(expect.objectContaining({ code: 'not_found' }));
    await expect(
      repository.publish(secondContext, {
        seasonId: firstSeasonId,
        title: 'Crossed',
        startsAt,
        endsAt,
        publishedAt: createdAt,
        nightIds,
      }),
    ).rejects.toEqual(expect.objectContaining({ code: 'not_found' }));

    const row = await database.query('select state, title from seasons where id = $1', [
      firstSeasonId,
    ]);
    expect(row.rows).toEqual([{ state: 'draft', title: 'Autumn tables' }]);
  });

  it('[BM-018] [DR-PERM-01] rejects a Member even with a matching House context', async () => {
    const memberContext = fakeAuthorizationContext({
      viewerId: world.first.nonOwner.userId,
      houseId: world.first.houseId,
    });
    await expect(
      repository.draft(memberContext, {
        seasonId: firstSeasonId,
        title: 'Nope',
        idempotencyKey: null,
        createdAt,
      }),
    ).rejects.toEqual(expect.objectContaining({ code: 'not_found' }));
  });

  it('[BM-018] [DR-SEASON-04] concurrent transactions are arbitrated by the partial index', async () => {
    const context = contextFor(world.first);
    await prepareDraft(repository, context, firstSeasonId, firstCharterId);
    await competingDraft(context);
    const first = await database.connect();
    const second = await database.connect();
    const activate = `update seasons
                         set state = $2, starts_at = $3, ends_at = $4,
                             published_charter_version = 1, updated_at = $5
                       where id = $1`;
    try {
      await first.query('begin');
      await second.query('begin');
      await first.query(activate, [firstSeasonId, 'active', startsAt, endsAt, createdAt]);
      const secondActivation = second
        .query(activate, [secondSeasonId, 'closing', startsAt, endsAt, createdAt])
        .then(
          () => ({ status: 'fulfilled' as const, error: null }),
          (error: unknown) => ({ status: 'rejected' as const, error }),
        );
      await new Promise<void>((resolve) => setImmediate(resolve));
      await first.query('commit');

      const outcome = await secondActivation;
      expect(outcome.status).toBe('rejected');
      expect(outcome.error).toMatchObject({
        code: '23505',
        constraint: 'seasons_one_active_or_closing_per_house',
      });
    } finally {
      await first.query('rollback').catch(() => undefined);
      await second.query('rollback').catch(() => undefined);
      first.release();
      second.release();
    }

    const rows = await database.query<{ state: string }>(
      `select state from seasons
        where house_id = $1 and state in ('active', 'closing')`,
      [world.first.houseId],
    );
    expect(rows.rows).toEqual([{ state: 'active' }]);
  });

  it('reads Season state without parsing Charter JSON and hides other Houses', async () => {
    await database.query(
      `insert into seasons (id, house_id, title, state, created_at, updated_at)
       values ($1, $2, 'Minimal chat season', 'draft', $3, $3)`,
      [firstSeasonId, world.first.houseId, createdAt],
    );
    await database.query(
      `insert into season_charters
        (id, season_id, version, correspondence_pace_hours, night_recurrence, points_recipe, published_at, created_at)
       values ($1, $2, 1, 24, $3::jsonb, $4::jsonb, $5, $5)`,
      [
        firstCharterId,
        firstSeasonId,
        JSON.stringify({ weekday: 5, localTime: '19:30', count: 1 }),
        JSON.stringify({ ...pointsRecipe, caps: { games: 8, nights: 1, puzzles: 2 } }),
        createdAt,
      ],
    );
    await database.query(
      `update seasons
          set state = 'active', starts_at = $2, ends_at = $3,
              published_charter_version = 1, updated_at = $4
        where id = $1`,
      [firstSeasonId, startsAt, endsAt, createdAt],
    );

    const memberContext = contextFor(world.first);
    const outsiderContext = fakeAuthorizationContext({
      viewerId: world.second.member.userId,
      houseId: world.first.houseId,
    });
    const wrongHouseContext = contextFor(world.second);

    await expect(repository.readState(memberContext, firstSeasonId)).resolves.toBe('active');
    await expect(repository.readState(outsiderContext, firstSeasonId)).resolves.toBeNull();
    await expect(repository.readState(wrongHouseContext, firstSeasonId)).resolves.toBeNull();

    await database.query(`update seasons set state = 'closing', updated_at = $2 where id = $1`, [
      firstSeasonId,
      createdAt,
    ]);
    await expect(repository.readState(memberContext, firstSeasonId)).resolves.toBe('closing');
  });
});
