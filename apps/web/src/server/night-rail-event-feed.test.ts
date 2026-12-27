import { HmacRealtimeChannelResolver, realtimePublishEnvelope } from '@between-moves/adapters';
import { GAME_MOVE_ACCEPTED_TOPIC, NIGHT_STARTED_TOPIC } from '@between-moves/domain';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createNightRailEventFeed } from './night-rail-event-feed';

const serverKey = 'realtime-test-server-key';
const houseId = '01941f29-7c00-7000-8000-000000000201';
const nightId = '01941f29-7c00-7000-8000-000000000901';
const gameId = '01941f29-7c00-7000-8000-000000000801';
const since = new Date('2026-09-04T14:00:00.000Z');

interface FakeRow {
  readonly id: string;
  readonly topic: string;
  readonly aggregateId: string;
  readonly sequence: string;
  readonly createdAt: Date;
  readonly payload?: Readonly<Record<string, unknown>>;
}

/** One read's answer: the window row the query always returns, plus the events found. */
function page(readAt: Date, rows: readonly FakeRow[]) {
  if (rows.length === 0) {
    return { rows: [{ read_at: readAt, id: null, payload: null }] };
  }
  return {
    rows: rows.map((row) => ({
      read_at: readAt,
      id: row.id,
      topic: row.topic,
      aggregate_id: row.aggregateId,
      sequence: row.sequence,
      house_id: houseId,
      payload: row.payload ?? {},
      created_at: row.createdAt,
    })),
  };
}

function feedOver(query: ReturnType<typeof vi.fn>) {
  return createNightRailEventFeed({
    database: { query } as unknown as Pool,
    serverKey,
    houseId,
    nightId,
    since,
  });
}

describe('Night rail event feed', () => {
  it('[BM-038] builds the envelope the publish seam would have sent for the same event', async () => {
    const createdAt = new Date('2026-09-04T14:00:01.000Z');
    const query = vi.fn(async () =>
      page(new Date('2026-09-04T14:00:02.000Z'), [
        {
          id: '01941f29-7c00-7000-8000-000000000501',
          topic: GAME_MOVE_ACCEPTED_TOPIC,
          aggregateId: gameId,
          sequence: '4',
          createdAt,
          payload: { san: 'e4', ply: 1 },
        },
      ]),
    );

    const [envelope] = await feedOver(query).read();

    expect(envelope).toEqual(
      realtimePublishEnvelope({
        eventId: '01941f29-7c00-7000-8000-000000000501',
        channel: new HmacRealtimeChannelResolver(serverKey).channelFor({
          topic: GAME_MOVE_ACCEPTED_TOPIC,
          aggregateId: gameId,
          houseId,
          payload: {},
        })!,
        topic: GAME_MOVE_ACCEPTED_TOPIC,
        houseId,
        aggregateId: gameId,
        sequence: 4n,
        payload: { san: 'e4', ply: 1 },
        occurredAt: createdAt,
      }),
    );
    expect(Object.keys(envelope!).sort()).toEqual([
      'channel',
      'data',
      'id',
      'name',
      'occurredAt',
      'sequence',
    ]);
  });

  it('[BM-038] reads back behind its own cursor and hands each event over once', async () => {
    const early = new Date('2026-09-04T14:00:03.000Z');
    const late = new Date('2026-09-04T14:00:04.000Z');
    const lateRow: FakeRow = {
      id: '01941f29-7c00-7000-8000-000000000502',
      topic: NIGHT_STARTED_TOPIC,
      aggregateId: nightId,
      sequence: '1',
      createdAt: late,
    };
    // The second read is the same window again: the row that committed late joins the row the
    // first read already delivered.
    const earlyRow: FakeRow = {
      id: '01941f29-7c00-7000-8000-000000000503',
      topic: NIGHT_STARTED_TOPIC,
      aggregateId: nightId,
      sequence: '1',
      createdAt: early,
    };
    const query = vi
      .fn()
      .mockResolvedValueOnce(page(new Date('2026-09-04T14:00:05.000Z'), [lateRow]))
      .mockResolvedValueOnce(page(new Date('2026-09-04T14:00:07.000Z'), [earlyRow, lateRow]));
    const feed = feedOver(query);

    const first = await feed.read();
    const second = await feed.read();

    expect(first.map((envelope) => envelope.id)).toEqual([lateRow.id]);
    expect(second.map((envelope) => envelope.id)).toEqual([earlyRow.id]);
    // The second read starts from the first read's own clock, not from the newest row it saw.
    expect(query.mock.calls[1]?.[1]?.[2]).toEqual(new Date('2026-09-04T14:00:05.000Z'));
  });

  it('[BM-038] skips an event the process-local fan-out already delivered', async () => {
    const createdAt = new Date('2026-09-04T14:00:08.000Z');
    const row: FakeRow = {
      id: '01941f29-7c00-7000-8000-000000000504',
      topic: NIGHT_STARTED_TOPIC,
      aggregateId: nightId,
      sequence: '1',
      createdAt,
    };
    const query = vi.fn(async () => page(new Date('2026-09-04T14:00:09.000Z'), [row]));
    const feed = feedOver(query);
    const published = realtimePublishEnvelope({
      eventId: row.id,
      channel: 'n'.repeat(22),
      topic: NIGHT_STARTED_TOPIC,
      houseId,
      aggregateId: nightId,
      sequence: 1n,
      payload: {},
      occurredAt: createdAt,
    });

    expect(feed.claim(published)).toBe(true);
    expect(feed.claim(published)).toBe(false);
    await expect(feed.read()).resolves.toEqual([]);
  });

  it('[BM-038] carries on from the last event of a page the limit cut short', async () => {
    const rows = Array.from({ length: 200 }, (_, index) => ({
      id: `01941f29-7c00-7000-8000-${String(600 + index).padStart(12, '0')}`,
      topic: NIGHT_STARTED_TOPIC,
      aggregateId: nightId,
      sequence: '1',
      createdAt: new Date(since.getTime() + index),
    }));
    const query = vi
      .fn()
      .mockResolvedValueOnce(page(new Date('2026-09-04T14:00:20.000Z'), rows))
      .mockResolvedValueOnce(page(new Date('2026-09-04T14:00:22.000Z'), []));
    const feed = feedOver(query);

    await feed.read();
    await feed.read();

    const [, , nextSince, overlapSeconds] = query.mock.calls[1]?.[1] ?? [];
    // the next window opens after the last row, or a full window would return the same page for ever
    expect(new Date(nextSince.getTime() - overlapSeconds * 1_000)).toEqual(rows.at(-1)?.createdAt);
  });

  it('[BM-038] hands nothing over twice while a cut page is still inside the window', async () => {
    const rows = Array.from({ length: 200 }, (_, index) => ({
      id: `01941f29-7c00-7000-8000-${String(600 + index).padStart(12, '0')}`,
      topic: NIGHT_STARTED_TOPIC,
      aggregateId: nightId,
      sequence: '1',
      createdAt: new Date(since.getTime() + index),
    }));
    const query = vi
      .fn()
      .mockResolvedValueOnce(page(new Date('2026-09-04T14:00:02.000Z'), rows))
      .mockResolvedValueOnce(page(new Date('2026-09-04T14:00:04.000Z'), rows));
    const feed = feedOver(query);

    await expect(feed.read()).resolves.toHaveLength(200);
    await expect(feed.read()).resolves.toEqual([]);
  });
});
