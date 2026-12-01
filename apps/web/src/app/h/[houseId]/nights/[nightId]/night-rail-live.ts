import {
  houseChatSnapshotSchema,
  nightPresenceResponseSchema,
  realtimeTokenResponseSchema,
  type HouseChatSnapshotResponse,
  type NightPresenceResponse,
  type NightRailSnapshotResponse,
  type RealtimeTokenResponse,
} from '@between-moves/contracts';
import { NIGHT_CHAT_DELETED_TOPIC, NIGHT_CHAT_POSTED_TOPIC } from '@between-moves/domain';
import { applyOrRepairHouseChat } from './chat-realtime';
import {
  startNightPresence,
  type NightPresenceBrowserWindow,
  type NightPresenceLifecycleOptions,
  type NightPresenceSource,
} from './night-presence';
import { applyOrRepairNightRail } from './rail-realtime';

const CHAT_RETRY_MS = 30_000;

export interface NightRailRequests {
  readonly mintToken: () => Promise<RealtimeTokenResponse>;
  readonly changePresence: NightPresenceLifecycleOptions['changePresence'];
  readonly refetchChat: () => Promise<HouseChatSnapshotResponse>;
  readonly refetchRail: () => Promise<NightRailSnapshotResponse>;
}

export async function refetchChat(
  houseId: string,
  nightId: string,
): Promise<HouseChatSnapshotResponse> {
  const response = await fetch(`/api/houses/${houseId}/nights/${nightId}/chat?repair=1`, {
    headers: { 'Cache-Control': 'no-store' },
  });
  if (!response.ok) throw new Error('House chat could not be repaired.');
  return houseChatSnapshotSchema.parse(await response.json());
}

export function nightRailRequests(houseId: string, nightId: string): NightRailRequests {
  const base = `/api/houses/${houseId}/nights/${nightId}`;
  return {
    async mintToken() {
      const response = await fetch(`${base}/realtime-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!response.ok) throw new Error('Presence identity could not be signed.');
      return realtimeTokenResponseSchema.parse(await response.json());
    },
    async changePresence(command, keepalive = false) {
      const response = await fetch(`${base}/presence`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(command),
        keepalive,
      });
      if (!response.ok) throw new Error('Night presence could not be updated.');
      return nightPresenceResponseSchema.parse(await response.json());
    },
    refetchChat: () => refetchChat(houseId, nightId),
    async refetchRail() {
      const response = await fetch(`${base}/rail?repair=1`, {
        headers: { 'Cache-Control': 'no-store' },
      });
      if (!response.ok) throw new Error('The Night rail could not be repaired.');
      return (await response.json()) as NightRailSnapshotResponse;
    },
  };
}

function wireEvent(data: string): {
  topic: string;
  aggregateId: string;
  sequence: string;
  payload: Readonly<Record<string, unknown>>;
} | null {
  try {
    const envelope = JSON.parse(data) as {
      name?: unknown;
      sequence?: unknown;
      data?: unknown;
    };
    if (
      typeof envelope.name !== 'string' ||
      typeof envelope.sequence !== 'string' ||
      envelope.data === null ||
      typeof envelope.data !== 'object' ||
      Array.isArray(envelope.data)
    ) {
      return null;
    }
    const payload = envelope.data as Readonly<Record<string, unknown>>;
    if (typeof payload.aggregateId !== 'string') return null;
    return {
      topic: envelope.name,
      aggregateId: payload.aggregateId,
      sequence: envelope.sequence,
      payload,
    };
  } catch {
    return null;
  }
}

export function retainNewerPresence(
  incoming: NightRailSnapshotResponse,
  latest: NightRailSnapshotResponse,
  presenceRevisionAtStart: number,
  currentPresenceRevision: number,
): NightRailSnapshotResponse {
  if (presenceRevisionAtStart === currentPresenceRevision) return incoming;
  return {
    ...incoming,
    presence: latest.presence,
    presenceCount: latest.presenceCount,
  };
}

export interface NightRailLiveSource extends NightPresenceSource {
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent<string>) => void) | null;
  close(): void;
}

export interface NightRailLiveOptions {
  readonly connect: () => NightRailLiveSource;
  readonly browserWindow: NightPresenceBrowserWindow;
  readonly requests: NightRailRequests;
  readonly readSnapshot: () => NightRailSnapshotResponse;
  readonly updateSnapshot: (
    update: (current: NightRailSnapshotResponse) => NightRailSnapshotResponse,
  ) => void;
  readonly readChat: () => HouseChatSnapshotResponse | undefined;
  readonly applyChat: (incoming: HouseChatSnapshotResponse) => void;
  readonly onLive: () => void;
}

/** [BM-038] [BM-040] One stream carries rail, chat and presence events until the returned stop runs. */
export function startNightRailLive(options: NightRailLiveOptions): () => void {
  const { requests } = options;
  let cancelled = false;
  let chatRetry: ReturnType<typeof setTimeout> | undefined;
  let presenceRevision = 0;
  const source = options.connect();
  const loadDurableChat = () => {
    if (cancelled || options.readChat() === undefined) return;
    void requests
      .refetchChat()
      .then((incoming) => {
        if (cancelled) return;
        options.applyChat(incoming);
        options.onLive();
      })
      .catch(() => {
        if (!cancelled) chatRetry = setTimeout(loadDurableChat, CHAT_RETRY_MS);
      });
  };
  source.onopen = () => {
    if (options.readChat() === undefined) {
      options.onLive();
      return;
    }
    loadDurableChat();
  };
  source.onmessage = (event) => {
    const incoming = wireEvent(event.data);
    if (incoming === null) return;
    if (incoming.topic === NIGHT_CHAT_POSTED_TOPIC || incoming.topic === NIGHT_CHAT_DELETED_TOPIC) {
      const currentChat = options.readChat();
      if (currentChat === undefined) return;
      void applyOrRepairHouseChat(currentChat, incoming, requests.refetchChat)
        .then((result) => {
          if (!cancelled) options.applyChat(result.snapshot);
        })
        .catch(() => loadDurableChat());
      return;
    }
    const presenceRevisionAtStart = presenceRevision;
    void applyOrRepairNightRail(options.readSnapshot(), incoming, requests.refetchRail).then(
      (result) => {
        const next = retainNewerPresence(
          result.snapshot,
          options.readSnapshot(),
          presenceRevisionAtStart,
          presenceRevision,
        );
        options.updateSnapshot(() => next);
      },
    );
  };
  const applyPresence = (presence: NightPresenceResponse) => {
    if (cancelled) return;
    const nextPresence = {
      presence: presence.presence,
      presenceCount: presence.presenceCount,
    };
    presenceRevision += 1;
    options.updateSnapshot((current) => ({ ...current, ...nextPresence }));
  };
  const stopPresence = startNightPresence({
    source,
    browserWindow: options.browserWindow,
    mintToken: requests.mintToken,
    changePresence: requests.changePresence,
    onPresence: applyPresence,
  });
  return () => {
    cancelled = true;
    if (chatRetry !== undefined) clearTimeout(chatRetry);
    stopPresence();
    source.onopen = null;
    source.close();
  };
}
