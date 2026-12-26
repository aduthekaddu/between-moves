import type { RealtimePublishEnvelope } from '@between-moves/adapters';
import { isGameRealtimeTopic } from '@between-moves/domain';
import { RealtimeSubscribers } from './realtime-subscribers';

const RECENT_EVENT_LIMIT = 10_000;

export type RealtimeFanoutListener = (envelope: RealtimePublishEnvelope) => void;

/** [BM-038] [BM-043] Process-local Night and Game subscribers. */
export class RealtimeNightFanout {
  private readonly listeners = new RealtimeSubscribers<RealtimePublishEnvelope>();
  private readonly gameListeners = new RealtimeSubscribers<RealtimePublishEnvelope>();
  private readonly seen = new Set<string>();

  publish(nightId: string | null, envelope: RealtimePublishEnvelope): 'published' | 'duplicate' {
    if (this.seen.has(envelope.id)) return 'duplicate';
    this.seen.add(envelope.id);
    if (this.seen.size > RECENT_EVENT_LIMIT) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    if (nightId !== null) this.listeners.publish(nightId, envelope);
    if (isGameRealtimeTopic(envelope.name)) this.gameListeners.publish(envelope.channel, envelope);
    return 'published';
  }

  subscribe(nightId: string, listener: RealtimeFanoutListener): () => void {
    return this.listeners.subscribe(nightId, listener);
  }

  subscribeGame(channel: string, listener: RealtimeFanoutListener): () => void {
    return this.gameListeners.subscribe(channel, listener);
  }
}

const globalFanout = globalThis as typeof globalThis & {
  betweenMovesRealtimeFanout?: RealtimeNightFanout;
};

export function getRealtimeNightFanout(): RealtimeNightFanout {
  globalFanout.betweenMovesRealtimeFanout ??= new RealtimeNightFanout();
  return globalFanout.betweenMovesRealtimeFanout;
}
