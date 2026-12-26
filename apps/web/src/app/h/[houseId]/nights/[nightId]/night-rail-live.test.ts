import type {
  HouseChatSnapshotResponse,
  NightPresenceCommandBody,
  NightPresenceResponse,
  NightRailSnapshotResponse,
  RealtimeTokenResponse,
} from '@between-moves/contracts';
import { NIGHT_CHAT_POSTED_TOPIC } from '@between-moves/domain';
import { describe, expect, it, vi } from 'vitest';
import { retainNewerChatSnapshot } from './chat-realtime';
import {
  retainNewerPresence,
  startNightRailLive,
  type NightRailLiveSource,
} from './night-rail-live';

const ada = {
  clientId: '01941f29-7c00-7000-8000-000000000101',
  displayName: 'Ada',
  signature: 'a'.repeat(43),
};
const bea = {
  clientId: '01941f29-7c00-7000-8000-000000000102',
  displayName: 'Bea',
  signature: 'b'.repeat(43),
};
const boardId = '01941f29-7c00-7000-8000-000000000801';

const rail: NightRailSnapshotResponse = {
  houseId: '01941f29-7c00-7000-8000-000000000201',
  nightId: '01941f29-7c00-7000-8000-000000000901',
  seasonId: '01941f29-7c00-7000-8000-000000000701',
  state: 'live',
  scheduledStart: '2026-09-04T14:00:00.000Z',
  scheduledEnd: '2026-09-04T16:00:00.000Z',
  startedAt: '2026-09-04T14:00:00.000Z',
  endedAt: null,
  nightSequence: '1',
  presence: [],
  presenceCount: 0,
  activeBoards: [
    {
      gameId: boardId,
      sequence: '1',
      currentFen: '8/8/8/8/4P3/8/8/8 b - - 0 1',
      currentPly: 1,
      sideToMove: 'black',
      lastSan: 'e4',
      white: { membershipId: '01941f29-7c00-7000-8000-000000000621', name: 'Ada' },
      black: { membershipId: '01941f29-7c00-7000-8000-000000000623', name: 'Bea' },
    },
  ],
  recentResults: [],
};

const chat: HouseChatSnapshotResponse = {
  houseId: rail.houseId,
  nightId: rail.nightId,
  chatSequence: '1',
  currentMembershipId: '01941f29-7c00-7000-8000-000000000621',
  canModerate: false,
  messages: [
    {
      id: '01941f29-7c00-7000-8000-000000000811',
      membershipId: '01941f29-7c00-7000-8000-000000000623',
      authorDisplayName: 'Bea',
      body: 'Already durable',
      sequence: '1',
      createdAt: '2026-09-18T14:00:00.000Z',
    },
  ],
};

const caughtUp = {
  id: '01941f29-7c00-7000-8000-000000000813',
  membershipId: '01941f29-7c00-7000-8000-000000000621',
  authorDisplayName: 'Ada',
  body: 'Caught up',
  sequence: '3',
  createdAt: '2026-09-18T14:03:00.000Z',
};
const durableChat: HouseChatSnapshotResponse = {
  ...chat,
  chatSequence: '3',
  messages: [...chat.messages, caughtUp],
};

const identity: RealtimeTokenResponse = {
  token: 't'.repeat(32),
  expiresAt: new Date(Date.now() + 120_000).toISOString(),
  clientId: ada.clientId,
  publicKey: 'public-key',
  channels: { night: 'n'.repeat(16), games: [] },
  presence: ada,
};

function liveSession(
  initialChat?: HouseChatSnapshotResponse,
  options?: {
    readonly initialRail?: NightRailSnapshotResponse;
    readonly onIdle?: () => void;
  },
) {
  const presenceListeners = new Set<(event: MessageEvent<string>) => void>();
  const windowListeners = new Map<'pagehide' | 'pageshow', () => void>();
  const close = vi.fn();
  const source: NightRailLiveSource = {
    onopen: null,
    onerror: null,
    onmessage: null,
    addEventListener: (_type, listener) => presenceListeners.add(listener),
    removeEventListener: (_type, listener) => presenceListeners.delete(listener),
    close,
  };
  const requests = {
    mintToken: vi.fn(async () => identity),
    changePresence: vi.fn(
      async (command: NightPresenceCommandBody): Promise<NightPresenceResponse> =>
        command.kind === 'enter'
          ? { presence: [ada], presenceCount: 1 }
          : { presence: [], presenceCount: 0 },
    ),
    refetchChat: vi.fn(async () => durableChat),
    refetchRail: vi.fn(async (): Promise<NightRailSnapshotResponse> => rail),
  };
  const connect = vi.fn(() => source);
  const setLive = vi.fn();
  let snapshot = options?.initialRail ?? rail;
  let currentChat = initialChat;
  const stop = startNightRailLive({
    connect,
    browserWindow: {
      addEventListener: (type, listener) => windowListeners.set(type, listener),
      removeEventListener: (type, listener) => {
        if (windowListeners.get(type) === listener) windowListeners.delete(type);
      },
    },
    requests,
    readSnapshot: () => snapshot,
    updateSnapshot: (update) => {
      snapshot = update(snapshot);
    },
    readChat: () => currentChat,
    applyChat: (incoming) => {
      currentChat = retainNewerChatSnapshot(incoming, currentChat ?? incoming);
    },
    setLive,
    ...(options?.onIdle ? { onIdle: options.onIdle } : {}),
  });
  return {
    stop,
    connect,
    close,
    requests,
    setLive,
    get snapshot() {
      return snapshot;
    },
    get chat() {
      return currentChat;
    },
    open() {
      source.onopen?.(new Event('open'));
    },
    interrupt() {
      source.onerror?.(new Event('error'));
    },
    message(data: string) {
      source.onmessage?.(new MessageEvent<string>('message', { data }));
    },
    event(topic: string, aggregateId: string, sequence: string, payload: object) {
      this.message(JSON.stringify({ name: topic, sequence, data: { aggregateId, ...payload } }));
    },
    presence(presence: NightPresenceResponse) {
      const event = new MessageEvent<string>('presence', { data: JSON.stringify(presence) });
      for (const listener of presenceListeners) listener(event);
    },
    pagehide() {
      windowListeners.get('pagehide')?.();
    },
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const repairedRail: NightRailSnapshotResponse = {
  ...rail,
  nightSequence: '2',
  activeBoards: [
    {
      ...rail.activeBoards[0]!,
      sequence: '9',
      currentFen: '8/8/8/8/8/5N2/8/8 b - - 1 5',
      currentPly: 9,
      lastSan: 'Nf3',
    },
  ],
};

function gapEvent(session: ReturnType<typeof liveSession>): void {
  session.event('game.move-accepted', boardId, '9', {
    ply: 9,
    san: 'Nf3',
    fenAfter: '8/8/8/8/8/5N2/8/8 b - - 1 5',
    sideToMove: 'black',
  });
}

function moveEvent(session: ReturnType<typeof liveSession>, sequence: string): void {
  session.event('game.move-accepted', boardId, sequence, {
    ply: Number(sequence),
    san: 'Nf3',
    fenAfter: '8/8/8/8/8/5N2/8/8 b - - 1 5',
    sideToMove: 'black',
  });
}

function railAt(sequence: string, nightSequence = rail.nightSequence): NightRailSnapshotResponse {
  return {
    ...rail,
    nightSequence,
    activeBoards: [{ ...rail.activeBoards[0]!, sequence, currentPly: Number(sequence) }],
  };
}

const newBoard = {
  ...rail.activeBoards[0]!,
  gameId: '01941f29-7c00-7000-8000-000000000802',
  sequence: '1',
};

function postChat(session: ReturnType<typeof liveSession>, message: typeof caughtUp): void {
  session.event(NIGHT_CHAT_POSTED_TOPIC, message.id, '1', {
    nightId: chat.nightId,
    messageId: message.id,
    membershipId: message.membershipId,
    authorDisplayName: message.authorDisplayName,
    body: message.body,
    createdAt: message.createdAt,
    chatSequence: message.sequence,
  });
}

const later = {
  ...caughtUp,
  id: '01941f29-7c00-7000-8000-000000000815',
  body: 'Later',
  sequence: '5',
  createdAt: '2026-09-18T14:05:00.000Z',
};
const serverChat: HouseChatSnapshotResponse = {
  ...chat,
  chatSequence: '5',
  messages: [...durableChat.messages, later],
};

function pending<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve: (value) => resolve(value) };
}

function collectUnhandledRejections(): { readonly reasons: unknown[]; stop(): void } {
  const reasons: unknown[] = [];
  const record = (reason: unknown) => reasons.push(reason);
  process.on('unhandledRejection', record);
  return { reasons, stop: () => process.off('unhandledRejection', record) };
}

describe('Night rail live session', () => {
  it('[BM-039] does not let a stale rail refresh erase newer presence', () => {
    const incoming = { ...rail, presence: [], presenceCount: 0 };
    const latest = { ...rail, presence: [ada], presenceCount: 1 };

    expect(retainNewerPresence(incoming, latest, 0, 1)).toMatchObject({
      presence: latest.presence,
      presenceCount: 1,
    });
    expect(retainNewerPresence(incoming, latest, 1, 1)).toBe(incoming);
  });

  it('[BM-039] enters presence once on one stream, then leaves and closes it on stop', async () => {
    const session = liveSession();
    await settle();

    expect(session.connect).toHaveBeenCalledOnce();
    expect(session.requests.mintToken).toHaveBeenCalledOnce();
    expect(session.requests.changePresence).toHaveBeenCalledOnce();
    expect(session.requests.changePresence).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'enter' }),
    );
    expect(session.snapshot.presence).toEqual([ada]);

    session.presence({ presence: [ada, bea], presenceCount: 2 });
    expect(session.snapshot.presenceCount).toBe(2);
    expect(session.snapshot.activeBoards).toEqual(rail.activeBoards);
    expect(session.close).not.toHaveBeenCalled();

    session.stop();
    expect(session.close).toHaveBeenCalledOnce();
    expect(session.requests.changePresence).toHaveBeenCalledTimes(2);
    expect(session.requests.changePresence).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'leave' }),
      true,
    );

    session.presence({ presence: [], presenceCount: 0 });
    session.pagehide();
    await settle();
    expect(session.snapshot.presenceCount).toBe(2);
    expect(session.requests.changePresence).toHaveBeenCalledTimes(2);
    expect(session.connect).toHaveBeenCalledOnce();
  });

  it('[BM-038] turns live on open at once when the Night has no chat', () => {
    const session = liveSession();

    session.open();

    expect(session.setLive.mock.calls).toEqual([[true]]);
    expect(session.requests.refetchChat).not.toHaveBeenCalled();
    session.stop();
  });

  it('[BM-038] reads the rail again when the stream reopens after an interruption', async () => {
    const session = liveSession();
    const opponentMoved = {
      ...rail,
      activeBoards: rail.activeBoards.map((board) => ({ ...board, sequence: '2', lastSan: 'e5' })),
    };
    session.requests.refetchRail.mockResolvedValue(opponentMoved);

    session.open();
    await settle();
    expect(session.requests.refetchRail).not.toHaveBeenCalled();

    session.interrupt();
    session.open();
    await settle();
    expect(session.requests.refetchRail).toHaveBeenCalledOnce();
    expect(session.snapshot.activeBoards[0]?.lastSan).toBe('e5');
    session.stop();
  });

  it('[BM-038] turns live on again only after the rail read that follows a reopen lands', async () => {
    const session = liveSession();
    session.open();
    expect(session.setLive).toHaveBeenLastCalledWith(true);
    const rereading = pending<NightRailSnapshotResponse>();
    session.requests.refetchRail.mockImplementationOnce(() => rereading.promise);

    session.interrupt();
    session.open();
    await settle();
    expect(session.setLive).toHaveBeenLastCalledWith(false);

    rereading.resolve(rail);
    await settle();
    expect(session.setLive).toHaveBeenLastCalledWith(true);
    session.stop();
  });

  it('[BM-040] does not count a chat read from before the reopen as caught up', async () => {
    const beforeDrop = pending<HouseChatSnapshotResponse>();
    const afterReopen = pending<HouseChatSnapshotResponse>();
    const session = liveSession(chat);
    session.requests.refetchChat
      .mockImplementationOnce(() => beforeDrop.promise)
      .mockImplementationOnce(() => afterReopen.promise);
    session.open();
    session.interrupt();
    session.open();
    await settle();

    beforeDrop.resolve(chat);
    await settle();
    expect(session.setLive).not.toHaveBeenCalledWith(true);

    afterReopen.resolve(durableChat);
    await settle();
    expect(session.setLive).toHaveBeenLastCalledWith(true);
    expect(session.chat).toEqual(durableChat);
    session.stop();
  });

  it('[BM-038] drops a finished board whose result sorts below a full results list', async () => {
    const session = liveSession();
    const fullList = Array.from({ length: 8 }, (_, index) => ({
      gameId: `01941f29-7c00-7000-8000-00000000085${index}`,
      sequence: '9',
      result: 'draw' as const,
      resultReason: null,
      completedAt: `2026-09-04T15:0${8 - index}:00.000Z`,
      white: rail.activeBoards[0]!.white,
      black: rail.activeBoards[0]!.black,
    }));
    session.requests.refetchRail.mockResolvedValueOnce({ ...rail, recentResults: fullList });
    session.open();
    session.interrupt();
    session.open();
    await settle();
    expect(session.snapshot.recentResults).toHaveLength(8);
    expect(session.snapshot.activeBoards).toHaveLength(1);

    // The board ended while the stream was down, a moment before the results already on screen.
    session.requests.refetchRail.mockResolvedValueOnce({
      ...rail,
      activeBoards: [],
      recentResults: fullList,
    });
    session.interrupt();
    session.open();
    await settle();
    expect(session.snapshot.activeBoards).toEqual([]);
    session.stop();
  });

  it('[BM-038] drops a finished board when a Move lands on another board during the read', async () => {
    const session = liveSession();
    const fullList = Array.from({ length: 8 }, (_, index) => ({
      gameId: `01941f29-7c00-7000-8000-00000000085${index}`,
      sequence: '9',
      result: 'draw' as const,
      resultReason: null,
      completedAt: `2026-09-04T15:0${8 - index}:00.000Z`,
      white: rail.activeBoards[0]!.white,
      black: rail.activeBoards[0]!.black,
    }));
    const twoBoards = {
      ...rail,
      activeBoards: [...rail.activeBoards, newBoard],
      recentResults: fullList,
    };
    session.requests.refetchRail.mockResolvedValueOnce(twoBoards);
    session.open();
    session.interrupt();
    session.open();
    await settle();
    expect(session.snapshot.activeBoards).toHaveLength(2);

    // The new board ended while the stream was down, and its result is below the full list.
    const afterMove = { ...railAt('2'), recentResults: fullList };
    const rereading = pending<NightRailSnapshotResponse>();
    session.requests.refetchRail
      .mockImplementationOnce(() => rereading.promise)
      .mockResolvedValueOnce(afterMove);
    session.interrupt();
    session.open();
    moveEvent(session, '2');
    await settle();
    rereading.resolve(afterMove);
    await settle();
    expect(session.snapshot.activeBoards.map((board) => board.gameId)).toEqual([boardId]);
    expect(session.requests.refetchRail).toHaveBeenCalledTimes(3);
    session.stop();
  });

  it('[BM-038] shows a board as soon as its Game starts, before the first Move (#213)', async () => {
    const session = liveSession();
    await settle();
    const started = { ...newBoard, sequence: '0', currentPly: 0, lastSan: null };
    session.requests.refetchRail.mockResolvedValueOnce({
      ...rail,
      activeBoards: [...rail.activeBoards, started],
    });
    session.event('game.started', started.gameId, '0', { nightId: rail.nightId });
    await settle();
    expect(session.snapshot.activeBoards.map((board) => board.gameId)).toEqual([
      boardId,
      started.gameId,
    ]);

    session.event('game.started', started.gameId, '0', { nightId: rail.nightId });
    await settle();
    expect(session.requests.refetchRail).toHaveBeenCalledOnce();
    session.stop();
  });

  it('[BM-038] stops claiming live updates while the stream is interrupted', async () => {
    const session = liveSession(chat);
    let landChat: ((value: HouseChatSnapshotResponse) => void) | undefined;
    session.requests.refetchChat.mockReturnValueOnce(
      new Promise((resolve) => {
        landChat = resolve;
      }),
    );

    session.open();
    session.interrupt();
    landChat?.(durableChat);
    await settle();
    expect(session.setLive.mock.calls).toEqual([[false]]);

    session.open();
    await settle();
    expect(session.setLive.mock.calls).toEqual([[false], [true]]);
    session.stop();
  });

  it('[BM-040] turns live on open only after the durable chat read lands', async () => {
    const session = liveSession(chat);

    session.open();
    expect(session.setLive).not.toHaveBeenCalled();
    await settle();

    expect(session.requests.refetchChat).toHaveBeenCalledOnce();
    expect(session.chat).toEqual(durableChat);
    expect(session.setLive.mock.calls).toEqual([[true]]);
    session.stop();
  });

  it('[BM-040] retries the durable chat read every 30 seconds until stop', async () => {
    vi.useFakeTimers();
    try {
      const session = liveSession(chat);
      session.requests.refetchChat.mockRejectedValue(new Error('offline'));

      session.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(session.requests.refetchChat).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(session.requests.refetchChat).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.requests.refetchChat).toHaveBeenCalledTimes(2);

      session.stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(session.requests.refetchChat).toHaveBeenCalledTimes(2);
      expect(session.setLive).not.toHaveBeenCalled();
      expect(session.chat).toEqual(chat);
    } finally {
      vi.useRealTimers();
    }
  });

  it('[BM-038] [BM-040] sends rail events to the rail and chat events to chat', async () => {
    const session = liveSession(chat);
    await settle();

    session.event('game.move-accepted', boardId, '2', {
      ply: 2,
      san: 'e5',
      fenAfter: '8/8/8/4p3/4P3/8/8/8 w - - 0 2',
      sideToMove: 'white',
    });
    session.message('not json');
    session.event(NIGHT_CHAT_POSTED_TOPIC, caughtUp.id, '1', {
      nightId: chat.nightId,
      messageId: caughtUp.id,
      membershipId: caughtUp.membershipId,
      authorDisplayName: caughtUp.authorDisplayName,
      body: caughtUp.body,
      createdAt: caughtUp.createdAt,
      chatSequence: caughtUp.sequence,
    });
    await settle();

    expect(session.snapshot.activeBoards[0]).toMatchObject({
      sequence: '2',
      lastSan: 'e5',
      sideToMove: 'white',
    });
    expect(session.snapshot.nightSequence).toBe('1');
    expect(session.requests.refetchRail).not.toHaveBeenCalled();
    expect(session.requests.refetchChat).toHaveBeenCalledOnce();
    expect(session.chat).toEqual(durableChat);
    session.stop();
  });

  it('[BM-039] keeps presence that arrived while a rail repair was in flight', async () => {
    const session = liveSession();
    await settle();
    let finishRepair: (snapshot: NightRailSnapshotResponse) => void = () => undefined;
    session.requests.refetchRail.mockImplementation(
      () =>
        new Promise<NightRailSnapshotResponse>((resolve) => {
          finishRepair = resolve;
        }),
    );

    session.event('game.move-accepted', boardId, '9', {
      ply: 9,
      san: 'Nf3',
      fenAfter: '8/8/8/8/8/5N2/8/8 b - - 1 5',
      sideToMove: 'black',
    });
    await settle();
    expect(session.requests.refetchRail).toHaveBeenCalledOnce();

    session.presence({ presence: [ada, bea], presenceCount: 2 });
    finishRepair({ ...rail, nightSequence: '2', presence: [], presenceCount: 0 });
    await settle();

    expect(session.snapshot.nightSequence).toBe('2');
    expect(session.snapshot.presence).toEqual([ada, bea]);
    expect(session.snapshot.presenceCount).toBe(2);
    session.stop();
  });

  it('[BM-038] retries a failed rail repair read every 30 seconds until the rail is repaired', async () => {
    const rejections = collectUnhandledRejections();
    vi.useFakeTimers();
    try {
      const session = liveSession();
      await vi.advanceTimersByTimeAsync(0);
      session.requests.refetchRail
        .mockRejectedValueOnce(new Error('offline'))
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValue(repairedRail);

      gapEvent(session);
      await vi.advanceTimersByTimeAsync(0);
      expect(session.requests.refetchRail).toHaveBeenCalledTimes(2);
      expect(session.snapshot.activeBoards[0]?.sequence).toBe('1');
      await vi.advanceTimersByTimeAsync(29_999);
      expect(session.requests.refetchRail).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);

      expect(session.requests.refetchRail).toHaveBeenCalledTimes(3);
      expect(session.snapshot.nightSequence).toBe('2');
      expect(session.snapshot.activeBoards[0]).toMatchObject({ sequence: '9', lastSan: 'Nf3' });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(session.requests.refetchRail).toHaveBeenCalledTimes(3);
      session.stop();
    } finally {
      vi.useRealTimers();
    }
    await settle();
    rejections.stop();
    expect(rejections.reasons).toEqual([]);
  });

  it('[BM-038] stops retrying the rail read and writes nothing after stop', async () => {
    vi.useFakeTimers();
    try {
      const session = liveSession();
      await vi.advanceTimersByTimeAsync(0);
      session.requests.refetchRail.mockRejectedValue(new Error('offline'));

      gapEvent(session);
      await vi.advanceTimersByTimeAsync(0);
      expect(session.requests.refetchRail).toHaveBeenCalledTimes(2);
      session.stop();
      session.requests.refetchRail.mockResolvedValue(repairedRail);
      await vi.advanceTimersByTimeAsync(120_000);

      expect(session.requests.refetchRail).toHaveBeenCalledTimes(2);
      expect(session.snapshot.activeBoards[0]?.sequence).toBe('1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('[BM-040] keeps a chat post whose repair fails while a durable chat read is in flight', async () => {
    const rejections = collectUnhandledRejections();
    const firstDurable = pending<HouseChatSnapshotResponse>();
    const session = liveSession(chat);
    await settle();
    session.requests.refetchChat
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => firstDurable.promise)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(serverChat);

    postChat(session, caughtUp);
    await settle();
    postChat(session, later);
    await settle();
    firstDurable.resolve(durableChat);
    await settle();
    await settle();

    expect(session.requests.refetchChat).toHaveBeenCalledTimes(4);
    expect(session.chat?.chatSequence).toBe('5');
    expect(session.chat?.messages.map((message) => message.body)).toContain('Later');
    session.stop();
    await settle();
    rejections.stop();
    expect(rejections.reasons).toEqual([]);
  });

  it('[BM-040] reads chat again when the stream reopens while the first open read is in flight', async () => {
    const firstOpen = pending<HouseChatSnapshotResponse>();
    const session = liveSession(chat);
    await settle();
    session.requests.refetchChat
      .mockImplementationOnce(() => firstOpen.promise)
      .mockResolvedValue(serverChat);

    session.open();
    await settle();
    session.open();
    firstOpen.resolve(durableChat);
    await settle();
    await settle();

    expect(session.requests.refetchChat).toHaveBeenCalledTimes(2);
    expect(session.chat?.chatSequence).toBe('5');
    session.stop();
  });

  it('[BM-040] retries the durable chat read when the chat it read cannot be applied', async () => {
    const rejections = collectUnhandledRejections();
    vi.useFakeTimers();
    try {
      const session = liveSession(chat);
      session.requests.refetchChat
        .mockResolvedValueOnce({
          ...durableChat,
          messages: [{ ...caughtUp, createdAt: '2026-99-01T00:00:00.000Z' }],
        })
        .mockResolvedValue(durableChat);

      session.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(session.chat).toEqual(chat);
      expect(session.setLive).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);

      expect(session.requests.refetchChat).toHaveBeenCalledTimes(2);
      expect(session.chat?.chatSequence).toBe('3');
      expect(session.setLive.mock.calls).toEqual([[true]]);
      session.stop();
    } finally {
      vi.useRealTimers();
    }
    await settle();
    rejections.stop();
    expect(rejections.reasons).toEqual([]);
  });

  it('[BM-038] keeps a newer board when an older rail retry read lands after it', async () => {
    const firstDurable = pending<NightRailSnapshotResponse>();
    const session = liveSession();
    await settle();
    session.requests.refetchRail
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => firstDurable.promise)
      .mockResolvedValue(railAt('12'));

    moveEvent(session, '9');
    await settle();
    moveEvent(session, '12');
    await settle();
    expect(session.snapshot.activeBoards[0]?.sequence).toBe('12');
    firstDurable.resolve(railAt('9'));
    await settle();

    expect(session.snapshot.activeBoards[0]?.sequence).toBe('12');
    expect(session.requests.refetchRail).toHaveBeenCalledTimes(3);
    session.stop();
  });

  it('[BM-038] repairs a second rail gap whose read fails while a rail retry read is in flight', async () => {
    const firstDurable = pending<NightRailSnapshotResponse>();
    const session = liveSession();
    await settle();
    session.requests.refetchRail
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => firstDurable.promise)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(railAt('12'));

    moveEvent(session, '9');
    await settle();
    moveEvent(session, '12');
    await settle();
    firstDurable.resolve(railAt('9'));
    await settle();
    await settle();

    expect(session.requests.refetchRail).toHaveBeenCalledTimes(4);
    expect(session.snapshot.activeBoards[0]?.sequence).toBe('12');
    session.stop();
  });

  it('[BM-038] reads the rail again when a read is newer on one aggregate and older on another', async () => {
    vi.useFakeTimers();
    try {
      const repair = pending<NightRailSnapshotResponse>();
      const secondRead = pending<NightRailSnapshotResponse>();
      const endedAt = (sequence: string) => ({
        ...railAt(sequence, '2'),
        state: 'ended' as const,
      });
      const session = liveSession();
      await vi.advanceTimersByTimeAsync(0);
      session.requests.refetchRail
        .mockImplementationOnce(() => repair.promise)
        .mockImplementationOnce(() => secondRead.promise)
        .mockResolvedValue(endedAt('3'));

      session.event('night.ended', rail.nightId, '3', { at: '2026-09-04T16:00:00.000Z' });
      await vi.advanceTimersByTimeAsync(0);
      moveEvent(session, '2');
      await vi.advanceTimersByTimeAsync(0);
      expect(session.snapshot.activeBoards[0]?.sequence).toBe('2');
      repair.resolve(endedAt('1'));
      await vi.advanceTimersByTimeAsync(0);
      expect(session.requests.refetchRail).toHaveBeenCalledTimes(2);

      moveEvent(session, '3');
      await vi.advanceTimersByTimeAsync(0);
      secondRead.resolve(endedAt('2'));
      await vi.advanceTimersByTimeAsync(0);
      expect(session.snapshot.activeBoards[0]?.sequence).toBe('3');
      expect(session.snapshot.nightSequence).toBe('1');
      await vi.advanceTimersByTimeAsync(29_999);
      expect(session.requests.refetchRail).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);

      expect(session.requests.refetchRail).toHaveBeenCalledTimes(3);
      expect(session.snapshot.nightSequence).toBe('2');
      expect(session.snapshot.activeBoards[0]?.sequence).toBe('3');
      session.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('[BM-038] shows a board that appears during a repair read while another board moves', async () => {
    const repair = pending<NightRailSnapshotResponse>();
    const session = liveSession();
    await settle();
    const read = { ...rail, activeBoards: [rail.activeBoards[0]!, newBoard] };
    session.requests.refetchRail
      .mockImplementationOnce(() => repair.promise)
      .mockResolvedValue({
        ...read,
        activeBoards: [{ ...rail.activeBoards[0]!, sequence: '2' }, newBoard],
      });

    session.event('game.move-accepted', newBoard.gameId, '1', {
      ply: 1,
      san: 'e4',
      fenAfter: newBoard.currentFen,
      sideToMove: 'black',
    });
    await settle();
    moveEvent(session, '2');
    await settle();
    expect(session.snapshot.activeBoards.map((board) => board.sequence)).toEqual(['2']);
    repair.resolve(read);
    await settle();
    await settle();

    expect(session.requests.refetchRail).toHaveBeenCalledTimes(2);
    expect(session.snapshot.activeBoards.map((board) => [board.gameId, board.sequence])).toEqual([
      [boardId, '2'],
      [newBoard.gameId, '1'],
    ]);
    session.stop();
  });

  it('[BM-038] keeps the valid rail when a rail retry read has a bad timestamp', async () => {
    const rejections = collectUnhandledRejections();
    const session = liveSession();
    await settle();
    session.requests.refetchRail.mockResolvedValue({
      ...repairedRail,
      nightSequence: '1',
      scheduledStart: '2026-99-04T14:00:00.000Z',
    });

    gapEvent(session);
    await settle();
    await settle();
    expect(session.snapshot.scheduledStart).toBe(rail.scheduledStart);
    session.event('night.ended', rail.nightId, '2', { at: '2026-09-04T16:00:00.000Z' });
    await settle();

    expect(session.snapshot.state).toBe('ended');
    expect(session.snapshot.scheduledStart).toBe(rail.scheduledStart);
    session.stop();
    await settle();
    rejections.stop();
    expect(rejections.reasons).toEqual([]);
  });

  it('[BM-038] waits for the follow-up rail read before reporting live after a discarded reopen read', async () => {
    const session = liveSession();
    const fullList = Array.from({ length: 8 }, (_, index) => ({
      gameId: `01941f29-7c00-7000-8000-00000000049${index}`,
      sequence: '2',
      result: 'draw' as const,
      resultReason: null,
      completedAt: `2026-09-04T15:0${8 - index}:00.000Z`,
      white: rail.activeBoards[0]!.white,
      black: rail.activeBoards[0]!.black,
    }));
    const twoBoards = {
      ...rail,
      activeBoards: [...rail.activeBoards, newBoard],
      recentResults: fullList,
    };
    session.requests.refetchRail.mockResolvedValueOnce(twoBoards);
    session.open();
    session.interrupt();
    session.open();
    await settle();
    session.setLive.mockClear();

    const afterMove = { ...railAt('2'), recentResults: fullList };
    const firstRead = pending<NightRailSnapshotResponse>();
    const followUp = pending<NightRailSnapshotResponse>();
    session.requests.refetchRail
      .mockImplementationOnce(() => firstRead.promise)
      .mockImplementationOnce(() => followUp.promise);
    session.interrupt();
    session.open();
    moveEvent(session, '2');
    await settle();
    firstRead.resolve(afterMove);
    await settle();

    // First read was discarded and queued a follow-up read, so the rail is not caught up yet.
    expect(session.setLive.mock.calls).toEqual([[false]]);
    expect(session.snapshot.activeBoards).toHaveLength(2);

    followUp.resolve(afterMove);
    await settle();
    expect(session.setLive.mock.calls).toEqual([[false], [true]]);
    expect(session.snapshot.activeBoards.map((board) => board.gameId)).toEqual([boardId]);
    session.stop();
  });

  it('[BM-038] does not discard an in-flight reopen read after an ignored duplicate SSE event', async () => {
    const session = liveSession();
    const fullList = Array.from({ length: 8 }, (_, index) => ({
      gameId: `01941f29-7c00-7000-8000-00000000049${index}`,
      sequence: '2',
      result: 'draw' as const,
      resultReason: null,
      completedAt: `2026-09-04T15:0${8 - index}:00.000Z`,
      white: rail.activeBoards[0]!.white,
      black: rail.activeBoards[0]!.black,
    }));
    const twoBoards = {
      ...rail,
      activeBoards: [...rail.activeBoards, newBoard],
      recentResults: fullList,
    };
    session.requests.refetchRail.mockResolvedValueOnce(twoBoards);
    session.open();
    session.interrupt();
    session.open();
    await settle();

    const readWithoutEndedBoard = { ...rail, recentResults: fullList };
    const reopenRead = pending<NightRailSnapshotResponse>();
    session.requests.refetchRail.mockImplementationOnce(() => reopenRead.promise);
    session.interrupt();
    session.open();
    // Duplicate event at current sequence '1' is ignored and must not invalidate reopenRead.
    moveEvent(session, '1');
    await settle();
    reopenRead.resolve(readWithoutEndedBoard);
    await settle();

    expect(session.requests.refetchRail).toHaveBeenCalledTimes(2);
    expect(session.snapshot.activeBoards.map((board) => board.gameId)).toEqual([boardId]);
    session.stop();
  });

  it('[BM-038] ignores a pre-reconnect empty rail read for onIdle until the reconnect read lands', async () => {
    const onIdle = vi.fn();
    const session = liveSession(undefined, {
      initialRail: { ...rail, activeBoards: [] },
      onIdle,
    });
    const staleEmpty: NightRailSnapshotResponse = {
      ...rail,
      state: 'ended',
      nightSequence: '2',
      endedAt: '2026-09-04T16:00:00.000Z',
      activeBoards: [],
    };
    const withDelayedBoard: NightRailSnapshotResponse = {
      ...staleEmpty,
      activeBoards: [newBoard],
    };
    const firstCheck = pending<NightRailSnapshotResponse>();
    const reopenCheck = pending<NightRailSnapshotResponse>();
    session.requests.refetchRail
      .mockImplementationOnce(() => firstCheck.promise)
      .mockImplementationOnce(() => reopenCheck.promise);

    session.open();
    session.event('night.ended', rail.nightId, '2', { at: '2026-09-04T16:00:00.000Z' });
    await settle();
    expect(session.requests.refetchRail).toHaveBeenCalledTimes(1);

    // Reconnect happens while firstCheck is still pending, queueing reopenCheck for connection 2.
    session.interrupt();
    session.open();
    firstCheck.resolve(staleEmpty);
    await settle();

    expect(onIdle).not.toHaveBeenCalled();
    expect(session.requests.refetchRail).toHaveBeenCalledTimes(2);

    reopenCheck.resolve(withDelayedBoard);
    await settle();

    expect(onIdle).not.toHaveBeenCalled();
    expect(session.snapshot.activeBoards.map((board) => board.gameId)).toEqual([newBoard.gameId]);
    session.stop();
  });

  it('[BM-038] still confirms idle when the stream drops without reconnecting during the final rail read', async () => {
    const onIdle = vi.fn();
    const session = liveSession(undefined, {
      initialRail: { ...rail, activeBoards: [] },
      onIdle,
    });
    const endedEmpty: NightRailSnapshotResponse = {
      ...rail,
      state: 'ended',
      nightSequence: '2',
      endedAt: '2026-09-04T16:00:00.000Z',
      activeBoards: [],
    };
    const finalCheck = pending<NightRailSnapshotResponse>();
    session.requests.refetchRail.mockImplementationOnce(() => finalCheck.promise);

    session.open();
    session.event('night.ended', rail.nightId, '2', { at: '2026-09-04T16:00:00.000Z' });
    await settle();
    expect(session.requests.refetchRail).toHaveBeenCalledTimes(1);

    // Stream drops and cannot reconnect (for example after a 503), so no newer connection opens.
    session.interrupt();
    finalCheck.resolve(endedEmpty);
    await settle();

    expect(onIdle).toHaveBeenCalledOnce();
    session.stop();
  });
});
