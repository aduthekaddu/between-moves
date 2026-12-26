import {
  createAuthorizeHouseAction,
  draftSeason,
  draftSeasonCharter,
  publishSeason,
} from '@between-moves/application';
import {
  migrateDown,
  migrateUp,
  PgHouseAuthorizationMembershipRepository,
  PgSeasonRepository,
} from '@between-moves/db';
import { twoHousesWithMembers, type TwoHousesWithMembers } from '@between-moves/db/testing';
import { requireTestDatabaseUrl } from '@between-moves/db/test-database';
import type { AuthenticatedViewer } from '@between-moves/domain';
import { makeSignature } from 'better-auth/crypto';
import { getCookies } from 'better-auth/cookies';
import { fileURLToPath } from 'node:url';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import HousePage from '../app/h/[houseId]/page';
import { renderGamePage } from '../app/h/[houseId]/games/[gameId]/game-page';
import { GET as openGameStream } from '../app/api/houses/[houseId]/games/[gameId]/live/route';
import { POST as issueGameToken } from '../app/api/houses/[houseId]/games/[gameId]/realtime-token/route';
import { getAuth } from './auth';
import { getDatabase } from './database';

const incoming = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock('next/headers', () => ({
  headers: async () => incoming.headers,
  cookies: async () => ({ has: () => false }),
}));

const origin = 'https://integration.example.test';
const migrationsDirectory = fileURLToPath(
  new URL('../../../../packages/db/migrations', import.meta.url),
);
const gameId = '01941f29-7c00-7000-8000-000000000942';
const databaseUrl = requireTestDatabaseUrl();

describe('Database reads of one request (#172)', () => {
  const setup = new Pool({ connectionString: databaseUrl });
  const lines: string[] = [];
  let queries: string[] = [];
  let world: TwoHousesWithMembers;

  beforeAll(async () => {
    for (const [key, value] of Object.entries({
      DATABASE_URL: databaseUrl,
      BETTER_AUTH_SECRET: 'integration-better-auth-secret-at-least-32-characters',
      APP_ORIGIN: origin,
      RESEND_API_KEY: 're_integration_key',
      RESEND_WEBHOOK_SECRET: 'whsec_integration_secret',
      REALTIME_APP_ID: 'realtime-integration-app',
      REALTIME_SERVER_KEY: 'realtime-integration-server-key',
      REALTIME_PUBLIC_KEY: 'realtime-integration-public-key',
      ANALYSIS_WORKER_URL: 'https://worker.integration.example.test',
      ANALYSIS_WORKER_SECRET: 'analysis-integration-secret',
      UPSTASH_REDIS_REST_URL: 'https://rate-limit.integration.example.test',
      UPSTASH_REDIS_REST_TOKEN: 'upstash-integration-token',
      APP_ENV: 'local',
    })) {
      vi.stubEnv(key, value);
    }
    vi.stubGlobal('betweenMovesRealtimeTokenRateLimit', async () => ({
      allowed: true,
      retryAfterSeconds: 0,
    }));
    vi.stubGlobal('betweenMovesLogger', {
      log: (entry: { readonly event: string }) => lines.push(entry.event),
    });
    await migrateDown(setup, { migrationsDirectory, all: true });
    await migrateUp(setup, { migrationsDirectory });
    world = await twoHousesWithMembers(setup);
    const seasonId = await activeSeason(world);
    await setup.query(
      `insert into games
        (id, house_id, season_id, mode, state, white_membership_id, black_membership_id,
         side_to_move, clock_policy, white_clock_ms, black_clock_ms, created_at)
       values ($1, $2, $3, 'live', 'active', $4, $5, 'white',
               '{"kind":"live","initialMs":300000,"incrementMs":0}', 300000, 300000, now())`,
      [
        gameId,
        world.first.houseId,
        seasonId,
        world.first.member.membershipId,
        world.first.nonOwner.membershipId,
      ],
    );
    const { sessionId, sessionToken, userId } = world.first.member;
    await setup.query(
      `insert into sessions (id, user_id, token, expires_at)
       values ($1, $2, $3, '2099-01-01T00:00:00.000Z')`,
      [sessionId, userId, sessionToken],
    );
    const signature = await makeSignature(sessionToken, process.env.BETTER_AUTH_SECRET!);
    const cookie = getCookies(getAuth().options).sessionToken;
    incoming.headers = new Headers({
      origin,
      cookie: `${cookie.name}=${sessionToken}.${signature}`,
    });

    const query = Client.prototype.query;
    vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...input) {
      const [statement] = input as readonly unknown[];
      queries.push(
        typeof statement === 'string' ? statement : (statement as { readonly text: string }).text,
      );
      return Reflect.apply(query, this, input);
    });
  });

  beforeEach(() => {
    queries = [];
    lines.length = 0;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await getDatabase().close();
    await migrateDown(setup, { migrationsDirectory, all: true });
    await setup.end();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  /** The queries that decide who the viewer is and whether the House lets them in. */
  function identityQueries(): readonly string[] {
    return queries.filter(
      (text) => /\bsessions?\b/.test(text) || text.startsWith('select id::text as membership_id'),
    );
  }

  function gameContext() {
    return { params: Promise.resolve({ houseId: world.first.houseId, gameId }) };
  }

  it('[BM-013] checks the session and the membership once for a House home', async () => {
    await HousePage({ params: Promise.resolve({ houseId: world.first.houseId }) });

    expect(lines.filter((event) => event === 'identity.session.resolved')).toHaveLength(1);
    expect(lines).toContain('season.standings-viewed');
    expect(identityQueries().length).toBeLessThanOrEqual(3);
  });

  it('[BM-043] opens a live Game without its Moves or the head-to-head', async () => {
    const url = `${origin}/api/houses/${world.first.houseId}/games/${gameId}`;
    const issued = await issueGameToken(
      new Request(`${url}/realtime-token`, { method: 'POST', headers: incoming.headers }),
      gameContext(),
    );
    expect(issued.status).toBe(200);
    const { token } = (await issued.json()) as { readonly token: string };
    expect(lines.filter((event) => event === 'identity.session.resolved')).toHaveLength(1);

    const stream = await openGameStream(
      new Request(`${url}/live?token=${encodeURIComponent(token)}`, { headers: incoming.headers }),
      gameContext(),
    );
    expect(stream.status).toBe(200);
    await stream.body?.cancel();

    expect(lines.filter((event) => event === 'identity.session.resolved')).toHaveLength(2);
    expect(queries.filter((text) => /\bmoves\b|\bh2h\b/.test(text))).toEqual([]);
  });

  it('[BM-027] reads the Season for a Game page only after the Game ends', async () => {
    const seasonReads = () => queries.filter((text) => /\bfrom seasons\b/.test(text));
    await renderGamePage(gameContext());
    expect(seasonReads()).toEqual([]);
    expect(identityQueries().length).toBeLessThanOrEqual(3);

    await setup.query(
      `update games set state = 'completed', result = 'draw', result_reason = 'agreement',
              completed_at = now()
        where id = $1`,
      [gameId],
    );
    queries = [];
    await renderGamePage(gameContext());
    expect(seasonReads()).toHaveLength(1);
    expect(identityQueries().length).toBeLessThanOrEqual(3);
  });

  async function activeSeason({ first }: TwoHousesWithMembers): Promise<string> {
    const viewer: AuthenticatedViewer = {
      kind: 'authenticated',
      userId: first.member.userId,
      displayName: first.member.displayName,
      imageUrl: null,
    };
    let next = 5000;
    const dependencies = {
      authorizeHouseAction: createAuthorizeHouseAction({
        memberships: new PgHouseAuthorizationMembershipRepository(setup),
        nightHosts: { isAssignedNightHost: async () => false },
        denials: { record: () => undefined },
      }),
      clock: { now: () => new Date('2026-09-01T08:00:00.000Z') },
      ids: { generate: () => `01941f29-7c00-7000-8000-${String(next++).padStart(12, '0')}` },
      seasons: new PgSeasonRepository(setup),
      transitions: { record: () => undefined },
    };
    const { houseId } = first;
    const title = 'Autumn tables';
    const { seasonId } = await draftSeason(
      { houseId, title, idempotencyKey: 'request-reads-draft', viewer },
      dependencies,
    );
    await draftSeasonCharter(
      {
        houseId,
        seasonId,
        correspondencePaceHours: 24,
        nightRecurrence: { weekday: 5, localTime: '19:30', count: 4 },
        viewer,
      },
      dependencies,
    );
    await publishSeason(
      {
        houseId,
        seasonId,
        title,
        startsAt: new Date('2026-09-04T00:00:00.000Z'),
        endsAt: new Date('2026-10-02T00:00:00.000Z'),
        viewer,
      },
      dependencies,
    );
    return seasonId;
  }
});
