import type { RealtimePublishEnvelope } from '@between-moves/adapters';
import type { NightPresenceSnapshot, SignedRealtimePresence } from '@between-moves/domain';
import type { NightPresenceStore } from '../modules/nights/presence';
import type { NightRailEventFeed } from './night-rail-event-feed';
import type { RealtimeNightFanout } from './realtime-fanout';
import { realtimeStream } from './realtime-stream';

/** Shared-store presence and the Night's own events are read on the same beat. */
const POLL_INTERVAL_MS = 2_000;

export interface NightRailStreamScope {
  readonly houseId: string;
  readonly nightId: string;
  /** Presence as the page's snapshot already holds it. */
  readonly presence: readonly SignedRealtimePresence[];
}

export interface NightRailStreamDependencies {
  readonly fanout: Pick<RealtimeNightFanout, 'subscribe'>;
  readonly presenceStore: NightPresenceStore;
  readonly events: NightRailEventFeed;
  readonly metrics: { setPresenceCount(count: number): void };
}

/**
 * [BM-038] One Night rail stream.
 *
 * The process-local fan-out is the fast path. Reading the Night's events from the database is
 * what makes delivery certain when the worker's publish landed on another instance, which holds
 * none of this page's subscribers. Both paths run through one feed, so each event reaches the
 * page once and the page cannot tell which path brought it.
 */
export function nightRailStream(
  signal: AbortSignal,
  scope: NightRailStreamScope,
  dependencies: NightRailStreamDependencies,
): ReadableStream<Uint8Array> {
  return realtimeStream(signal, (send) => {
    let closed = false;
    let readingPresence = false;
    let readingEvents = false;
    let lastPresence = JSON.stringify(scope.presence);
    const emitPresence = (presence: NightPresenceSnapshot) => {
      if (closed) return;
      const fingerprint = JSON.stringify(presence.members);
      if (fingerprint === lastPresence) return;
      lastPresence = fingerprint;
      dependencies.metrics.setPresenceCount(presence.members.length);
      send(
        `event: presence\ndata: ${JSON.stringify({
          presence: presence.members,
          presenceCount: presence.members.length,
        })}\n\n`,
      );
    };
    const refreshPresence = async () => {
      if (closed || readingPresence) return;
      readingPresence = true;
      try {
        emitPresence(
          await dependencies.presenceStore.readPublic(scope.houseId, scope.nightId, new Date()),
        );
      } catch {
        // A transient shared-store failure does not terminate an authenticated rail stream.
      } finally {
        readingPresence = false;
      }
    };
    const sendEvent = (envelope: RealtimePublishEnvelope) => {
      if (closed) return;
      send(`data: ${JSON.stringify(envelope)}\n\n`);
    };
    const refreshEvents = async () => {
      if (closed || readingEvents) return;
      readingEvents = true;
      try {
        for (const envelope of await dependencies.events.read()) sendEvent(envelope);
      } catch {
        // A failed read does not terminate the stream; the next read covers the same window.
      } finally {
        readingEvents = false;
      }
    };
    const unsubscribeRail = dependencies.fanout.subscribe(scope.nightId, (envelope) => {
      if (dependencies.events.claim(envelope)) sendEvent(envelope);
    });
    const unsubscribePresence = dependencies.presenceStore.subscribe?.(
      scope.houseId,
      scope.nightId,
      emitPresence,
    );
    // Shared-store polling carries presence changes across serverless instances, and the event
    // read carries this Night's events across them.
    const poll = setInterval(() => {
      void refreshPresence();
      void refreshEvents();
    }, POLL_INTERVAL_MS);
    // An event can commit between the page's snapshot read and this stream, so read once now.
    void refreshEvents();
    return () => {
      closed = true;
      clearInterval(poll);
      unsubscribeRail();
      unsubscribePresence?.();
    };
  });
}
