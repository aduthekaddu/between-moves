import { generateUuidV7 } from '@between-moves/adapters';
import { createHouse } from '@between-moves/application';
import {
  migrateDown,
  migrateUp,
  PgHouseCreationRepository,
  PgHouseHomeRepository,
} from '@between-moves/db';
import { requireTestDatabaseUrl } from '@between-moves/db/test-database';
import type { AuthenticatedViewer } from '@between-moves/domain';
import { fakeAuthorizationContext } from '@between-moves/domain/testing';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, assert, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createHouseRequestHandler } from '../app/api/houses/handler';
import { NightSchedule } from '../app/h/[houseId]/season/night-schedule';

const migrationsDirectory = fileURLToPath(
  new URL('../../../../packages/db/migrations', import.meta.url),
);
const viewer: AuthenticatedViewer = {
  kind: 'authenticated',
  userId: '01941f29-7c00-7000-8000-000000000101',
  displayName: 'Ada',
  imageUrl: null,
};

describe('POST /api/houses with PostgreSQL', () => {
  const database = new Pool({ connectionString: requireTestDatabaseUrl() });

  beforeAll(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await migrateUp(database, { migrationsDirectory });
    await database.query(
      `insert into users (id, display_name, email, email_verified)
       values ($1, $2, 'ada-house@example.test', true)`,
      [viewer.userId, viewer.displayName],
    );
  });

  afterAll(async () => {
    try {
      await migrateDown(database, { migrationsDirectory, all: true });
    } finally {
      await database.end();
    }
  });

  it.each([
    ['Asia/Kolkata', 'Asia/Kolkata', '19:30'],
    ['europe/kyiv', 'Europe/Kyiv', '17:00'],
  ])(
    'stores %s as %s and displays it on the House Night card',
    async (typed, stored, localStart) => {
      const origin = 'https://app.example.test';
      const clock = { now: () => new Date('2026-08-30T00:00:00.000Z') };
      const houses = new PgHouseCreationRepository(database);
      const post = createHouseRequestHandler({
        expectedOrigin: origin,
        requireViewer: async () => viewer,
        createHouse: (command, owner) =>
          createHouse(command, owner, { clock, ids: { generate: generateUuidV7 }, houses }),
        logger: { log: () => undefined },
        clock,
      });
      const response = await post(
        new Request(`${origin}/api/houses`, {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Knights at Dusk', timeZone: typed }),
        }),
      );
      expect(response.status).toBe(201);
      const { houseId } = z.object({ houseId: z.uuid() }).parse(await response.json());
      const row = await database.query('select time_zone from houses where id = $1', [houseId]);
      expect.soft(row.rows).toEqual([{ time_zone: stored }]);

      const home = await new PgHouseHomeRepository(database).read(
        fakeAuthorizationContext({ houseId, viewerId: viewer.userId }),
      );
      assert(home !== null);
      const html = renderToStaticMarkup(
        <NightSchedule
          houseId={home.houseId}
          membershipRole={home.membershipRole}
          timeZone={home.timeZone}
          initialNights={[
            {
              nightId: '01941f29-7c00-7000-8000-000000000103',
              houseId: home.houseId,
              seasonId: '01941f29-7c00-7000-8000-000000000102',
              scheduledStart: new Date('2026-09-04T14:00:00.000Z'),
              scheduledEnd: new Date('2026-09-04T16:00:00.000Z'),
              state: 'live',
              hostMembershipId: null,
              startedAt: new Date('2026-09-04T14:00:00.000Z'),
              endedAt: null,
              viewerIsHost: false,
              viewerRsvp: null,
            },
          ]}
        />,
      );
      expect(html).toContain(`${stored} · Live`);
      expect(html).toContain(localStart);
    },
  );
});
