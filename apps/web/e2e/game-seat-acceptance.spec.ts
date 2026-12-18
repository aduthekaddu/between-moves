import { createDatabase, type Database } from '@between-moves/db/database';
import {
  resetTwoHousesWithMembers,
  twoHousesWithMembers,
  type TwoHousesWithMembers,
} from '@between-moves/db/testing';
import { expect, type APIRequestContext } from '@playwright/test';
import { requireTestDatabaseUrl } from '@between-moves/db/test-database';
import { test } from './support/app-origin';
import { signedCookie } from './support/auth';

const testDatabaseUrl = requireTestDatabaseUrl();
const seasonId = '01941f29-7c00-7000-8000-000000000801';
const charterId = '01941f29-7c00-7000-8000-000000000802';
let database: Database | undefined;
let world: TwoHousesWithMembers | undefined;

function fixture(): TwoHousesWithMembers {
  if (world === undefined) throw new Error('Game acceptance E2E fixture is not ready');
  return world;
}

test.describe('Open-seat acceptance', () => {
  test.beforeEach(async () => {
    database = createDatabase(testDatabaseUrl);
    await resetTwoHousesWithMembers(database.pool);
    world = await twoHousesWithMembers(database.pool);
    const seeded = fixture();
    const now = new Date('2026-09-02T08:00:00.000Z');
    await database.pool.query(
      `insert into sessions (id, user_id, token, expires_at)
       values ($1, $2, $3, '2099-01-01T00:00:00.000Z'),
              ($4, $5, $6, '2099-01-01T00:00:00.000Z')`,
      [
        seeded.first.member.sessionId,
        seeded.first.member.userId,
        seeded.first.member.sessionToken,
        seeded.first.nonOwner.sessionId,
        seeded.first.nonOwner.userId,
        seeded.first.nonOwner.sessionToken,
      ],
    );
    await database.pool.query(
      `insert into seasons (id, house_id, title, state, created_at, updated_at)
       values ($1, $2, 'Autumn tables', 'draft', $3, $3)`,
      [seasonId, seeded.first.houseId, now],
    );
    await database.pool.query(
      `insert into season_charters
        (id, season_id, version, correspondence_pace_hours, night_recurrence, points_recipe,
         published_at, created_at)
       values ($1, $2, 1, 48, '{"weekday":5,"localTime":"19:30","count":4}', '{}', $3, $3)`,
      [charterId, seasonId, now],
    );
    await database.pool.query(
      `update seasons
          set state = 'active', starts_at = $2, ends_at = $3,
              published_charter_version = 1, updated_at = $2
        where id = $1`,
      [seasonId, now, new Date('2026-09-30T08:00:00.000Z')],
    );
  });

  test.afterEach(async () => {
    if (database === undefined) return;
    await resetTwoHousesWithMembers(database.pool);
    await database.close();
  });

  async function createSeat(request: APIRequestContext, origin: string, creatorCookie: string) {
    const created = await request.post(`/api/houses/${fixture().first.houseId}/games`, {
      headers: {
        cookie: creatorCookie,
        origin,
        'idempotency-key': 'bm-023-e2e-create',
        'x-request-id': 'bm-023-e2e-create',
      },
      data: {
        mode: 'correspondence',
        clockPolicy: { kind: 'correspondence', perMoveHours: 48 },
        offeredColor: 'black',
      },
    });
    expect(created.status()).toBe(201);
    const creation: unknown = await created.json();
    expect(creation).toMatchObject({ gameId: expect.any(String), openSeatId: expect.any(String) });
    if (
      creation === null ||
      typeof creation !== 'object' ||
      !('gameId' in creation) ||
      typeof creation.gameId !== 'string'
    ) {
      throw new Error('Game creation response is invalid');
    }
    return creation.gameId;
  }

  test('[BM-023] two Members create and accept an Open seat to reach an active Game', async ({
    request,
    origin,
  }) => {
    const seeded = fixture();
    const creatorCookie = await signedCookie(seeded.first.member.sessionToken);
    const acceptorCookie = await signedCookie(seeded.first.nonOwner.sessionToken);

    const gameId = await createSeat(request, origin, creatorCookie);

    const accepted = await request.post(
      `/api/houses/${seeded.first.houseId}/games/${gameId}/accept`,
      {
        headers: {
          cookie: acceptorCookie,
          origin,
          'x-request-id': 'bm-023-e2e-accept',
        },
      },
    );

    expect(accepted.status()).toBe(200);
    await expect(accepted.json()).resolves.toEqual({ gameId, state: 'active' });
    const persisted = await database?.pool.query(
      `select state, white_membership_id::text, black_membership_id::text
         from games where id = $1 and house_id = $2`,
      [gameId, seeded.first.houseId],
    );
    expect(persisted?.rows).toEqual([
      {
        state: 'active',
        white_membership_id: seeded.first.member.membershipId,
        black_membership_id: seeded.first.nonOwner.membershipId,
      },
    ]);
  });

  test('a Member cannot accept a seat after the creator leaves the House', async ({
    request,
    origin,
  }) => {
    const { first } = fixture();
    const creatorCookie = await signedCookie(first.nonOwner.sessionToken);
    const gameId = await createSeat(request, origin, creatorCookie);
    const house = `/api/houses/${first.houseId}`;
    const left = await request.post(`${house}/leave`, {
      headers: { cookie: creatorCookie, origin },
    });
    expect(left.status()).toBe(204);

    const response = await request.post(`${house}/games/${gameId}/accept`, {
      headers: { cookie: await signedCookie(first.member.sessionToken), origin },
    });
    expect(response.status()).toBe(404);
    const stored = await database?.pool.query(
      `select g.state as game, s.state as seat from games g join open_seats s on s.game_id = g.id
        where g.id = $1 and g.house_id = $2`,
      [gameId, first.houseId],
    );
    expect(stored?.rows).toEqual([{ game: 'cancelled', seat: 'cancelled' }]);
  });
});
