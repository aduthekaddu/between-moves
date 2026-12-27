import {
  CHAT_REALTIME_TOPICS,
  GAME_REALTIME_TOPICS,
  isGameRealtimeTopic,
  NIGHT_ENDED_TOPIC,
  NIGHT_STARTED_TOPIC,
  type RealtimePublishMessage,
} from '@between-moves/domain';
import type { Pool, QueryResultRow } from 'pg';

type Queryable = Pick<Pool, 'query'>;

/** An event read back from `outbox_events`, ready for the realtime wire shape. */
export type NightRailEvent = Omit<RealtimePublishMessage, 'channel'>;

const NIGHT_AGGREGATE_TOPICS = [NIGHT_STARTED_TOPIC, NIGHT_ENDED_TOPIC] as const;

/** Every topic a Night rail carries. */
export const NIGHT_RAIL_TOPICS = [
  ...NIGHT_AGGREGATE_TOPICS,
  ...CHAT_REALTIME_TOPICS,
  ...GAME_REALTIME_TOPICS,
] as const;

/**
 * A Game joins its Night's rail only while it is live. Both directions of the rail rule read
 * Games through this, so the rule has one home.
 */
const RAIL_GAMES = `select id, house_id, night_id from games where mode = 'live'`;

/** The scope fields the rail rule reads off one realtime event. */
export interface RealtimeEventScope {
  readonly topic: string;
  readonly aggregateId: string;
  readonly houseId: string;
  /** The Night the payload names, for the topics that carry one. */
  readonly payloadNightId: string | null;
}

/**
 * [BM-038] [BM-043] The Night whose rail carries this event, or `null` when no rail carries it.
 *
 * The rail rule, shared with `readNightRailEvents` below: an event belongs to a Night when it
 * starts or ends that Night and the Night is its aggregate, when it posts or deletes chat and its
 * payload names that Night, or when it is a Game event whose aggregate is a live Game of that
 * Night. A returned `nightId` of `null` is a live Game outside a Night, which still reaches that
 * Game's own subscribers.
 */
export async function nightOfRealtimeEvent(
  database: Queryable,
  event: RealtimeEventScope,
): Promise<{ readonly nightId: string | null } | null> {
  if (event.topic === NIGHT_STARTED_TOPIC || event.topic === NIGHT_ENDED_TOPIC) {
    return { nightId: event.aggregateId };
  }
  if ((CHAT_REALTIME_TOPICS as readonly string[]).includes(event.topic)) {
    return event.payloadNightId === null ? null : { nightId: event.payloadNightId };
  }
  if (!isGameRealtimeTopic(event.topic)) return null;
  const result = await database.query<{ night_id: string | null }>(
    `select game.night_id::text as night_id
       from (${RAIL_GAMES}) game
      where game.id = $1 and game.house_id = $2`,
    [event.aggregateId, event.houseId],
  );
  const game = result.rows[0];
  return game === undefined ? null : { nightId: game.night_id };
}

export interface NightRailEventQuery {
  readonly houseId: string;
  readonly nightId: string;
  /** The cursor of the previous read; the window reaches back `overlapSeconds` before it. */
  readonly since: Date;
  readonly overlapSeconds: number;
  /** Events the caller already has. They are left out, so they never use up the limit. */
  readonly exceptEventIds: readonly string[];
  readonly limit: number;
}

export interface NightRailEventPage {
  readonly events: readonly NightRailEvent[];
  /** The database clock when the read ran. The cursor for the next read. */
  readonly readAt: Date;
  /** True when `limit` cut the page short, so more events are already waiting. */
  readonly truncated: boolean;
}

interface NightRailEventRow extends QueryResultRow {
  read_at: Date;
  id: string | null;
  topic: string | null;
  aggregate_id: string | null;
  sequence: string | null;
  house_id: string | null;
  payload: unknown;
  created_at: Date | null;
}

function parseRow(row: NightRailEventRow): NightRailEvent {
  const payload = row.payload;
  if (
    row.id === null ||
    row.topic === null ||
    row.aggregate_id === null ||
    row.sequence === null ||
    row.house_id === null ||
    row.created_at === null ||
    payload === null ||
    typeof payload !== 'object' ||
    Array.isArray(payload)
  ) {
    throw new Error('Invalid Night rail event row');
  }
  return {
    eventId: row.id,
    topic: row.topic,
    houseId: row.house_id,
    aggregateId: row.aggregate_id,
    sequence: BigInt(row.sequence),
    payload: payload as Readonly<Record<string, unknown>>,
    occurredAt: row.created_at,
  };
}

/**
 * Exported so the plan check reads the same statement the read runs. A regression that
 * hides the window floor from the planner costs a scan of the House's whole outbox.
 */
export const NIGHT_RAIL_EVENT_SQL = `with found as (
  select event.id,
         event.topic,
         event.aggregate_id::text as aggregate_id,
         event.sequence::text as sequence,
         event.house_id::text as house_id,
         event.payload,
         event.created_at
    from outbox_events event
   -- The window floor stays an expression of this statement's own clock, so the planner can read
   -- it as an index bound. Behind a CTE it turns into a join filter over the whole House instead.
   where event.house_id = $2
     and event.created_at > least($3::timestamptz, now())
                            - make_interval(secs => $4::double precision)
     and event.topic = any($5::text[])
     and event.id::text <> all($10::text[])
     and (
           (event.topic = any($6::text[]) and event.aggregate_id = $1)
        or (event.topic = any($7::text[]) and event.payload->>'nightId' = $1::text)
        or (event.topic = any($8::text[])
            and event.aggregate_id in (select game.id
                                         from (${RAIL_GAMES}) game
                                        where game.night_id = $1 and game.house_id = $2))
         )
   order by event.created_at, event.id
   limit $9::int
)
-- One row always comes back, so a read that finds no event still carries the clock.
select now() as read_at, found.*
  from (values (1)) as one_row(present) left join found on true
 order by found.created_at, found.id`;

/** The bound parameters of `NIGHT_RAIL_EVENT_SQL`, in order. */
export function nightRailEventParameters(query: NightRailEventQuery): unknown[] {
  return [
    query.nightId,
    query.houseId,
    query.since,
    query.overlapSeconds,
    NIGHT_RAIL_TOPICS,
    NIGHT_AGGREGATE_TOPICS,
    CHAT_REALTIME_TOPICS,
    GAME_REALTIME_TOPICS,
    query.limit,
    query.exceptEventIds,
  ];
}

/**
 * [BM-038] The Night's events committed since the last read, by the rail rule above.
 *
 * Rows become visible in commit order, not in `created_at` order, so the window reaches back
 * `overlapSeconds` before the cursor and leaves out the ids the caller already has. A write
 * transaction that stays open longer than the overlap can still fall outside the window; the
 * page's own sequence-gap repair covers that. `least(since, now())` keeps a caller clock that
 * runs ahead of the database from lifting the window past what the database can see. The read
 * ignores `sent_at`, `failed_at` and `available_at`: a committed row is a fact whether or not the
 * dispatcher has published it yet.
 */
export async function readNightRailEvents(
  database: Queryable,
  query: NightRailEventQuery,
): Promise<NightRailEventPage> {
  const result = await database.query<NightRailEventRow>(
    NIGHT_RAIL_EVENT_SQL,
    nightRailEventParameters(query),
  );
  const first = result.rows[0];
  if (first === undefined) throw new Error('Night rail event read returned no window');
  const rows = result.rows.filter((row) => row.id !== null);
  return {
    events: rows.map(parseRow),
    readAt: first.read_at,
    truncated: rows.length >= query.limit,
  };
}
