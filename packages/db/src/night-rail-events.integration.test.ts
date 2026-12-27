import {
  GAME_MOVE_ACCEPTED_TOPIC,
  NIGHT_CHAT_POSTED_TOPIC,
  NIGHT_STARTED_TOPIC,
} from '@between-moves/domain';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { enqueueOutboxEvent } from './enqueue-outbox-event';
import { migrateDown, migrateUp } from './migrations';
import {
  nightOfRealtimeEvent,
  nightRailEventParameters,
  readNightRailEvents,
  NIGHT_RAIL_EVENT_SQL,
} from './night-rail-events';
import { requireTestDatabaseUrl } from './test-database';
import { twoHousesWithMembers, type TwoHousesWithMembers } from './testing';

const testDatabaseUrl = requireTestDatabaseUrl();
const migrationsDirectory = fileURLToPath(new URL('../migrations', import.meta.url));
const seasonId = '01941f29-7c00-7000-8000-000000000801';
const nightId = '01941f29-7c00-7000-8000-000000000901';
const otherNightId = '01941f29-7c00-7000-8000-000000000902';
const liveGameId = '01941f29-7c00-7000-8000-000000000851';
const freeGameId = '01941f29-7c00-7000-8000-000000000852';
const slowGameId = '01941f29-7c00-7000-8000-000000000853';
const otherNightGameId = '01941f29-7c00-7000-8000-000000000854';
const createdAt = new Date('2026-09-01T12:00:00.000Z');

/** Far enough back that every event of the test falls inside one read window. */
const window = { overlapSeconds: 10, exceptEventIds: [], limit: 200 } as const;

describe('BM-038 Night rail event read', () => {
  const database = new Pool({ connectionString: testDatabaseUrl, max: 8 });
  let world: TwoHousesWithMembers;
  let houseId: string;

  const read = (since: Date) =>
    readNightRailEvents(database, { houseId, nightId, since, ...window });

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
       values ($1, $2, $3, $4, $5, 'live', $4),
              ($6, $2, $3, $7, $8, 'live', $7)`,
      [
        nightId,
        houseId,
        seasonId,
        new Date('2026-09-04T19:30:00.000Z'),
        new Date('2026-09-04T22:30:00.000Z'),
        otherNightId,
        new Date('2026-09-11T19:30:00.000Z'),
        new Date('2026-09-11T22:30:00.000Z'),
      ],
    );
    await database.query(
      `insert into games
        (id, house_id, season_id, night_id, mode, state, white_membership_id, black_membership_id,
         clock_policy, white_clock_ms, black_clock_ms, created_at)
       values ($1, $2, $3, $4, 'live', 'active', $5, $6,
               '{"kind":"live","initialMs":600000,"incrementMs":0}', 600000, 600000, $7),
              ($8, $2, $3, null, 'live', 'active', $5, $6,
               '{"kind":"live","initialMs":600000,"incrementMs":0}', 600000, 600000, $7),
              ($9, $2, $3, null, 'correspondence', 'active', $5, $6,
               '{"kind":"correspondence","perMoveHours":24}', null, null, $7),
              ($10, $2, $3, $11, 'live', 'active', $5, $6,
               '{"kind":"live","initialMs":600000,"incrementMs":0}', 600000, 600000, $7)`,
      [
        liveGameId,
        houseId,
        seasonId,
        nightId,
        world.first.member.membershipId,
        world.first.nonOwner.membershipId,
        createdAt,
        freeGameId,
        slowGameId,
        otherNightGameId,
        otherNightId,
      ],
    );
  });

  afterAll(async () => {
    await migrateDown(database, { migrationsDirectory, all: true });
    await database.end();
  });

  async function enqueue(event: {
    readonly id: string;
    readonly topic: string;
    readonly aggregateId: string;
    readonly sequence: bigint;
    readonly occurredAt: Date;
    readonly payload?: Readonly<Record<string, unknown>>;
  }): Promise<void> {
    await enqueueOutboxEvent(
      {
        id: event.id,
        topic: event.topic,
        aggregateId: event.aggregateId,
        sequence: event.sequence,
        houseId,
        payload: event.payload ?? {},
        availableAt: event.occurredAt,
        occurredAt: event.occurredAt,
      },
      database,
    );
  }

  it("[BM-038] [BM-043] reads one Night's events and leaves every other event out", async () => {
    const since = new Date();
    const now = new Date();
    await enqueue({
      id: '01941f29-7c00-7000-8000-000000000501',
      topic: NIGHT_STARTED_TOPIC,
      aggregateId: nightId,
      sequence: 1n,
      occurredAt: now,
    });
    await enqueue({
      id: '01941f29-7c00-7000-8000-000000000502',
      topic: NIGHT_CHAT_POSTED_TOPIC,
      aggregateId: '01941f29-7c00-7000-8000-000000000871',
      sequence: 1n,
      occurredAt: now,
      payload: { nightId, body: 'Hello from the rail' },
    });
    await enqueue({
      id: '01941f29-7c00-7000-8000-000000000503',
      topic: GAME_MOVE_ACCEPTED_TOPIC,
      aggregateId: liveGameId,
      sequence: 2n,
      occurredAt: now,
    });
    // Out of scope: another Night, a correspondence Game, a live Game outside any Night, and a
    // topic no rail carries.
    await enqueue({
      id: '01941f29-7c00-7000-8000-000000000504',
      topic: NIGHT_STARTED_TOPIC,
      aggregateId: otherNightId,
      sequence: 1n,
      occurredAt: now,
    });
    await enqueue({
      id: '01941f29-7c00-7000-8000-000000000505',
      topic: GAME_MOVE_ACCEPTED_TOPIC,
      aggregateId: otherNightGameId,
      sequence: 2n,
      occurredAt: now,
    });
    await enqueue({
      id: '01941f29-7c00-7000-8000-000000000506',
      topic: GAME_MOVE_ACCEPTED_TOPIC,
      aggregateId: slowGameId,
      sequence: 2n,
      occurredAt: now,
    });
    await enqueue({
      id: '01941f29-7c00-7000-8000-000000000507',
      topic: GAME_MOVE_ACCEPTED_TOPIC,
      aggregateId: freeGameId,
      sequence: 2n,
      occurredAt: now,
    });
    await enqueue({
      id: '01941f29-7c00-7000-8000-000000000508',
      topic: 'night.attendance-qualified',
      aggregateId: nightId,
      sequence: 3n,
      occurredAt: now,
    });

    const page = await read(since);

    expect(page.events.map((event) => event.eventId)).toEqual([
      '01941f29-7c00-7000-8000-000000000501',
      '01941f29-7c00-7000-8000-000000000502',
      '01941f29-7c00-7000-8000-000000000503',
    ]);
    expect(page.truncated).toBe(false);
    expect(page.readAt.getTime()).toBeGreaterThanOrEqual(since.getTime());
  });

  it('[BM-038] reads a Night event whose transaction committed after a later one', async () => {
    const since = new Date();
    const early = await database.connect();
    const late = await database.connect();
    try {
      await early.query('begin');
      await late.query('begin');
      // `created_at` is the transaction's own instant, so the row that commits second is the
      // older row. A cursor that only ever moves forward past the newest row seen would lose it.
      await enqueueOutboxEvent(
        {
          id: '01941f29-7c00-7000-8000-000000000511',
          topic: NIGHT_STARTED_TOPIC,
          aggregateId: nightId,
          sequence: 1n,
          houseId,
          payload: {},
          availableAt: new Date(),
          occurredAt: new Date(),
        },
        early,
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      await enqueueOutboxEvent(
        {
          id: '01941f29-7c00-7000-8000-000000000512',
          topic: NIGHT_STARTED_TOPIC,
          aggregateId: nightId,
          sequence: 2n,
          houseId,
          payload: {},
          availableAt: new Date(),
          occurredAt: new Date(),
        },
        late,
      );
      await late.query('commit');

      const first = await read(since);
      expect(first.events.map((event) => event.eventId)).toEqual([
        '01941f29-7c00-7000-8000-000000000512',
      ]);

      await early.query('commit');

      // The overlap reaches back behind the cursor, so the late row arrives next to the row the
      // first read already returned, unless the caller names that one as sent.
      const second = await read(first.readAt);
      expect(second.events.map((event) => event.eventId)).toEqual([
        '01941f29-7c00-7000-8000-000000000511',
        '01941f29-7c00-7000-8000-000000000512',
      ]);
      // Without the overlap the same cursor steps straight over the late row.
      const forwardOnly = await readNightRailEvents(database, {
        houseId,
        nightId,
        since: first.readAt,
        ...window,
        overlapSeconds: 0,
      });
      expect(forwardOnly.events).toEqual([]);
    } finally {
      early.release();
      late.release();
    }
  });

  it('[BM-038] stops at the limit, and the next page starts after the events already sent', async () => {
    const since = new Date();
    for (let index = 0; index < 3; index += 1) {
      await enqueue({
        id: `01941f29-7c00-7000-8000-${String(520 + index).padStart(12, '0')}`,
        topic: NIGHT_STARTED_TOPIC,
        aggregateId: nightId,
        sequence: BigInt(index + 1),
        occurredAt: new Date(),
      });
    }

    const query = { houseId, nightId, since, ...window, limit: 2 };
    const page = await readNightRailEvents(database, query);
    expect(page.events.map((event) => event.sequence)).toEqual([1n, 2n]);
    expect(page.truncated).toBe(true);

    const rest = await readNightRailEvents(database, {
      ...query,
      exceptEventIds: page.events.map((event) => event.eventId),
    });
    expect(rest.events.map((event) => event.sequence)).toEqual([3n]);
    expect(rest.truncated).toBe(false);
  });

  it('[BM-038] [BM-043] finds the same Night from one event as the publish seam does', async () => {
    await expect(
      nightOfRealtimeEvent(database, {
        topic: GAME_MOVE_ACCEPTED_TOPIC,
        aggregateId: liveGameId,
        houseId,
        payloadNightId: null,
      }),
    ).resolves.toEqual({ nightId });
    await expect(
      nightOfRealtimeEvent(database, {
        topic: GAME_MOVE_ACCEPTED_TOPIC,
        aggregateId: freeGameId,
        houseId,
        payloadNightId: null,
      }),
    ).resolves.toEqual({ nightId: null });
    await expect(
      nightOfRealtimeEvent(database, {
        topic: GAME_MOVE_ACCEPTED_TOPIC,
        aggregateId: slowGameId,
        houseId,
        payloadNightId: null,
      }),
    ).resolves.toBeNull();
    await expect(
      nightOfRealtimeEvent(database, {
        topic: GAME_MOVE_ACCEPTED_TOPIC,
        aggregateId: liveGameId,
        houseId: world.second.houseId,
        payloadNightId: null,
      }),
    ).resolves.toBeNull();
    await expect(
      nightOfRealtimeEvent(database, {
        topic: NIGHT_STARTED_TOPIC,
        aggregateId: nightId,
        houseId,
        payloadNightId: null,
      }),
    ).resolves.toEqual({ nightId });
    await expect(
      nightOfRealtimeEvent(database, {
        topic: NIGHT_CHAT_POSTED_TOPIC,
        aggregateId: '01941f29-7c00-7000-8000-000000000871',
        houseId,
        payloadNightId: nightId,
      }),
    ).resolves.toEqual({ nightId });
    await expect(
      nightOfRealtimeEvent(database, {
        topic: 'night.attendance-qualified',
        aggregateId: nightId,
        houseId,
        payloadNightId: null,
      }),
    ).resolves.toBeNull();
  });

  it('[BM-038] reads one window of one Night, not every rail event of the House', async () => {
    await database.query(
      `insert into outbox_events (id, topic, aggregate_id, sequence, house_id, payload, created_at)
       select overlay(
                '01941f29-7c00-7000-8000-f00000000000'
                placing lpad(to_hex(series), 11, '0') from 26 for 11)::uuid,
              'game.move-accepted',
              $1,
              series,
              $2,
              '{}'::jsonb,
              now() - make_interval(secs => series)
         from generate_series(1, 40000) as series`,
      [liveGameId, houseId],
    );
    await database.query('analyze outbox_events');

    const plan = await database.query<{ 'QUERY PLAN': string }>(
      `explain (analyze, format text) ${NIGHT_RAIL_EVENT_SQL}`,
      nightRailEventParameters({ houseId, nightId, since: new Date(), ...window }),
    );
    const text = plan.rows.map((row) => row['QUERY PLAN']).join('\n');
    const indexConditions = text
      .split('\n')
      .filter((line) => line.includes('Index Cond:'))
      .join('\n');

    // The window floor has to reach the index, or the read walks every rail event of the House.
    expect(text).toContain('outbox_night_rail_idx');
    expect(indexConditions).toContain('created_at');
    expect(text).not.toContain('Seq Scan on outbox_events');
  });
});
