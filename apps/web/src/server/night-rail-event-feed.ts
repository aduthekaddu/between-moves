import {
  HmacRealtimeChannelResolver,
  realtimePublishEnvelope,
  type RealtimePublishEnvelope,
} from '@between-moves/adapters';
import { readNightRailEvents } from '@between-moves/db';
import type { Pool } from 'pg';

/**
 * How far back of the cursor each read reaches. Rows become visible in commit order, not in
 * `created_at` order, so a row whose transaction opened before the last read and committed after
 * it still falls inside this window.
 */
const OVERLAP_SECONDS = 10;
const OVERLAP_MS = OVERLAP_SECONDS * 1_000;

/** A safety valve, far above what one Night produces in a poll interval. */
const READ_LIMIT = 200;

export interface NightRailEventFeedOptions {
  readonly database: Pick<Pool, 'query'>;
  readonly serverKey: string;
  readonly houseId: string;
  readonly nightId: string;
  /** Taken before the page's durable snapshot read, so the first read covers the gap after it. */
  readonly since: Date;
}

export interface NightRailEventFeed {
  /** True when this event has not reached the page yet, and claims it. */
  claim(envelope: RealtimePublishEnvelope): boolean;
  /** This Night's events committed since the last read that have not reached the page. */
  read(): Promise<readonly RealtimePublishEnvelope[]>;
}

/**
 * [BM-038] One open rail stream's view of its Night's events in the database.
 *
 * The process-local fan-out and this read both lead to the same page, and a published event
 * reaches both, so the feed holds the ids it has already sent and hands each event over once.
 * Ids drop out of that set once the read window has moved past them.
 */
export function createNightRailEventFeed(options: NightRailEventFeedOptions): NightRailEventFeed {
  const channels = new HmacRealtimeChannelResolver(options.serverKey);
  const claimed = new Map<string, number>();
  let cursor = options.since;

  const claim = (envelope: RealtimePublishEnvelope): boolean => {
    if (claimed.has(envelope.id)) return false;
    claimed.set(envelope.id, Date.parse(envelope.occurredAt));
    return true;
  };

  return {
    claim,
    async read() {
      const page = await readNightRailEvents(options.database, {
        houseId: options.houseId,
        nightId: options.nightId,
        since: cursor,
        overlapSeconds: OVERLAP_SECONDS,
        limit: READ_LIMIT,
      });
      const fresh: RealtimePublishEnvelope[] = [];
      for (const event of page.events) {
        const channel = channels.channelFor(event);
        if (channel === null) continue;
        const envelope = realtimePublishEnvelope({ ...event, channel });
        if (claim(envelope)) fresh.push(envelope);
      }
      // A page cut short by the limit opens the next window right after its last event. Reaching back
      // from there would return the same page again when one window holds more than the limit.
      const last = page.events.at(-1);
      cursor =
        page.truncated && last !== undefined
          ? new Date(Math.min(last.occurredAt.getTime() + OVERLAP_MS, page.readAt.getTime()))
          : page.readAt;
      const dropBefore = cursor.getTime() - OVERLAP_MS;
      for (const [id, occurredAt] of claimed) {
        if (occurredAt <= dropBefore) claimed.delete(id);
      }
      return fresh;
    },
  };
}
