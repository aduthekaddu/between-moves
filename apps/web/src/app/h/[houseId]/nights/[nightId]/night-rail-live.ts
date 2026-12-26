import {
  houseChatSnapshotSchema,
  nightPresenceResponseSchema,
  nightRailSnapshotSchema,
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
import { applyOrRepairNightRail, compareNightRailSnapshots } from './rail-realtime';

const DURABLE_READ_RETRY_MS = 30_000;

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
      return nightRailSnapshotSchema.parse(await response.json());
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

function lacksBoardOnScreen(
  incoming: NightRailSnapshotResponse,
  current: NightRailSnapshotResponse,
): boolean {
  const known = new Set(
    [...incoming.activeBoards, ...incoming.recentResults].map((game) => game.gameId),
  );
  return current.activeBoards.some((board) => !known.has(board.gameId));
}

type DurableReadState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'reading'; readonly again: boolean }
  | { readonly kind: 'waiting'; readonly retry: ReturnType<typeof setTimeout> }
  | { readonly kind: 'stopped' };

/**
 * One durable read at a time. A request during a read runs one more read after it, and a read
 * that fails or cannot be applied is tried again after DURABLE_READ_RETRY_MS.
 */
function durableRead<T>(read: () => Promise<T>, apply: (value: T) => void) {
  let state: DurableReadState = { kind: 'idle' };
  const settle = (failed: boolean) => {
    if (state.kind !== 'reading') return;
    const { again } = state;
    state = { kind: 'idle' };
    if (again) request();
    else if (failed) state = { kind: 'waiting', retry: setTimeout(request, DURABLE_READ_RETRY_MS) };
  };
  const request = () => {
    if (state.kind === 'stopped') return;
    if (state.kind === 'reading') {
      state = { kind: 'reading', again: true };
      return;
    }
    if (state.kind === 'waiting') clearTimeout(state.retry);
    state = { kind: 'reading', again: false };
    void read()
      .then((value) => {
        if (state.kind !== 'stopped') apply(value);
      })
      .then(
        () => settle(false),
        () => settle(true),
      );
  };
  const stop = () => {
    if (state.kind === 'waiting') clearTimeout(state.retry);
    state = { kind: 'stopped' };
  };
  return { request, stop };
}

export interface NightRailLiveSource extends NightPresenceSource {
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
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
  /** Whether the stream is open and the page has caught up with it. */
  readonly setLive: (live: boolean) => void;
  /** Called once a canonical rail read confirms an ended Night with no active boards. */
  readonly onIdle?: () => void;
}

const isEndedEmpty = (snapshot: NightRailSnapshotResponse) =>
  snapshot.state === 'ended' && snapshot.activeBoards.length === 0;

/** An open stream is live once every read in `waitingFor` lands; those reads cover what it missed. */
type StreamState =
  | { readonly kind: 'connecting' }
  | { readonly kind: 'open'; readonly waitingFor: ReadonlySet<'rail' | 'chat'> }
  | { readonly kind: 'interrupted' };

/** [BM-038] [BM-040] One stream carries rail, chat and presence events until the returned stop runs. */
export function startNightRailLive(options: NightRailLiveOptions): () => void {
  const { requests } = options;
  let cancelled = false;
  let presenceRevision = 0;
  let railRevision = 0;
  const revisions = () => ({ presence: presenceRevision, rail: railRevision });
  let stream: StreamState = { kind: 'connecting' };
  let connection = 0;
  const isCurrentConnection = (readOn: number) => stream.kind === 'open' && readOn === connection;
  const caughtUp = (part: 'rail' | 'chat', readOn: number) => {
    // A read that started before this connection opened can miss events sent in between.
    if (stream.kind !== 'open' || readOn !== connection) return;
    const waitingFor = new Set(stream.waitingFor);
    waitingFor.delete(part);
    stream = { kind: 'open', waitingFor };
    if (waitingFor.size === 0) options.setLive(true);
  };
  const source = options.connect();
  const durableChat = durableRead(
    async () => {
      const readOn = connection;
      return { chat: await requests.refetchChat(), readOn };
    },
    (read) => {
      options.applyChat(read.chat);
      caughtUp('chat', read.readOn);
    },
  );
  const writeRail = (
    incoming: NightRailSnapshotResponse,
    atStart: ReturnType<typeof revisions>,
  ): boolean => {
    if (cancelled) return false;
    const current = options.readSnapshot();
    const order = compareNightRailSnapshots(incoming, current);
    // A read that started after the last change on screen cannot be behind it, whatever is missing.
    if (atStart.rail !== railRevision) {
      if (order === 'older') {
        // A board the read lacks started after it or has ended. Only a later read can tell.
        if (lacksBoardOnScreen(incoming, current)) {
          durableRail.request();
          return false;
        }
        return true;
      }
      if (order === 'mixed') throw new Error('The rail read is behind the rail on screen.');
    }
    const next = retainNewerPresence(incoming, current, atStart.presence, presenceRevision);
    railRevision += 1;
    options.updateSnapshot(() => next);
    return true;
  };
  const durableRail = durableRead(
    async () => {
      const atStart = revisions();
      const readOn = connection;
      return { snapshot: await requests.refetchRail(), atStart, readOn };
    },
    (read) => {
      if (writeRail(read.snapshot, read.atStart)) {
        caughtUp('rail', read.readOn);
        if (
          isCurrentConnection(read.readOn) &&
          isEndedEmpty(read.snapshot) &&
          isEndedEmpty(options.readSnapshot())
        ) {
          options.onIdle?.();
        }
      }
    },
  );
  source.onopen = () => {
    const waitingFor = new Set<'rail' | 'chat'>();
    // Events sent during an interruption are lost, so read what they would have changed.
    if (stream.kind === 'interrupted') waitingFor.add('rail');
    if (options.readChat() !== undefined) waitingFor.add('chat');
    connection += 1;
    stream = { kind: 'open', waitingFor };
    if (waitingFor.size === 0) options.setLive(true);
    if (waitingFor.has('rail')) durableRail.request();
    if (waitingFor.has('chat')) durableChat.request();
  };
  source.onerror = () => {
    stream = { kind: 'interrupted' };
    options.setLive(false);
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
        .catch(() => durableChat.request());
      return;
    }
    const atStart = revisions();
    const readOn = connection;
    void applyOrRepairNightRail(options.readSnapshot(), incoming, requests.refetchRail)
      .then((result) => {
        if (result.outcome === 'ignored') return;
        const written = writeRail(result.snapshot, atStart);
        if (written && options.onIdle !== undefined && isEndedEmpty(options.readSnapshot())) {
          if (
            result.outcome === 'repaired' &&
            isCurrentConnection(readOn) &&
            isEndedEmpty(result.snapshot)
          ) {
            options.onIdle();
          } else {
            durableRail.request();
          }
        }
      })
      .catch(() => durableRail.request());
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
    durableChat.stop();
    durableRail.stop();
    stopPresence();
    source.onopen = null;
    source.onerror = null;
    source.close();
  };
}
