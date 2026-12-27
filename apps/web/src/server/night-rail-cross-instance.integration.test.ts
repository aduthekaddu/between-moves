import {
  HmacRealtimeChannelResolver,
  realtimePublishEnvelope,
  signRealtimePublish,
  type RealtimePublishEnvelope,
} from '@between-moves/adapters';
import { enqueueOutboxEvent, migrateDown, migrateUp } from '@between-moves/db';
import { requireTestDatabaseUrl } from '@between-moves/db/test-database';
import { twoHousesWithMembers, type TwoHousesWithMembers } from '@between-moves/db/testing';
import { GAME_MOVE_ACCEPTED_TOPIC } from '@between-moves/domain';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EphemeralNightPresenceStore } from '@/modules/nights/presence';
import { createNightRailEventFeed } from './night-rail-event-feed';
import { nightRailStream } from './night-rail-stream';
import { RealtimeNightFanout } from './realtime-fanout';
import { handleRealtimePublish } from './realtime-publish-handler';

const testDatabaseUrl = requireTestDatabaseUrl();
const migrationsDirectory = fileURLToPath(
  new URL('../../../../packages/db/migrations', import.meta.url),
);
const serverKey = 'realtime-integration-server-key';
const seasonId = '01941f29-7c00-7000-8000-000000000801';
const nightId = '01941f29-7c00-7000-8000-000000000901';
const gameId = '01941f29-7c00-7000-8000-000000000851';
const eventId = '01941f29-7c00-7000-8000-000000000531';
const createdAt = new Date('2026-09-01T12:00:00.000Z');
const decoder = new TextDecoder();

/** Collects the stream's frames in the background until it closes or is cancelled. */
function collectFrames(reader: ReadableStreamDefaultReader<Uint8Array>): readonly string[] {
  const frames: string[] = [];
  void (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return;
        frames.push(decoder.decode(chunk.value));
      }
    } catch {
      // A cancelled reader is how each test ends.
    }
  })();
  return frames;
}

function events(frames: readonly string[]): readonly RealtimePublishEnvelope[] {
  return frames
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice('data: '.length)) as RealtimePublishEnvelope);
}

describe('BM-038 Night rail delivery across web instances', () => {
  const database = new Pool({ connectionString: testDatabaseUrl, max: 8 });
  let world: TwoHousesWithMembers;
  let houseId: string;

  beforeEach(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await migrateUp(database, { migrationsDirectory });
    world = await twoHousesWithMembers(database);
    houseId = world.first.houseId;
    await database.query(
      `insert into seasons (id, house_id, title, state, created_at)
       values ($1, $2, 'Rail season', 'draft', $3)`,
      [seasonId, houseId, createdAt],
    );
    await database.query(
      `insert into house_nights
        (id, house_id, season_id, scheduled_start, scheduled_end, state, started_at)
       values ($1, $2, $3, $4, $5, 'live', $4)`,
      [
        nightId,
        houseId,
        seasonId,
        new Date('2026-09-04T19:30:00.000Z'),
        new Date('2026-09-04T22:30:00.000Z'),
      ],
    );
    await database.query(
      `insert into games
        (id, house_id, season_id, night_id, mode, state, white_membership_id, black_membership_id,
         clock_policy, white_clock_ms, black_clock_ms, created_at)
       values ($1, $2, $3, $4, 'live', 'active', $5, $6,
               '{"kind":"live","initialMs":600000,"incrementMs":0}', 600000, 600000, $7)`,
      [
        gameId,
        houseId,
        seasonId,
        nightId,
        world.first.member.membershipId,
        world.first.nonOwner.membershipId,
        createdAt,
      ],
    );
  });

  afterAll(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await database.end();
  });

  it('[BM-038] delivers an event published on one instance to a rail stream held by another', async () => {
    const since = new Date();
    // The instance that holds the Member's stream. It never sees the worker's publish.
    const holding = new RealtimeNightFanout();
    // The instance the worker's publish lands on. It holds none of this page's subscribers.
    const publishing = new RealtimeNightFanout();
    const publishedThere = vi.fn();
    publishing.subscribe(nightId, publishedThere);

    const controller = new AbortController();
    const stream = nightRailStream(
      controller.signal,
      { houseId, nightId, presence: [] },
      {
        fanout: holding,
        presenceStore: new EphemeralNightPresenceStore(),
        events: createNightRailEventFeed({ database, serverKey, houseId, nightId, since }),
        metrics: { setPresenceCount: () => undefined },
      },
    );
    const reader = stream.getReader();
    const frames = collectFrames(reader);
    try {
      const occurredAt = new Date();
      const payload = { san: 'e4', ply: 1, sideToMove: 'black', fenAfter: 'fen-after-e4' };
      await enqueueOutboxEvent(
        {
          id: eventId,
          topic: GAME_MOVE_ACCEPTED_TOPIC,
          aggregateId: gameId,
          sequence: 1n,
          houseId,
          payload,
          availableAt: occurredAt,
          occurredAt,
        },
        database,
      );
      const expected = realtimePublishEnvelope({
        eventId,
        channel: new HmacRealtimeChannelResolver(serverKey).channelFor({
          topic: GAME_MOVE_ACCEPTED_TOPIC,
          aggregateId: gameId,
          houseId,
          payload,
        })!,
        topic: GAME_MOVE_ACCEPTED_TOPIC,
        houseId,
        aggregateId: gameId,
        sequence: 1n,
        payload,
        occurredAt,
      });
      const body = JSON.stringify(expected);
      const published = await handleRealtimePublish(
        new Request('https://app.example.test/api/internal/realtime/publish', {
          method: 'POST',
          headers: { 'x-realtime-signature': signRealtimePublish(serverKey, body) },
          body,
        }),
        { serverKey, database, fanout: publishing },
      );

      expect(published.status).toBe(204);
      expect(publishedThere).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(events(frames)).toEqual([expected]), {
        timeout: 10_000,
        interval: 100,
      });
      expect(frames[0]).toBe(': attached\n\n');
    } finally {
      controller.abort();
      await reader.cancel();
    }
  }, 30_000);

  it('[BM-038] hands an event to the page once when both paths carry it', async () => {
    const since = new Date();
    const fanout = new RealtimeNightFanout();
    const controller = new AbortController();
    const feed = createNightRailEventFeed({ database, serverKey, houseId, nightId, since });
    const stream = nightRailStream(
      controller.signal,
      { houseId, nightId, presence: [] },
      {
        fanout,
        presenceStore: new EphemeralNightPresenceStore(),
        events: feed,
        metrics: { setPresenceCount: () => undefined },
      },
    );
    const reader = stream.getReader();
    const frames = collectFrames(reader);
    try {
      const occurredAt = new Date();
      await enqueueOutboxEvent(
        {
          id: eventId,
          topic: GAME_MOVE_ACCEPTED_TOPIC,
          aggregateId: gameId,
          sequence: 1n,
          houseId,
          payload: { san: 'e4' },
          availableAt: occurredAt,
          occurredAt,
        },
        database,
      );
      const envelope = realtimePublishEnvelope({
        eventId,
        channel: new HmacRealtimeChannelResolver(serverKey).channelFor({
          topic: GAME_MOVE_ACCEPTED_TOPIC,
          aggregateId: gameId,
          houseId,
          payload: {},
        })!,
        topic: GAME_MOVE_ACCEPTED_TOPIC,
        houseId,
        aggregateId: gameId,
        sequence: 1n,
        payload: { san: 'e4' },
        occurredAt,
      });
      fanout.publish(nightId, envelope);

      // The fan-out path delivered it, so the reads that follow must leave it alone.
      await vi.waitFor(() => expect(events(frames)).toEqual([envelope]), {
        timeout: 10_000,
        interval: 100,
      });
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      expect(events(frames)).toEqual([envelope]);
    } finally {
      controller.abort();
      await reader.cancel();
    }
  }, 30_000);

  it.each([
    { name: 'inside the window', secondsAgo: 1 },
    { name: 'left behind by an outage', secondsAgo: 60 },
  ])(
    '[BM-038] hands over every event of a burst $name, though one page cannot hold it',
    async ({ secondsAgo }) => {
      const occurredAt = new Date(Date.now() - secondsAgo * 1_000);
      // one more event than a page holds, all at the same instant, so the page cuts through a tie
      await database.query(
        `insert into outbox_events (id, topic, aggregate_id, sequence, house_id, payload, created_at)
         select ('01941f29-7c00-7000-8000-' || lpad(series::text, 12, '0'))::uuid,
                $1, $2, series, $3, '{}'::jsonb, $4
           from generate_series(1, 201) as series`,
        [GAME_MOVE_ACCEPTED_TOPIC, gameId, houseId, occurredAt],
      );
      const feed = createNightRailEventFeed({
        database,
        serverKey,
        houseId,
        nightId,
        since: occurredAt,
      });

      const sent = [...(await feed.read()), ...(await feed.read()), ...(await feed.read())];

      expect(sent.map((envelope) => envelope.sequence)).toEqual(
        Array.from({ length: 201 }, (_, index) => String(index + 1)),
      );
    },
  );
});
