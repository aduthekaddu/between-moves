// @vitest-environment happy-dom
import type {
  HouseChatSnapshotResponse,
  NightRailSnapshotResponse,
} from '@between-moves/contracts';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NightRailView } from './night-rail-view';

const snapshot: NightRailSnapshotResponse = {
  houseId: '01941f29-7c00-7000-8000-000000000201',
  nightId: '01941f29-7c00-7000-8000-000000000901',
  seasonId: '01941f29-7c00-7000-8000-000000000701',
  state: 'live',
  scheduledStart: '2026-09-04T14:00:00.000Z',
  scheduledEnd: '2026-09-04T16:00:00.000Z',
  startedAt: '2026-09-04T14:00:00.000Z',
  endedAt: null,
  nightSequence: '1',
  presence: [
    {
      clientId: '01941f29-7c00-7000-8000-000000000101',
      displayName: 'Ada',
      signature: 'a'.repeat(43),
    },
    {
      clientId: '01941f29-7c00-7000-8000-000000000102',
      displayName: 'Bea',
      signature: 'b'.repeat(43),
    },
  ],
  presenceCount: 2,
  activeBoards: [
    {
      gameId: '01941f29-7c00-7000-8000-000000000801',
      sequence: '1',
      currentFen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1',
      currentPly: 1,
      sideToMove: 'black',
      lastSan: 'e4',
      white: { membershipId: '01941f29-7c00-7000-8000-000000000621', name: 'Ada' },
      black: { membershipId: '01941f29-7c00-7000-8000-000000000623', name: 'Bea' },
    },
  ],
  recentResults: [
    {
      gameId: '01941f29-7c00-7000-8000-000000000802',
      sequence: '3',
      result: 'white_win',
      resultReason: 'resign',
      completedAt: '2026-09-04T14:20:00.000Z',
      white: { membershipId: '01941f29-7c00-7000-8000-000000000621', name: 'Ada' },
      black: { membershipId: '01941f29-7c00-7000-8000-000000000623', name: 'Bea' },
    },
  ],
};

const identity = {
  token: 't'.repeat(32),
  expiresAt: new Date(Date.now() + 120_000).toISOString(),
  clientId: snapshot.presence[0]?.clientId ?? '',
  publicKey: 'public-key',
  channels: { night: 'n'.repeat(16), games: [] },
  presence: snapshot.presence[0] ?? {
    clientId: '01941f29-7c00-7000-8000-000000000101',
    displayName: 'Ada',
    signature: 'a'.repeat(43),
  },
};

afterEach(() => {
  streams.length = 0;
  vi.unstubAllGlobals();
});

const streams: FakeEventSource[] = [];
class FakeEventSource {
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    streams.push(this);
  }
  addEventListener() {}
  removeEventListener() {}
  close() {
    this.closed = true;
  }
}

describe('Night rail view', () => {
  it('[BM-038] renders durable boards and results before realtime attaches', () => {
    const html = renderToStaticMarkup(
      <NightRailView
        houseId="01941f29-7c00-7000-8000-000000000201"
        initial={snapshot}
        attachRealtime={false}
      />,
    );

    expect(html).toContain('The rail');
    expect(html).toContain('Showing the last saved table.');
    expect(html).not.toContain('Live updates are on.');
    expect(html).toContain('2 members at the table');
    expect(html).toContain('Here now');
    expect(html).toContain('Ada');
    expect(html).toContain('Bea');
    expect(html).toContain('e4');
    expect(html).toContain('Ada won');
    expect(html).toContain('role="img"');
    expect(html).toContain('Boards in play');
    expect(html).toContain('Recent results');
    expect(html).toContain(
      'href="/h/01941f29-7c00-7000-8000-000000000201/games/new?mode=live">Start a live game</a>',
    );
  });

  it('[BM-039] renders the quiet rail when no presence lease exists', () => {
    const html = renderToStaticMarkup(
      <NightRailView
        houseId={snapshot.houseId}
        initial={{ ...snapshot, presence: [], presenceCount: 0 }}
        attachRealtime={false}
      />,
    );

    expect(html).toContain('The table is quiet.');
    expect(html).toContain('No one is on the rail yet.');
  });

  it('[BM-038] [BM-039] opens one live stream on mount and closes it and leaves on unmount', async () => {
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) =>
      url.endsWith('/realtime-token')
        ? Response.json(identity)
        : Response.json({ presence: [identity.presence], presenceCount: 1 }),
    );
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', fetchMock);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const presencePath = `/api/houses/${snapshot.houseId}/nights/${snapshot.nightId}/presence`;

    await act(async () => {
      root.render(<NightRailView houseId={snapshot.houseId} initial={snapshot} />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(streams.map((stream) => stream.url)).toEqual([
      `/api/houses/${snapshot.houseId}/nights/${snapshot.nightId}/rail/live`,
    ]);
    expect(container.textContent).toContain('1 member at the table');
    expect(container.textContent).toContain('Showing the last saved table.');
    await act(async () => streams[0]?.onopen?.());
    expect(container.textContent).toContain('Live updates are on.');
    expect(streams[0]?.closed).toBe(false);

    await act(async () => root.unmount());
    container.remove();

    expect(streams).toHaveLength(1);
    expect(streams[0]?.closed).toBe(true);
    const [lastUrl, lastInit] = fetchMock.mock.lastCall ?? [];
    expect(lastUrl).toBe(presencePath);
    expect(lastInit).toMatchObject({ method: 'POST', keepalive: true });
    expect(JSON.parse(String(lastInit?.body))).toMatchObject({ kind: 'leave' });
  });

  it.each([
    ['opens no stream for an ended Night with no board in play', [], 0],
    ['follows the boards still in play after a Night ends', snapshot.activeBoards, 1],
  ])('[BM-038] %s (#174)', async (_case, activeBoards, opened) => {
    const fetchMock = vi.fn(async () => Response.json({ presence: [], presenceCount: 0 }));
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', fetchMock);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(document.createElement('div'));
    const ended = { ...snapshot, state: 'ended' as const, activeBoards };

    await act(async () =>
      root.render(<NightRailView houseId={snapshot.houseId} initial={ended} />),
    );
    expect(streams).toHaveLength(opened);
    if (opened === 0) expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it('[BM-038] closes the stream when the Night ends with no board in play (#174)', async () => {
    const endedRail: NightRailSnapshotResponse = {
      ...snapshot,
      state: 'ended',
      nightSequence: '2',
      endedAt: '2026-09-04T16:00:00.000Z',
      activeBoards: [],
    };
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        Response.json(
          url.includes('/rail?repair=1') ? endedRail : { presence: [], presenceCount: 0 },
        ),
      ),
    );
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <NightRailView houseId={snapshot.houseId} initial={{ ...snapshot, activeBoards: [] }} />,
      ),
    );
    await act(async () => streams[0]?.onopen?.());
    expect(container.textContent).toContain('Live updates are on.');

    const ended = {
      name: 'night.ended',
      sequence: '2',
      data: { aggregateId: snapshot.nightId, at: '2026-09-04T16:00:00.000Z' },
    };
    await act(async () =>
      streams[0]?.onmessage?.(new MessageEvent('message', { data: JSON.stringify(ended) })),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(container.textContent).toContain('Ended');
    expect(container.textContent).not.toContain('Live updates are on.');
    expect(streams.map((stream) => stream.closed)).toEqual([true]);
    await act(async () => root.unmount());
  });

  it('[BM-038] keeps the stream open after night.ended when canonical rail shows a delayed active board', async () => {
    const delayedBoard = snapshot.activeBoards[0]!;
    const finishedResult = {
      gameId: delayedBoard.gameId,
      sequence: '10',
      result: 'white_win' as const,
      resultReason: 'checkmate',
      completedAt: '2026-09-04T16:05:00.000Z',
      white: delayedBoard.white,
      black: delayedBoard.black,
    };
    let canonicalRail: NightRailSnapshotResponse = {
      ...snapshot,
      state: 'ended',
      nightSequence: '2',
      endedAt: '2026-09-04T16:00:00.000Z',
      activeBoards: [delayedBoard],
    };
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        Response.json(
          url.includes('/rail?repair=1') ? canonicalRail : { presence: [], presenceCount: 0 },
        ),
      ),
    );
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <NightRailView houseId={snapshot.houseId} initial={{ ...snapshot, activeBoards: [] }} />,
      ),
    );
    await act(async () => streams[0]?.onopen?.());

    const ended = {
      name: 'night.ended',
      sequence: '2',
      data: { aggregateId: snapshot.nightId, at: '2026-09-04T16:00:00.000Z' },
    };
    await act(async () =>
      streams[0]?.onmessage?.(new MessageEvent('message', { data: JSON.stringify(ended) })),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(streams.map((stream) => stream.closed)).toEqual([false]);
    expect(container.textContent).toContain('Live updates are on.');
    expect(container.textContent).toContain('Ada');

    canonicalRail = {
      ...canonicalRail,
      activeBoards: [],
      recentResults: [finishedResult, ...canonicalRail.recentResults],
    };
    const completed = {
      name: 'game.completed',
      sequence: '10',
      data: {
        aggregateId: delayedBoard.gameId,
        result: 'white_win',
        resultReason: 'checkmate',
        completedAt: '2026-09-04T16:05:00.000Z',
      },
    };
    await act(async () =>
      streams[0]?.onmessage?.(new MessageEvent('message', { data: JSON.stringify(completed) })),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(streams.map((stream) => stream.closed)).toEqual([true]);
    expect(container.textContent).not.toContain('Live updates are on.');
    expect(container.textContent).toContain('Ada won');
    await act(async () => root.unmount());
  });

  const chat: HouseChatSnapshotResponse = {
    houseId: snapshot.houseId,
    nightId: snapshot.nightId,
    chatSequence: '4',
    currentMembershipId: '01941f29-7c00-7000-8000-000000000621',
    canModerate: false,
    messages: [
      {
        id: '01941f29-7c00-7000-8000-000000000501',
        membershipId: '01941f29-7c00-7000-8000-000000000623',
        authorDisplayName: 'Bea',
        body: 'See you Thursday',
        sequence: '4',
        createdAt: '2026-09-04T15:59:00.000Z',
      },
    ],
  };

  it('[BM-040] shows the last message when the Night ends before its event arrives (#174)', async () => {
    const last = {
      ...chat.messages[0]!,
      id: chat.currentMembershipId,
      body: 'Good games',
      sequence: '5',
    };
    const endedRail: NightRailSnapshotResponse = {
      ...snapshot,
      state: 'ended',
      nightSequence: '2',
      endedAt: '2026-09-04T16:00:00.000Z',
      activeBoards: [],
    };
    let saved = chat;
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        Response.json(
          url.includes('/chat')
            ? saved
            : url.includes('/rail?repair=1')
              ? endedRail
              : { presence: [], presenceCount: 0 },
        ),
      ),
    );
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <NightRailView
          houseId={snapshot.houseId}
          initial={{ ...snapshot, activeBoards: [] }}
          initialChat={chat}
        />,
      ),
    );
    await act(async () => streams[0]?.onopen?.());

    saved = { ...chat, chatSequence: '5', messages: [...chat.messages, last] };
    const ended = {
      name: 'night.ended',
      sequence: '2',
      data: { aggregateId: snapshot.nightId, at: '2026-09-04T16:00:00.000Z' },
    };
    await act(async () =>
      streams[0]?.onmessage?.(new MessageEvent('message', { data: JSON.stringify(ended) })),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(streams.map((stream) => stream.closed)).toEqual([true]);
    expect(container.textContent).toContain('Good games');
    await act(async () => root.unmount());
  });

  it('[BM-040] drops a removed message when the reader comes back to an ended Night (#174)', async () => {
    const read = vi.fn(async () => Response.json({ ...chat, chatSequence: '5', messages: [] }));
    vi.stubGlobal('fetch', read);
    vi.stubGlobal('EventSource', FakeEventSource);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <NightRailView
          houseId={snapshot.houseId}
          initial={{ ...snapshot, state: 'ended', activeBoards: [] }}
          initialChat={chat}
        />,
      ),
    );
    expect(streams).toEqual([]);
    expect(container.textContent).toContain('See you Thursday');

    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(read).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain('See you Thursday');

    await act(async () => root.unmount());
    window.dispatchEvent(new Event('focus'));
    expect(read).toHaveBeenCalledOnce();
  });

  it('[BM-040] refetches ended-Night chat when the connection returns after an offline focus', async () => {
    const read = vi
      .fn<() => Promise<Response>>()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(Response.json({ ...chat, chatSequence: '5', messages: [] }));
    vi.stubGlobal('fetch', read);
    vi.stubGlobal('EventSource', FakeEventSource);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <NightRailView
          houseId={snapshot.houseId}
          initial={{ ...snapshot, state: 'ended', activeBoards: [] }}
          initialChat={chat}
        />,
      ),
    );
    expect(container.textContent).toContain('See you Thursday');

    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(read).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('See you Thursday');

    await act(async () => window.dispatchEvent(new Event('online')));
    expect(read).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain('See you Thursday');

    await act(async () => root.unmount());
    window.dispatchEvent(new Event('online'));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('[BM-039] keeps live presence when a rail repair from a stopped stream lands after a restart', async () => {
    const streams: FakeEventSource[] = [];
    class FakeEventSource {
      onopen: (() => void) | null = null;
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      readonly listeners = new Set<(event: MessageEvent<string>) => void>();
      constructor(readonly url: string) {
        streams.push(this);
      }
      addEventListener(_type: string, listener: (event: MessageEvent<string>) => void) {
        this.listeners.add(listener);
      }
      removeEventListener(_type: string, listener: (event: MessageEvent<string>) => void) {
        this.listeners.delete(listener);
      }
      close() {}
    }
    let finishRepair: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
      if (url.endsWith('/rail?repair=1')) {
        return new Promise<Response>((resolve) => {
          finishRepair = resolve;
        });
      }
      return url.endsWith('/realtime-token')
        ? Response.json(identity)
        : Response.json({ presence: [identity.presence], presenceCount: 1 });
    });
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', fetchMock);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    await act(async () => {
      root.render(<NightRailView houseId={snapshot.houseId} initial={snapshot} />);
    });
    await settle();
    await act(async () =>
      streams[0]?.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            name: 'game.move-accepted',
            sequence: '9',
            data: {
              aggregateId: snapshot.activeBoards[0]?.gameId,
              ply: 9,
              san: 'Nf3',
              fenAfter: '8/8/8/8/8/5N2/8/8 b - - 1 5',
              sideToMove: 'black',
            },
          }),
        }),
      ),
    );
    await settle();
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/rail?repair=1'))).toHaveLength(1);

    await act(async () => {
      root.render(
        <NightRailView houseId={snapshot.houseId} initial={snapshot} attachRealtime={false} />,
      );
    });
    await act(async () => {
      root.render(<NightRailView houseId={snapshot.houseId} initial={snapshot} />);
    });
    await settle();
    expect(streams).toHaveLength(2);
    const presence = new MessageEvent('presence', {
      data: JSON.stringify({ presence: snapshot.presence, presenceCount: 2 }),
    });
    await act(async () => {
      for (const listener of streams[1]?.listeners ?? []) listener(presence);
    });
    expect(container.textContent).toContain('2 members at the table');

    await act(async () =>
      finishRepair(Response.json({ ...snapshot, presence: [], presenceCount: 0 })),
    );
    await settle();

    expect(container.textContent).toContain('2 members at the table');
    expect(container.textContent).not.toContain('The table is quiet.');
    await act(async () => root.unmount());
    container.remove();
  });
});
