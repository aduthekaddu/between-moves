// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MoveEntry, UNDO_WINDOW_MS } from './move-entry';
import type { MoveEntryPosition } from './move-entry-wire';
import { requireFen } from './board-model';
import { replayPositions } from './game-review';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

vi.mock('./game-review', async (original) => {
  const actual = await original<typeof import('./game-review')>();
  return { ...actual, replayPositions: vi.fn(actual.replayPositions) };
});

const played: string[] = [];
vi.mock('../../../../_components/paper-sound', () => ({
  PaperSound: class {
    on = false;
    enable() {
      this.on = true;
    }
    disable() {
      this.on = false;
    }
    dispose() {}
    tock() {
      played.push('tock');
    }
    tap() {
      played.push('tap');
    }
    stamp() {
      played.push('stamp');
    }
  },
}));

const initial: MoveEntryPosition = {
  mode: 'live',
  currentFen: requireFen('8/8/8/8/8/8/4P3/8 w - - 0 1'),
  currentPly: 0,
  sideToMove: 'white',
  version: 0,
  state: 'active',
  viewerColor: 'white',
  white: { name: 'Ada' },
  black: { name: 'Bea' },
  moveDueAt: null,
  result: null,
  inCheck: false,
  moves: [],
  serverNow: '2026-09-24T12:00:00.000Z',
  liveClock: { whiteMs: 60_000, blackMs: 120_000, turnStartedAt: '2026-09-24T12:00:00.000Z' },
};
const afterMove: MoveEntryPosition = {
  ...initial,
  currentFen: requireFen('8/8/8/8/4P3/8/8/8 b - - 0 1'),
  currentPly: 1,
  sideToMove: 'black',
  version: 1,
  moves: [{ ply: 1, uci: 'e2e4', san: 'e4' }],
  serverNow: '2026-09-24T12:00:02.000Z',
  liveClock: { whiteMs: 59_000, blackMs: 120_000, turnStartedAt: '2026-09-24T12:00:02.000Z' },
};

let container: HTMLDivElement;
let root: Root;
let matches: boolean;
let changeViewport: (() => void) | undefined;
let fetchMock: ReturnType<typeof vi.fn>;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  close = vi.fn();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  refresh.mockClear();
  played.length = 0;
  FakeEventSource.instances = [];
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  matches = true;
  vi.stubGlobal('matchMedia', () => ({
    get matches() {
      return matches;
    },
    addEventListener: (_event: string, listener: () => void) => {
      changeViewport = listener;
    },
    removeEventListener: () => {
      changeViewport = undefined;
    },
  }));
  fetchMock = vi.fn().mockResolvedValue(json(initial));
  vi.stubGlobal('fetch', fetchMock);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete (document as { elementFromPoint?: unknown }).elementFromPoint;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function mount(position = initial) {
  await act(async () =>
    root.render(<MoveEntry houseId="house" gameId="game" initial={position} />),
  );
}

async function click(selector: string) {
  const element = container.querySelector<HTMLElement>(selector);
  expect(element, selector).not.toBeNull();
  await act(async () => element!.click());
}

async function proposeMove() {
  await click('[data-square="e2"]');
  await click('[data-square="e4"]');
}

function alertText() {
  return container.querySelector('.move-entry__banner[role="alert"]')?.textContent ?? null;
}

function liveStatus() {
  return container.querySelector('[aria-live="polite"]')?.textContent;
}

/** Drags the piece on `from` with a mouse and lets go over `to`. */
async function drag(from: string, to: string) {
  const piece = container.querySelector<HTMLElement>(`[data-square="${from}"]`)!;
  const target = container.querySelector<HTMLElement>(`[data-square="${to}"]`);
  document.elementFromPoint = () => target;
  const pointer = (type: string, x: number) =>
    new PointerEvent(type, {
      bubbles: true,
      button: 0,
      pointerId: 1,
      pointerType: 'mouse',
      clientX: x,
      clientY: 0,
    });
  await act(async () => piece.dispatchEvent(pointer('pointerdown', 0)));
  await act(async () => piece.dispatchEvent(pointer('pointermove', 40)));
  await act(async () => piece.dispatchEvent(pointer('pointerup', 40)));
}

describe('live move entry', () => {
  it('[BM-043] subscribes a spectator and reconciles only scoped Game events', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    const token = {
      token: 'scoped-spectator-token',
      channel: 'opaque-game-channel',
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    };
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        json(url.endsWith('/realtime-token') ? token : { ...initial, viewerColor: null }),
      ),
    );
    await mount({ ...initial, viewerColor: null });

    const source = FakeEventSource.instances[0];
    expect(source?.url).toContain('/games/game/live?token=scoped-spectator-token');
    expect(container.textContent).toContain("Only seated players can move. You're spectating.");
    expect(container.querySelector('[data-movable]')).toBeNull();
    expect(container.querySelectorAll('[role="gridcell"][aria-disabled="true"]')).toHaveLength(64);

    const readsOnAttach = fetchMock.mock.calls.length;
    await act(async () => source?.onopen?.());
    expect(fetchMock.mock.calls.length).toBeGreaterThan(readsOnAttach);

    const event = (channel: string, houseId = 'house', gameId = 'game') =>
      new MessageEvent<string>('message', {
        data: JSON.stringify({
          channel,
          name: 'game.move-accepted',
          data: { houseId, aggregateId: gameId },
        }),
      });
    const readsBefore = fetchMock.mock.calls.length;
    await act(async () => source?.onmessage?.(event('wrong-channel')));
    await act(async () => source?.onmessage?.(event(token.channel, 'other-house')));
    await act(async () => source?.onmessage?.(new MessageEvent('message', { data: '{' })));
    expect(fetchMock).toHaveBeenCalledTimes(readsBefore);

    fetchMock.mockResolvedValue(json({ ...afterMove, viewerColor: null }));
    await act(async () => source?.onmessage?.(event(token.channel)));
    expect(container.querySelector('[data-square="e4"]')?.getAttribute('aria-label')).toBe(
      'e4, white pawn',
    );
    expect(container.textContent).toContain('Move list (1)');
    expect(container.querySelector('[data-movable]')).toBeNull();

    await act(async () => root.render(<></>));
    expect(source?.close).toHaveBeenCalledOnce();
  });

  it('reconciles an opponent move and clears an outdated selection', async () => {
    await mount();
    await click('[data-square="e2"]');
    fetchMock.mockResolvedValue(json(afterMove));
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(container.querySelector('[data-testid="turn-status"]')?.textContent).toBe(
      'Black to move',
    );
    expect(container.querySelector('[data-square="e4"]')?.getAttribute('aria-label')).toBe(
      'e4, white pawn',
    );
    expect(container.querySelectorAll('[aria-selected="true"]')).toHaveLength(0);
    expect(container.textContent).toContain('Move list (1)');
  });

  it('keeps entry disabled after a failed or malformed refresh until recovery', async () => {
    await mount();
    fetchMock.mockResolvedValueOnce(json({}, 503));
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(container.textContent).toContain('Could not sync the Game. Refresh before moving.');
    expect(container.querySelector('[data-square="e2"]')?.getAttribute('aria-disabled')).toBe(
      'true',
    );
    fetchMock.mockResolvedValue(
      json({ ...initial, liveClock: { ...initial.liveClock, whiteMs: -1 } }),
    );
    await click('.move-entry__banner button');
    expect(container.textContent).toContain('Could not sync the Game. Refresh before moving.');
    fetchMock.mockResolvedValue(json(initial));
    await click('.move-entry__banner button');
    expect(container.textContent).toContain('Your move');
  });

  it('reads the Game in place when the connection returns (#174)', async () => {
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
    await mount(correspondence);
    fetchMock.mockResolvedValue(
      json({ ...correspondence, ...afterMove, mode: 'correspondence', liveClock: undefined }),
    );
    await act(async () => window.dispatchEvent(new Event('online')));
    expect(container.textContent).toContain('Move list (1)');
    expect(reload).not.toHaveBeenCalled();
  });

  it('leaves a finished Game alone when the connection returns (#174)', async () => {
    await mount({ ...afterMove, state: 'completed', result: 'white_win' });
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(json({}, 503));
    await act(async () => window.dispatchEvent(new Event('online')));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Could not sync the Game.');
  });

  it('sends a live move on the second tap and shows the accepted snapshot', async () => {
    await mount();
    fetchMock.mockImplementation((_url: string, options?: RequestInit) =>
      Promise.resolve(
        options?.method === 'POST'
          ? json({
              ply: 1,
              uci: 'e2e4',
              san: 'e4',
              fenAfter: afterMove.currentFen,
              sideToMove: 'black',
              version: 1,
            })
          : json(afterMove),
      ),
    );
    await proposeMove();
    expect(container.textContent).not.toContain('Undo');
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/moves'),
      expect.objectContaining({ method: 'POST' }),
    );
    expect(container.textContent).toContain('Move accepted: e4');
    expect(container.querySelector('[data-testid="turn-status"]')?.textContent).toBe(
      'Black to move',
    );
    expect(container.querySelector('[data-square="e4"]')?.getAttribute('aria-label')).toBe(
      'e4, white pawn',
    );
  });

  it('shows a live Move with its check and last-move marks while it sends and once accepted', async () => {
    const live: MoveEntryPosition = {
      ...initial,
      currentFen: requireFen('4k3/8/8/8/8/8/8/R3K3 w - - 0 1'),
    };
    fetchMock.mockResolvedValue(json(live));
    await mount(live);
    let answer: (response: Response) => void = () => {};
    fetchMock.mockImplementation((_url: string, options?: RequestInit) =>
      options?.method === 'POST'
        ? new Promise<Response>((resolve) => (answer = resolve))
        : new Promise<Response>(() => {}),
    );
    await click('[data-square="a1"]');
    await click('[data-square="a8"]');
    const marks = () => ({
      check: container.querySelector('[data-check]')?.getAttribute('data-square'),
      lastMove: [...container.querySelectorAll('[data-last-move]')].map((node) =>
        node.getAttribute('data-square'),
      ),
    });
    expect(marks()).toEqual({ check: 'e8', lastMove: ['a8', 'a1'] });

    await act(async () =>
      answer(
        json({
          ply: 1,
          uci: 'a1a8',
          san: 'Ra8+',
          fenAfter: 'R3k3/8/8/8/8/8/8/4K3 b - - 1 1',
          sideToMove: 'black',
          version: 1,
        }),
      ),
    );
    expect(marks()).toEqual({ check: 'e8', lastMove: ['a8', 'a1'] });
  });

  describe('when the running clock reaches zero', () => {
    const claims = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/flag'));

    const turn = () => container.querySelector('[data-testid="turn-status"]')?.textContent;

    /** Answers like the server: White's minute runs on its time, and an accepted flag ends the Game. */
    async function mountAgainstClock(
      viewerColor: MoveEntryPosition['viewerColor'],
      answerClaim: () => Response = () => json({ state: 'completed' }),
      onServer: () => Partial<MoveEntryPosition> = () => ({}),
    ) {
      vi.useFakeTimers({ now: Date.parse('2026-09-24T12:00:00.000Z') });
      let ended = false;
      fetchMock.mockImplementation(async (url: string) => {
        if (url.endsWith('/flag')) {
          const response = answerClaim();
          ended ||= response.ok;
          return response;
        }
        return json({
          ...initial,
          viewerColor,
          ...onServer(),
          serverNow: new Date().toISOString(),
          ...(ended ? { state: 'completed', result: 'black_win' } : {}),
        });
      });
      await mount({ ...initial, viewerColor });
    }
    const pass = (seconds: number) => act(async () => vi.advanceTimersByTimeAsync(seconds * 1_000));

    it.each(['white', 'black'] as const)(
      '[BM-041] reports the flag once from the %s board and shows the result',
      async (viewerColor) => {
        await mountAgainstClock(viewerColor);
        await pass(59);
        expect(claims()).toHaveLength(0);
        await pass(2);
        expect(claims()).toHaveLength(1);
        expect(turn()).toBe('Game complete');
        await pass(30);
        expect(claims()).toHaveLength(1);
      },
    );

    it('[BM-041] reports again after the refusal delay when the server refuses', async () => {
      const answers = [json({ code: 'game_conflict' }, 409), json({ state: 'completed' })];
      await mountAgainstClock('black', () => answers.shift()!);
      await pass(60);
      expect(claims()).toHaveLength(1);
      expect(turn()).toBe('White to move');
      await pass(1);
      expect(claims()).toHaveLength(2);
      expect(turn()).toBe('Game complete');
    });

    it('[BM-041] sends the same report again from a background tab after the connection drops', async () => {
      const answers: (() => Response)[] = [
        () => {
          throw new TypeError('Failed to fetch');
        },
        () => json({ code: 'unavailable' }, 503),
        () => json({ state: 'completed' }),
      ];
      await mountAgainstClock('black', () => answers.shift()!());
      // A hidden board reads nothing, so no fresh position starts the wait again.
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      await pass(61);
      expect(claims()).toHaveLength(1);
      await pass(20);
      expect(claims()).toHaveLength(3);
      expect(new Set(claims().map(([, options]) => options.body)).size).toBe(1);
      await pass(30);
      expect(claims()).toHaveLength(3);
    });

    /** What changes on the server after this moment never reaches a hidden board by itself. */
    const hideTab = () => vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const hidden = () => document.visibilityState === 'hidden';

    it('[BM-041] waits for the real clock when a background tab missed a Move', async () => {
      const refused = () => json({ code: 'game_conflict' }, 409);
      const answers = [refused(), json({ state: 'completed' })];
      await mountAgainstClock(
        'black',
        () => answers.shift()!,
        () => (hidden() ? afterMove : {}),
      );
      hideTab();
      // White moved after two seconds, so White's minute is not the clock that runs out.
      await pass(61);
      expect(claims()).toHaveLength(1);
      await pass(60);
      expect(claims()).toHaveLength(1);
      await pass(2);
      expect(claims()).toHaveLength(2);
    });

    it('[BM-041] reports on time when the missed Move leaves a few seconds', async () => {
      const answers = [json({ code: 'game_conflict' }, 409), json({ state: 'completed' })];
      const { liveClock } = afterMove;
      await mountAgainstClock(
        'black',
        () => answers.shift()!,
        () => (hidden() ? { ...afterMove, liveClock: { ...liveClock, blackMs: 61_000 } } : {}),
      );
      hideTab();
      // White moved after two seconds, so Black's 61 seconds end 63 seconds in.
      await pass(62);
      expect(claims()).toHaveLength(1);
      await pass(2);
      expect(claims()).toHaveLength(2);
    });

    it('[BM-041] stops asking from a background tab when the Game is already over', async () => {
      await mountAgainstClock(
        'black',
        () => json({ code: 'game_conflict' }, 409),
        () => (hidden() ? { state: 'completed', result: 'black_win' } : {}),
      );
      hideTab();
      await pass(61);
      const reads = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/game'));
      const before = reads().length;
      await pass(300);
      expect(claims()).toHaveLength(1);
      expect(reads()).toHaveLength(before);
    });

    it('[BM-041] asks again from a background tab after the rate limit', async () => {
      const answers = [json({ code: 'rate_limited' }, 429), json({ state: 'completed' })];
      await mountAgainstClock('black', () => answers.shift()!);
      hideTab();
      await pass(75);
      expect(claims()).toHaveLength(2);
    });

    it('[BM-041] stops asking when the server says the viewer may not claim', async () => {
      await mountAgainstClock('black', () => json({ code: 'forbidden' }, 403));
      hideTab();
      await pass(121);
      expect(claims()).toHaveLength(1);
    });

    it('[BM-041] keeps the same retry backoff and command id on a visible tab after 503', async () => {
      const answers = [json({ code: 'unavailable' }, 503), json({ state: 'completed' })];
      await mountAgainstClock('black', () => answers.shift()!);
      await pass(61);
      expect(claims()).toHaveLength(1);
      // Visible 3-second polls at 63s, 66s, 69s must not cancel the 10-second backoff.
      await pass(8);
      expect(claims()).toHaveLength(1);
      await pass(2);
      expect(claims()).toHaveLength(2);
      expect(new Set(claims().map(([, options]) => options.body)).size).toBe(1);
    });

    it('[BM-041] honors Retry-After on a visible tab after 429 and reuses the command id', async () => {
      const rateLimited = new Response(JSON.stringify({ code: 'rate_limited' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '25' },
      });
      const answers = [rateLimited, json({ state: 'completed' })];
      await mountAgainstClock('black', () => answers.shift()!);
      await pass(61);
      expect(claims()).toHaveLength(1);
      // Visible 3-second polls during the 25-second Retry-After window must not fire early.
      await pass(23);
      expect(claims()).toHaveLength(1);
      await pass(2);
      expect(claims()).toHaveLength(2);
      expect(new Set(claims().map(([, options]) => options.body)).size).toBe(1);
    });

    it('[BM-041] stops asking on a visible tab when the server returns 403', async () => {
      await mountAgainstClock('black', () => json({ code: 'forbidden' }, 403));
      await pass(90);
      expect(claims()).toHaveLength(1);
    });

    it('[BM-041] aborts a stalled flag claim and retries with the same command id', async () => {
      vi.useFakeTimers({ now: Date.parse('2026-09-24T12:00:00.000Z') });
      let ended = false;
      let attempts = 0;
      fetchMock.mockImplementation((url: string, options?: RequestInit) => {
        if (url.endsWith('/flag')) {
          attempts += 1;
          if (attempts === 1) {
            return new Promise<Response>((_resolve, reject) => {
              options?.signal?.addEventListener('abort', () => {
                reject(new DOMException('The operation was aborted.', 'AbortError'));
              });
            });
          }
          ended = true;
          return Promise.resolve(json({ state: 'completed' }));
        }
        return Promise.resolve(
          json({
            ...initial,
            viewerColor: 'black',
            serverNow: new Date().toISOString(),
            ...(ended ? { state: 'completed', result: 'black_win' } : {}),
          }),
        );
      });
      await mount({ ...initial, viewerColor: 'black' });
      await pass(61);
      expect(claims()).toHaveLength(1);
      // After the 10s request timeout plus 10s retry backoff, the stalled POST retries with the same id.
      await pass(20);
      expect(claims()).toHaveLength(2);
      expect(new Set(claims().map(([, options]) => options.body)).size).toBe(1);
      expect(turn()).toBe('Game complete');
    });

    it('[BM-041] pulls the initial flag claim forward when a hydration refresh returns a fresher serverNow', async () => {
      vi.useFakeTimers({ now: Date.parse('2026-09-24T12:00:35.000Z') });
      let ended = false;
      fetchMock.mockImplementation((url: string) => {
        if (url.endsWith('/flag')) {
          ended = true;
          return Promise.resolve(json({ state: 'completed' }));
        }
        return Promise.resolve(
          json({
            ...initial,
            viewerColor: 'black',
            serverNow: new Date().toISOString(),
            ...(ended ? { state: 'completed', result: 'black_win' } : {}),
          }),
        );
      });
      await mount({ ...initial, viewerColor: 'black' });
      // Initial SSR snapshot was 35s old (60s left at 12:00:00), so only 25s remain at 12:00:35.
      await pass(26);
      expect(claims()).toHaveLength(1);
      expect(turn()).toBe('Game complete');
    });

    it('[BM-041] leaves the flag to the players when a spectator watches', async () => {
      await mountAgainstClock(null);
      await pass(65);
      expect(claims()).toHaveLength(0);
    });
  });

  it('confirms flag fall from the server before ending the game', async () => {
    await mount();
    fetchMock.mockImplementation((_url: string, options?: RequestInit) =>
      Promise.resolve(
        options?.method === 'POST'
          ? json({ state: 'completed', resultReason: 'flag', result: 'black_win' })
          : json({ ...initial, state: 'completed', result: 'black_win' }),
      ),
    );
    await proposeMove();
    expect(container.textContent).toContain('Time expired. Game complete.');
    expect(container.textContent).toContain('Bea won');
  });

  it('reads the Game instead of offering a resend when a taken Move comes back unreadable (#65)', async () => {
    await mount();
    const requests: string[] = [];
    let read: (response: Response) => void = () => {};
    fetchMock.mockImplementation((_url: string, options?: RequestInit) => {
      requests.push(options?.method ?? 'GET');
      if (options?.method === 'POST') {
        return Promise.resolve(
          json(
            {
              ply: 1,
              uci: 'e2e4',
              san: 'e4',
              fenAfter: 'not a board',
              sideToMove: 'black',
              version: 1,
            },
            201,
          ),
        );
      }
      return new Promise<Response>((resolve) => (read = resolve));
    });
    await proposeMove();
    expect(requests).toEqual(['POST', 'GET']);
    expect(container.textContent).not.toContain("wasn't saved");
    expect(container.querySelector('[data-movable]')).toBeNull();

    await act(async () => read(json({}, 503)));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Your Move reached the server, but the Game could not be refreshed.',
    );
    expect(container.textContent).not.toContain('Try again');
    expect(container.querySelector('[data-movable]')).toBeNull();

    await click('.move-entry__banner button');
    expect(requests).toEqual(['POST', 'GET', 'GET']);
    await act(async () => read(json(afterMove)));
    expect(requests).toEqual(['POST', 'GET', 'GET']);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[data-square="e4"]')?.getAttribute('aria-label')).toBe(
      'e4, white pawn',
    );
    expect(container.querySelector('[data-testid="turn-status"]')?.textContent).toBe(
      'Black to move',
    );
    expect(liveStatus()).toBe('Your Move reached the server. Black to move.');
  });

  it('keeps Try again when a focus read finds the Game where the failed Move left it (#102)', async () => {
    await mount();
    fetchMock.mockImplementation((_url: string, options?: RequestInit) =>
      options?.method === 'POST'
        ? Promise.reject(new TypeError('Failed to fetch'))
        : Promise.resolve(json(initial)),
    );
    await proposeMove();
    expect(alertText()).toContain('Your last change could not be confirmed');
    expect(alertText()).not.toContain("wasn't saved");
    expect(liveStatus()).toBe('Your Move could not be confirmed. White to move.');

    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(alertText()).toContain("Your last change wasn't saved");
    expect(liveStatus()).toBe('Your Move was not saved. White to move.');
    await act(async () => buttonNamed('Try again').click());
    expect(posts().filter(([url]) => String(url).endsWith('/moves'))).toHaveLength(2);
  });

  it('stops saying the Move is sending when the server refuses it (#146)', async () => {
    await mount();
    fetchMock.mockImplementation((_url: string, options?: RequestInit) =>
      Promise.resolve(
        options?.method === 'POST' ? json({ code: 'illegal_move' }, 422) : json(initial),
      ),
    );
    await proposeMove();
    expect(alertText()).toContain('That Move is not legal');
    expect(liveStatus()).toBe('White to move.');
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(liveStatus()).toBe('White to move.');
  });

  it('stops saying the Move is sending when another Move took its place (#146)', async () => {
    await mount();
    const afterD4: MoveEntryPosition = {
      ...initial,
      currentFen: requireFen('8/8/8/8/3P4/8/8/8 b - - 0 1'),
      currentPly: 1,
      sideToMove: 'black',
      version: 1,
      moves: [{ ply: 1, uci: 'd2d4', san: 'd4' }],
    };
    fetchMock.mockImplementation((_url: string, options?: RequestInit) =>
      Promise.resolve(
        options?.method === 'POST'
          ? json(
              {
                code: 'move_conflict',
                meta: { version: 1, currentPly: 1, fen: afterD4.currentFen },
              },
              409,
            )
          : json(afterD4),
      ),
    );
    await proposeMove();
    expect(alertText()).toBe("That position moved on. Here's the latest board.");
    expect(liveStatus()).toBe('Black to move.');
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(liveStatus()).toBe('Black to move.');
  });

  it('keeps the same failed read banner while each poll reads again (#113)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let answerRead: (response: Response) => void = () => {};
    fetchMock.mockResolvedValue(json({}, 503));
    await mount();
    const banner = container.querySelector('.move-entry__banner[role="alert"]');
    expect(banner?.textContent).toContain('Could not sync the Game. Refresh before moving.');

    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (answerRead = resolve)));
    await act(async () => vi.advanceTimersByTime(3000));
    expect(container.querySelector('.move-entry__banner[role="alert"]')).toBe(banner);
    expect(buttonNamed('Refresh board')).toBeDefined();

    await act(async () => answerRead(json({}, 503)));
    expect(container.querySelector('.move-entry__banner[role="alert"]')).toBe(banner);
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (answerRead = resolve)));
    await act(async () => vi.advanceTimersByTime(3000));
    expect(container.querySelector('.move-entry__banner[role="alert"]')).toBe(banner);

    await act(async () => answerRead(json(initial)));
    expect(alertText()).toBeNull();
  });

  it('shows no retry when a read that was out before the Move holds it and the send then fails (#113)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let answerRead: (response: Response) => void = () => {};
    let failSend: (error: Error) => void = () => {};
    await mount();
    fetchMock.mockImplementation((_url: string, options?: RequestInit) =>
      options?.method === 'POST'
        ? new Promise<Response>((_, reject) => (failSend = reject))
        : new Promise<Response>((resolve) => (answerRead = resolve)),
    );
    await act(async () => vi.advanceTimersByTime(3000));
    await proposeMove();
    expect(posts().filter(([url]) => String(url).endsWith('/moves'))).toHaveLength(1);
    await act(async () => answerRead(json(afterMove)));
    await act(async () => failSend(new TypeError('Failed to fetch')));

    expect(alertText()).toBeNull();
    expect(container.textContent).not.toContain('Try again');
    expect(container.querySelector('[data-square="e4"]')?.getAttribute('aria-label')).toBe(
      'e4, white pawn',
    );
    expect(liveStatus()).toBe('Move accepted: e4. Black to move.');
  });

  it('says what the board shows once Refresh board works after an accepted Move (#111)', async () => {
    await mount();
    const requests: string[] = [];
    let reads = 0;
    fetchMock.mockImplementation((_url: string, options?: RequestInit) => {
      requests.push(options?.method ?? 'GET');
      if (options?.method === 'POST') {
        return Promise.resolve(
          json(
            {
              ply: 1,
              uci: 'e2e4',
              san: 'e4',
              fenAfter: afterMove.currentFen,
              sideToMove: 'black',
              version: 1,
            },
            201,
          ),
        );
      }
      reads += 1;
      return Promise.resolve(reads === 1 ? json({}, 503) : json(afterMove));
    });
    await proposeMove();
    expect(alertText()).toContain('The Move was saved, but the full Game could not be refreshed.');
    expect(liveStatus()).toBe('Move accepted: e4. Refresh the Game before moving again.');

    await act(async () => buttonNamed('Refresh board').click());
    expect(requests).toEqual(['POST', 'GET', 'GET']);
    expect(alertText()).toBeNull();
    expect(liveStatus()).toBe('Move accepted: e4. Black to move.');
  });

  it('reads the Game when a flag fall comes back unreadable (#65)', async () => {
    await mount();
    const requests: string[] = [];
    fetchMock.mockImplementation((_url: string, options?: RequestInit) => {
      requests.push(options?.method ?? 'GET');
      return Promise.resolve(
        options?.method === 'POST'
          ? new Response('<html>ok</html>', { status: 200 })
          : json({ ...initial, state: 'completed', result: 'black_win', resultReason: 'flag' }),
      );
    });
    await proposeMove();
    expect(requests.slice(0, 2)).toEqual(['POST', 'GET']);
    expect(container.textContent).not.toContain("wasn't saved");
    expect(container.textContent).toContain('Bea won');
    expect(container.querySelector('[data-movable]')).toBeNull();
  });

  it.each([
    [
      'did not land',
      initial,
      "Your last change wasn't saved",
      'Your Move was not saved. White to move.',
    ],
    ['landed', afterMove, null, 'Move accepted: e4. Black to move.'],
  ])(
    'ends a Move send that gets no answer and reads the Game, which shows it %s (#103)',
    async (_, game, alert, status) => {
      await mount();
      const deadlines = new Map<AbortSignal, () => void>();
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
        const controller = new AbortController();
        deadlines.set(controller.signal, () =>
          controller.abort(new DOMException('The operation timed out.', 'TimeoutError')),
        );
        return controller.signal;
      });
      const requests: string[] = [];
      let send: RequestInit | undefined;
      let read: (response: Response) => void = () => {};
      fetchMock.mockImplementation((_url: string, options?: RequestInit) => {
        requests.push(options?.method ?? 'GET');
        if (options?.method !== 'POST') return new Promise<Response>((resolve) => (read = resolve));
        send = options;
        return new Promise<Response>((_resolve, reject) =>
          options.signal?.addEventListener('abort', () => reject(options.signal?.reason)),
        );
      });
      await proposeMove();
      expect(container.textContent).toContain('Sending your Move');
      expect(send?.signal, 'the Move send has a deadline').toBeDefined();

      await act(async () => deadlines.get(send!.signal!)!());
      expect(requests).toEqual(['POST', 'GET']);
      expect(container.textContent).toContain('Refreshing the board');
      expect(alertText()).toBeNull();
      expect(container.querySelector('[data-movable]')).toBeNull();

      await act(async () => read(json(game)));
      expect(requests).toEqual(['POST', 'GET']);
      expect(alertText()).toEqual(alert === null ? null : expect.stringContaining(alert));
      expect(container.textContent).toContain(alert === null ? 'Waiting on Bea' : 'Try again');
      expect(liveStatus()).toBe(status);
    },
  );

  it('shows the accepted Move and no Try again when a read out before the send landed it and the send then times out (#103)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await mount();
    const deadlines = new Map<AbortSignal, () => void>();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const controller = new AbortController();
      deadlines.set(controller.signal, () =>
        controller.abort(new DOMException('The operation timed out.', 'TimeoutError')),
      );
      return controller.signal;
    });
    const reads: ((response: Response) => void)[] = [];
    let send: RequestInit | undefined;
    fetchMock.mockImplementation((_url: string, options?: RequestInit) => {
      if (options?.method !== 'POST') {
        return new Promise<Response>((resolve) => reads.push(resolve));
      }
      send = options;
      return new Promise<Response>((_resolve, reject) =>
        options.signal?.addEventListener('abort', () => reject(options.signal?.reason)),
      );
    });
    await act(async () => vi.advanceTimersByTime(3000));
    await proposeMove();
    expect(container.textContent).toContain('Sending your Move');
    await act(async () => reads[0]!(json(afterMove)));

    await act(async () => deadlines.get(send!.signal!)!());
    expect(reads).toHaveLength(2);
    expect(alertText()).toBeNull();
    await act(async () => reads[1]!(json(afterMove)));
    expect(alertText()).toBeNull();
    expect(container.textContent).not.toContain('Try again');
    expect(container.textContent).toContain('Waiting on Bea');
    expect(liveStatus()).toBe('Move accepted: e4. Black to move.');
  });

  describe('after overlapping reads the status line and the banner say the same thing (#127)', () => {
    /** Holds every read until the test answers it, and a send until it fails or its deadline passes. */
    function holdRequests() {
      const deadlines = new Map<AbortSignal, () => void>();
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
        const controller = new AbortController();
        deadlines.set(controller.signal, () =>
          controller.abort(new DOMException('The operation timed out.', 'TimeoutError')),
        );
        return controller.signal;
      });
      const reads: ((response: Response) => void)[] = [];
      const sends: { signal: AbortSignal; fail: () => void }[] = [];
      fetchMock.mockImplementation((_url: string, options?: RequestInit) => {
        if (options?.method !== 'POST') {
          return new Promise<Response>((resolve) => reads.push(resolve));
        }
        return new Promise<Response>((_resolve, reject) => {
          const signal = options.signal!;
          sends.push({ signal, fail: () => reject(new TypeError('Failed to fetch')) });
          signal.addEventListener('abort', () => reject(signal.reason));
        });
      });
      return {
        reads,
        sends,
        timeOutSend: (index: number) => deadlines.get(sends[index]!.signal)!(),
      };
    }

    it('shows one answer in the status line and the banner when a retry fails after a failed check', async () => {
      await mount();
      const held = holdRequests();
      await proposeMove();
      await act(async () => held.timeOutSend(0));
      await act(async () => held.reads[0]!(json({}, 503)));
      const noAnswer = 'Your Move got no answer, and the Game could not be refreshed.';
      expect(alertText()).toContain(noAnswer);

      await act(async () => buttonNamed('Try again').click());
      await act(async () => held.sends[1]!.fail());
      expect(alertText()).toContain(noAnswer);
      expect(alertText()).not.toContain("wasn't saved");
      expect(liveStatus()).toBe(noAnswer);
    });

    it('drops the failed read line when an earlier read lands the Move while a poll is out', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      await mount();
      const held = holdRequests();
      await act(async () => vi.advanceTimersByTime(3000));
      await proposeMove();
      await act(async () => held.timeOutSend(0));
      await act(async () => held.reads[1]!(json({}, 503)));
      expect(alertText()).toContain(
        'Your Move got no answer, and the Game could not be refreshed.',
      );
      await act(async () => vi.advanceTimersByTime(3000));
      expect(held.reads).toHaveLength(3);
      expect(buttonNamed('Refresh board')).toBeDefined();

      await act(async () => held.reads[0]!(json(afterMove)));
      expect(alertText()).toBeNull();
      expect(container.textContent).not.toContain('Refresh board');
      expect(liveStatus()).toBe('Move accepted: e4. Black to move.');
      await act(async () => held.reads[2]!(json(afterMove)));
      expect(alertText()).toBeNull();
    });

    it('says the Move was accepted when a poll brings a Move the check read did not find', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      await mount();
      const held = holdRequests();
      await proposeMove();
      await act(async () => held.timeOutSend(0));
      await act(async () => held.reads[0]!(json(initial)));
      expect(liveStatus()).toBe('Your Move was not saved. White to move.');
      expect(buttonNamed('Try again')).toBeDefined();

      await act(async () => vi.advanceTimersByTime(3000));
      await act(async () => held.reads[1]!(json(afterMove)));
      expect(container.textContent).not.toContain('Try again');
      expect(alertText()).toBeNull();
      expect(liveStatus()).toBe('Move accepted: e4. Black to move.');
    });

    it('tells the player when a promotion from another tab at the same ply drops Try again', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const promoting: MoveEntryPosition = {
        ...initial,
        currentFen: requireFen('8/4P3/8/8/8/8/8/k6K w - - 0 1'),
      };
      fetchMock.mockResolvedValue(json(promoting));
      await mount(promoting);
      const held = holdRequests();
      await click('[data-square="e7"]');
      await click('[data-square="e8"]');
      await act(async () => buttonNamed('Queen').click());
      await act(async () => held.sends[0]!.fail());
      expect(alertText()).toContain('Your last change could not be confirmed');
      expect(buttonNamed('Try again')).toBeDefined();

      await act(async () => vi.advanceTimersByTime(3000));
      await act(async () =>
        held.reads[0]!(
          json({
            ...promoting,
            currentFen: requireFen('4N3/8/8/8/8/8/8/k6K b - - 0 1'),
            currentPly: 1,
            sideToMove: 'black',
            version: 1,
            moves: [{ ply: 1, uci: 'e7e8n', san: 'e8=N' }],
          }),
        ),
      );
      expect(container.textContent).not.toContain('Try again');
      expect(alertText()).toBe("That position moved on. Here's the latest board.");
    });

    it('does not say no answer when an earlier read already showed the Move and the check read fails', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      await mount();
      const held = holdRequests();
      await act(async () => vi.advanceTimersByTime(3000));
      await proposeMove();
      await act(async () => held.reads[0]!(json(afterMove)));
      await act(async () => held.timeOutSend(0));
      await act(async () => held.reads[1]!(json({}, 503)));

      expect(alertText()).toContain(
        'The Move was saved, but the full Game could not be refreshed.',
      );
      expect(buttonNamed('Refresh board')).toBeDefined();
      expect(liveStatus()).toBe('Move accepted: e4. Refresh the Game before moving again.');
    });
  });

  describe('the poll and the live stream (#52)', () => {
    const token = {
      token: 'poll-token',
      channel: 'opaque-game-channel',
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    };
    const POLL_MS = 3000;

    function readsOfTheGame() {
      return fetchMock.mock.calls.filter(
        ([url, options]) =>
          String(url).endsWith('/games/game') && (options as RequestInit)?.method === undefined,
      ).length;
    }

    /** Advances in one second steps, so each read answers before the next timer fires. */
    async function advance(ms: number) {
      for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
        await act(async () => vi.advanceTimersByTime(1000));
      }
    }

    async function mountWithStream(issued = token) {
      vi.useFakeTimers({
        toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
      });
      vi.stubGlobal('EventSource', FakeEventSource);
      fetchMock.mockImplementation((url: string) =>
        Promise.resolve(json(url.endsWith('/realtime-token') ? issued : initial)),
      );
      await mount();
      return FakeEventSource.instances[0]!;
    }

    it('reads the Game 3 s later while the stream is open and delivers nothing', async () => {
      const source = await mountWithStream();
      await act(async () => source.onopen?.());
      const afterOpen = readsOfTheGame();
      await advance(POLL_MS);
      expect(readsOfTheGame()).toBe(afterOpen + 1);
    });

    it('does not postpone the next poll when the stream opens again', async () => {
      const source = await mountWithStream();
      await act(async () => source.onopen?.());
      await advance(2000);
      await act(async () => source.onopen?.());
      const afterReopen = readsOfTheGame();
      await advance(1000);
      expect(readsOfTheGame()).toBe(afterReopen + 1);
    });

    it('polls every 3 s while a new stream token is still being fetched', async () => {
      const source = await mountWithStream({
        ...token,
        expiresAt: new Date(Date.now() + 61_000).toISOString(),
      });
      await act(async () => source.onopen?.());
      fetchMock.mockImplementation((url: string) =>
        url.endsWith('/realtime-token')
          ? new Promise<Response>(() => {})
          : Promise.resolve(json(initial)),
      );
      await advance(1000);
      expect(source.close).toHaveBeenCalledTimes(1);
      const afterRenewalStarts = readsOfTheGame();
      await advance(POLL_MS);
      expect(readsOfTheGame()).toBe(afterRenewalStarts + 1);
    });

    it('reads once when the stream opens, for what it missed while it was down', async () => {
      const source = await mountWithStream();
      const beforeOpen = readsOfTheGame();
      await act(async () => source.onopen?.());
      expect(readsOfTheGame()).toBe(beforeOpen + 1);
    });

    it('closes the stream and stops reading once the Game ends (#174)', async () => {
      const source = await mountWithStream();
      const ended = { ...initial, state: 'completed', result: 'black_win', version: 1 };
      fetchMock.mockImplementation(async () => json(ended));
      await advance(POLL_MS);
      expect(container.textContent).toContain('Game complete');
      expect(source.close).toHaveBeenCalledOnce();
      const calls = fetchMock.mock.calls.length;
      await advance(20 * 60_000);
      expect(fetchMock).toHaveBeenCalledTimes(calls);
      expect(FakeEventSource.instances).toHaveLength(1);
    });

    it('opens no stream and reads nothing for a Game that had already ended (#174)', async () => {
      vi.stubGlobal('EventSource', FakeEventSource);
      await mount({ ...afterMove, state: 'completed', result: 'white_win' });
      await act(async () => window.dispatchEvent(new Event('focus')));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(FakeEventSource.instances).toHaveLength(0);
    });

    it('keeps the clocks and the replayed Moves when a poll finds nothing new (#174)', async () => {
      await mountWithStream();
      fetchMock.mockImplementation(async (url: string) =>
        json(url.endsWith('/realtime-token') ? token : afterMove),
      );
      await advance(POLL_MS);
      const clock = container.querySelector('[data-testid="black-clock"]');
      expect(clock?.textContent).toBe('2:00');
      vi.mocked(replayPositions).mockClear();

      fetchMock.mockImplementation(async (url: string) =>
        json(
          url.endsWith('/realtime-token')
            ? token
            : { ...afterMove, serverNow: '2026-09-24T12:00:07.000Z' },
        ),
      );
      await advance(POLL_MS);
      expect(container.querySelector('[data-testid="black-clock"]')).toBe(clock);
      expect(clock?.textContent).toBe('1:55');
      expect(replayPositions).not.toHaveBeenCalled();
    });

    it('still reads on focus while the stream is open', async () => {
      const source = await mountWithStream();
      await act(async () => source.onopen?.());
      const afterOpen = readsOfTheGame();
      await act(async () => window.dispatchEvent(new Event('focus')));
      expect(readsOfTheGame()).toBe(afterOpen + 1);
    });
  });

  it('shows the newest board when a send fails after a refresh landed during it (#63)', async () => {
    const offered: MoveEntryPosition = {
      ...initial,
      white: { name: 'Ada', membershipId: 'ada' },
      black: { name: 'Bea', membershipId: 'bea' },
      pendingDrawOffer: { offeringMembershipId: 'bea', ply: 0 },
    };
    const elsewhere: MoveEntryPosition = {
      ...offered,
      currentFen: requireFen('8/8/8/8/8/4P3/8/8 b - - 0 1'),
      currentPly: 1,
      sideToMove: 'black',
      version: 2,
      pendingDrawOffer: null,
      moves: [{ ply: 1, uci: 'e2e3', san: 'e3' }],
    };
    let snapshot = offered;
    let declined: (response: Response) => void = () => {};
    let failMove: (error: Error) => void = () => {};
    fetchMock.mockImplementation((url: string, options?: RequestInit) => {
      if (options?.method !== 'POST') return Promise.resolve(json(snapshot));
      if (url.endsWith('/draw')) return new Promise<Response>((resolve) => (declined = resolve));
      return new Promise<Response>((_, reject) => (failMove = reject));
    });
    await mount(offered);
    await click('.game-actions__buttons button:not(.game-actions__accept)');
    await proposeMove();
    expect(container.querySelector('[data-square="e4"]')?.getAttribute('aria-label')).toBe(
      'e4, white pawn',
    );

    snapshot = elsewhere;
    await act(async () => declined(json({ ok: true })));
    await act(async () => failMove(new TypeError('Failed to fetch')));
    expect(alertText()).toBe("That position moved on. Here's the latest board.");
    expect(container.textContent).not.toContain('Try again');
    expect(container.querySelector('[data-square="e3"]')?.getAttribute('aria-label')).toBe(
      'e3, white pawn',
    );
    expect(container.querySelector('[data-square="e2"]')?.getAttribute('aria-label')).toBe(
      'e2, empty',
    );
  });

  it('shows the result of a draw answer even when a read that started before it lands first', async () => {
    const offered: MoveEntryPosition = {
      ...initial,
      white: { name: 'Ada', membershipId: 'ada' },
      black: { name: 'Bea', membershipId: 'bea' },
      pendingDrawOffer: { offeringMembershipId: 'bea', ply: 0 },
    };
    const declined: MoveEntryPosition = {
      ...offered,
      version: 1,
      pendingDrawOffer: null,
      drawOfferDeclined: true,
    };
    let server = offered;
    let holding = false;
    let release: () => void = () => {};
    fetchMock.mockImplementation((url: string, options?: RequestInit) => {
      if (options?.method === 'POST') {
        if (!url.endsWith('/draw')) return new Promise<Response>(() => {});
        server = declined;
        return Promise.resolve(json({ ok: true }));
      }
      const answer = json(server);
      if (!holding) return Promise.resolve(answer);
      holding = false;
      return new Promise<Response>((resolve) => (release = () => resolve(answer)));
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await mount(offered);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('Bea offers a draw.');

    holding = true;
    await act(async () => vi.advanceTimersByTime(3000));
    await click('.game-actions__buttons button:not(.game-actions__accept)');
    await act(async () => release());
    await act(async () => {
      await vi.waitFor(() =>
        expect(container.textContent).toContain('You declined the draw. Play on.'),
      );
    });
    expect(container.textContent).not.toContain('Bea offers a draw.');
  });

  it('frees the draw buttons when the refresh after the answer lands, even if a poll started a read behind it (#137)', async () => {
    const offered: MoveEntryPosition = {
      ...initial,
      white: { name: 'Ada', membershipId: 'ada' },
      black: { name: 'Bea', membershipId: 'bea' },
      pendingDrawOffer: { offeringMembershipId: 'bea', ply: 0 },
    };
    let server = offered;
    const landings: (() => void)[] = [];
    fetchMock.mockImplementation((url: string, options?: RequestInit) => {
      if (options?.method === 'POST') {
        if (!url.endsWith('/draw')) return new Promise<Response>(() => {});
        server = { ...offered, version: 1, pendingDrawOffer: null, drawOfferDeclined: true };
        return Promise.resolve(json({ ok: true }));
      }
      return new Promise<Response>((resolve) => landings.push(() => resolve(json(server))));
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await mount(offered);
    await act(async () => landings[0]!());

    await click('.game-actions__buttons button:not(.game-actions__accept)');
    await act(async () => {
      await vi.waitFor(() => expect(landings).toHaveLength(2));
    });
    await act(async () => vi.advanceTimersByTime(3000));
    await act(async () => landings[1]!());

    expect(landings).toHaveLength(3);
    expect(container.textContent).toContain('You declined the draw. Play on.');
    const resign = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Resign',
    );
    expect(resign?.disabled).toBe(false);
  });

  it('switches live play to read-only below the viewport boundary', async () => {
    await mount();
    matches = false;
    await act(async () => changeViewport?.());
    expect(container.textContent).toContain('Live play needs a screen at least 768 px wide.');
    expect(container.querySelector('[data-movable]')).toBeNull();
    matches = true;
    await act(async () => changeViewport?.());
    expect(container.querySelector('[data-square="e2"]')?.hasAttribute('data-movable')).toBe(true);
  });
});

const correspondence: MoveEntryPosition = {
  mode: 'correspondence',
  currentFen: requireFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'),
  currentPly: 0,
  sideToMove: 'white',
  version: 0,
  state: 'active',
  viewerColor: 'white',
  white: { name: 'Ada' },
  black: { name: 'Bea' },
  moveDueAt: '2099-09-10T08:00:00.000Z',
  result: null,
  inCheck: false,
  moves: [],
};

function posts() {
  return fetchMock.mock.calls.filter(([, options]) => (options as RequestInit)?.method === 'POST');
}

function postedBody(index = 0) {
  return JSON.parse(String((posts()[index]?.[1] as RequestInit).body)) as Record<string, unknown>;
}

function square(name: string) {
  return container.querySelector<HTMLElement>(`[data-square="${name}"]`);
}

function buttonNamed(name: string) {
  const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) => candidate.textContent === name || candidate.getAttribute('aria-label') === name,
  );
  expect(button, name).toBeDefined();
  return button!;
}

describe('correspondence move entry', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {});

  it('shows where a picked piece can go', async () => {
    await mount(correspondence);
    await click('[data-square="e2"]');
    expect(square('e2')?.getAttribute('aria-selected')).toBe('true');
    expect(
      [...container.querySelectorAll('[data-target]')].map((node) =>
        node.getAttribute('data-square'),
      ),
    ).toEqual(['e4', 'e3']);
    expect(square('e4')?.getAttribute('aria-label')).toBe('e4, empty, legal move');
  });

  it('plays on the second tap and sends after the Undo window', async () => {
    await mount(correspondence);
    await proposeMove();
    expect(square('e4')?.getAttribute('aria-label')).toBe('e4, white pawn');
    expect(container.textContent).toContain('You played e4');
    expect(posts()).toHaveLength(0);

    await act(async () => vi.advanceTimersByTime(UNDO_WINDOW_MS));
    expect(posts()).toHaveLength(1);
    expect(postedBody()).toMatchObject({ expectedPly: 0, move: { from: 'e2', to: 'e4' } });
  });

  it('moves the turn dot with the staged Move, and back on Undo', async () => {
    const dot = () =>
      container.querySelector('.player-strip[data-to-move]')?.getAttribute('data-side');
    await mount(correspondence);
    expect(dot()).toBe('white');
    await proposeMove();
    expect(dot()).toBe('black');
    await act(async () => buttonNamed('Undo').click());
    expect(dot()).toBe('white');
  });

  it('takes a Move back with Undo, and nothing is sent', async () => {
    await mount(correspondence);
    await proposeMove();
    await act(async () => buttonNamed('Undo').click());
    expect(square('e2')?.getAttribute('aria-label')).toBe('e2, white pawn');
    expect(square('e4')?.getAttribute('aria-label')).toBe('e4, empty');
    expect(liveStatus()).toBe('e4 taken back. White to move.');

    await act(async () => vi.advanceTimersByTime(UNDO_WINDOW_MS * 2));
    expect(posts()).toHaveLength(0);
  });

  it('does not play a square the piece cannot reach', async () => {
    await mount(correspondence);
    await click('[data-square="e2"]');
    await click('[data-square="e5"]');
    expect(container.textContent).not.toContain('You played');
    expect(container.querySelectorAll('[data-target]')).toHaveLength(0);
    await act(async () => vi.advanceTimersByTime(UNDO_WINDOW_MS));
    expect(posts()).toHaveLength(0);
  });

  it('asks which piece a pawn becomes and sends that choice', async () => {
    await mount({ ...correspondence, currentFen: requireFen('8/4P3/8/8/8/8/8/k6K w - - 0 1') });
    await click('[data-square="e7"]');
    await click('[data-square="e8"]');
    expect(
      container.querySelector('[role="group"][aria-label="Promote the pawn to"]'),
    ).not.toBeNull();
    await act(async () => buttonNamed('Knight').click());
    expect(container.textContent).toContain('You played e8=N');

    await act(async () => vi.advanceTimersByTime(UNDO_WINDOW_MS));
    expect(postedBody()).toMatchObject({ move: { from: 'e7', to: 'e8', promotion: 'n' } });
  });

  it('sends a waiting Move at once when the reader leaves the page', async () => {
    await mount(correspondence);
    await proposeMove();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    visibility.mockRestore();
    expect(posts()).toHaveLength(1);
    expect((posts()[0]?.[1] as RequestInit).keepalive).toBe(true);
  });

  it('drops the check mark when the staged Move leaves check', async () => {
    await mount({
      ...correspondence,
      currentFen: requireFen('k3r3/8/8/8/8/8/8/4K3 w - - 0 1'),
      inCheck: true,
    });
    expect(square('e1')?.getAttribute('aria-label')).toBe('e1, white king, in check');
    await click('[data-square="e1"]');
    await click('[data-square="d1"]');
    expect(container.textContent).toContain('You played Kd1');
    expect(container.querySelector('[data-check]')).toBeNull();

    await act(async () => buttonNamed('Undo').click());
    expect(square('e1')?.getAttribute('aria-label')).toBe('e1, white king, in check');
  });

  it('keeps the check mark with the Move while it sends and once it is accepted', async () => {
    await mount({
      ...correspondence,
      currentFen: requireFen('k3r3/8/8/8/8/8/8/4K3 w - - 0 1'),
      inCheck: true,
    });
    let answer: (response: Response) => void = () => {};
    fetchMock.mockImplementation((_url: string, options?: RequestInit) =>
      options?.method === 'POST'
        ? new Promise<Response>((resolve) => (answer = resolve))
        : new Promise<Response>(() => {}),
    );
    await click('[data-square="e1"]');
    await click('[data-square="d1"]');
    await act(async () => vi.advanceTimersByTime(UNDO_WINDOW_MS));
    expect(posts()).toHaveLength(1);
    expect(container.querySelector('[data-check]')).toBeNull();

    await act(async () =>
      answer(
        json({
          ply: 1,
          uci: 'e1d1',
          san: 'Kd1',
          fenAfter: 'k3r3/8/8/8/8/8/8/3K4 b - - 1 1',
          sideToMove: 'black',
          version: 1,
        }),
      ),
    );
    expect(square('d1')?.getAttribute('aria-label')).toBe('d1, white king');
    expect(container.querySelector('[data-check]')).toBeNull();
  });

  it('keeps a staged Move on the board when an earlier refresh lands', async () => {
    await mount(correspondence);
    let land: (response: Response) => void = () => {};
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (land = resolve)));
    await act(async () => window.dispatchEvent(new Event('focus')));
    await proposeMove();
    await act(async () => land(json(correspondence)));
    expect(square('e4')?.getAttribute('aria-label')).toBe('e4, white pawn');
    expect(container.textContent).toContain('You played e4');
  });

  it('keeps what a refresh brings during the Undo window, and shows it after Undo', async () => {
    await mount(correspondence);
    let land: (response: Response) => void = () => {};
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (land = resolve)));
    await act(async () => window.dispatchEvent(new Event('focus')));
    await proposeMove();
    await act(async () =>
      land(json({ ...correspondence, version: 1, state: 'completed', result: 'black_win' })),
    );
    expect(container.querySelector('[data-testid="turn-status"]')?.textContent).toBe(
      'Game complete',
    );

    await act(async () => buttonNamed('Undo').click());
    expect(square('e4')?.getAttribute('aria-label')).toBe('e4, empty');
    expect(container.querySelector('[data-testid="turn-status"]')?.textContent).toBe(
      'Game complete',
    );
  });

  it('says the Game is complete after Undo when a refresh ended it during the Undo window (#148)', async () => {
    await mount(correspondence);
    let land: (response: Response) => void = () => {};
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (land = resolve)));
    await act(async () => window.dispatchEvent(new Event('focus')));
    await proposeMove();
    await act(async () =>
      land(json({ ...correspondence, version: 1, state: 'completed', result: 'black_win' })),
    );
    await act(async () => buttonNamed('Undo').click());
    expect(liveStatus()).toBe('e4 taken back. Game complete.');
  });

  it('drops the Undo line when a read brings another Move after Undo (#148)', async () => {
    await mount(correspondence);
    await proposeMove();
    await act(async () => buttonNamed('Undo').click());
    fetchMock.mockResolvedValue(
      json({
        ...correspondence,
        currentFen: requireFen('rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq d3 0 1'),
        currentPly: 1,
        sideToMove: 'black',
        version: 1,
        moves: [{ ply: 1, uci: 'd2d4', san: 'd4' }],
      }),
    );
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(liveStatus()).toBe('Black to move.');
  });

  it('drops the selection line when a read clears the selection (#148)', async () => {
    await mount(correspondence);
    await click('[data-square="e2"]');
    expect(liveStatus()).toBe('e2 selected. 2 legal moves.');
    fetchMock.mockResolvedValue(json({ ...correspondence, version: 1 }));
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(square('e2')?.getAttribute('aria-selected')).not.toBe('true');
    expect(liveStatus()).toBe('White to move.');
  });

  it('drops the hint to choose a piece when a read ends the Game (#150)', async () => {
    await mount(correspondence);
    await click('[data-square="e3"]');
    expect(liveStatus()).toBe('Choose one of your pieces.');
    fetchMock.mockResolvedValue(
      json({ ...correspondence, version: 1, state: 'completed', result: 'black_win' }),
    );
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(liveStatus()).toBe('Game complete.');
  });

  it('asks for a refresh when the server sends a board it cannot read', async () => {
    await mount(correspondence);
    fetchMock.mockResolvedValue(json({ ...correspondence, version: 1, currentFen: 'not a board' }));
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(container.textContent).toContain('Could not sync the Game. Refresh before moving.');
    expect(square('e2')?.getAttribute('aria-label')).toBe('e2, white pawn');
  });

  it('keeps Try again when a failed read is followed by a good one and the Move is not saved (#102)', async () => {
    await mount(correspondence);
    fetchMock.mockImplementation((_url: string, options?: RequestInit) =>
      options?.method === 'POST'
        ? Promise.reject(new TypeError('Failed to fetch'))
        : Promise.resolve(json({}, 503)),
    );
    await proposeMove();
    await act(async () => vi.advanceTimersByTime(UNDO_WINDOW_MS));
    expect(alertText()).toContain('Your last change could not be confirmed');
    expect(alertText()).not.toContain("wasn't saved");

    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(alertText()).toContain('Could not sync the Game.');
    expect(alertText()).not.toContain("wasn't saved");

    fetchMock.mockResolvedValue(json(correspondence));
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(alertText()).toContain("Your last change wasn't saved");
    expect(alertText()).not.toContain('Could not sync');
    expect(square('e2')?.getAttribute('aria-label')).toBe('e2, white pawn');

    await act(async () => buttonNamed('Try again').click());
    expect(posts()).toHaveLength(2);
    expect(postedBody(1).clientCommandId).toBe(postedBody(0).clientCommandId);
  });

  it.each([
    ['plays a dragged Move', 'd4', 'You played d4'],
    ['drops a piece back on its square', 'd2', 'd2 selected'],
  ])('clears an old alert when the player %s, as a tap does (#104)', async (_, to, status) => {
    await mount(correspondence);
    fetchMock.mockImplementation((_url: string, options?: RequestInit) =>
      Promise.resolve(
        options?.method === 'POST' ? json({ code: 'illegal_move' }, 422) : json(correspondence),
      ),
    );
    await proposeMove();
    await act(async () => vi.advanceTimersByTime(UNDO_WINDOW_MS));
    expect(alertText()).toContain('That Move is not legal');

    await drag('d2', to);
    expect(container.textContent + (liveStatus() ?? '')).toContain(status);
    expect(alertText()).toBeNull();
  });

  it('marks the check a staged Move gives', async () => {
    await mount({ ...correspondence, currentFen: requireFen('4k3/8/8/8/8/8/8/R3K3 w - - 0 1') });
    await click('[data-square="a1"]');
    await click('[data-square="a8"]');
    expect(container.textContent).toContain('You played Ra8+');
    expect(square('e8')?.getAttribute('aria-label')).toBe('e8, black king, in check');
  });

  it('slides and sounds only a Move the board has not shown yet', async () => {
    vi.stubGlobal('AudioContext', class {});
    const opened: MoveEntryPosition = {
      ...correspondence,
      currentFen: requireFen('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2'),
      currentPly: 2,
      version: 2,
      moves: [
        { ply: 1, uci: 'e2e4', san: 'e4' },
        { ply: 2, uci: 'e7e5', san: 'e5' },
      ],
    };
    await mount(opened);
    await click('[data-square="a3"]');

    // A draw offer or a resignation moves the version on, not the board.
    fetchMock.mockResolvedValue(json({ ...opened, version: 3 }));
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(played).toEqual([]);

    fetchMock.mockResolvedValue(
      json({
        ...opened,
        currentFen: requireFen('r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3'),
        currentPly: 4,
        version: 5,
        moves: [
          ...opened.moves,
          { ply: 3, uci: 'g1f3', san: 'Nf3' },
          { ply: 4, uci: 'b8c6', san: 'Nc6' },
        ],
      }),
    );
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(played).toEqual(['tock']);
  });
});

describe('a finished Game', () => {
  const seated: MoveEntryPosition = {
    ...correspondence,
    white: { name: 'Ada', membershipId: '01941f29-7c00-7000-8000-000000000621' },
    black: { name: 'Bea', membershipId: '01941f29-7c00-7000-8000-000000000623' },
  };
  const finished: MoveEntryPosition = {
    ...seated,
    state: 'completed',
    version: 1,
    result: 'black_win',
    resultReason: 'resign',
  };

  it('lets a spectator share the result, with no rematch', async () => {
    await act(async () =>
      root.render(
        <MoveEntry
          houseId="house"
          gameId="game"
          initial={{ ...finished, viewerColor: null }}
          afterGame={{ perMoveHours: 24, incomingRematch: null }}
        />,
      ),
    );
    expect(buttonNamed('Share result')).toBeDefined();
    expect(container.textContent).not.toContain('Rematch');
  });

  it('re-reads the page around the board when the Game ends here', async () => {
    await mount(seated);
    expect(refresh).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(json(finished));
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(container.textContent).toContain('Game complete');
    expect(refresh).toHaveBeenCalledOnce();
  });
});

describe('reviewing a Game', () => {
  const played: MoveEntryPosition = {
    ...correspondence,
    currentFen: requireFen('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2'),
    currentPly: 2,
    version: 2,
    moves: [
      { ply: 1, uci: 'e2e4', san: 'e4' },
      { ply: 2, uci: 'e7e5', san: 'e5' },
    ],
  };

  it('shows the board after an earlier Move, then returns to the game', async () => {
    await mount(played);
    await act(async () => buttonNamed('Show the board after 1. e4').click());
    expect(square('e5')?.getAttribute('aria-label')).toBe('e5, empty');
    expect(square('e4')?.getAttribute('aria-label')).toBe('e4, white pawn');
    expect(container.textContent).toContain('After 1. e4');
    expect(container.querySelector('[role="grid"]')?.getAttribute('aria-label')).toBe(
      'Chessboard. black to move. Last move e2e4.',
    );
    expect(container.querySelector('[data-movable]')).toBeNull();

    await act(async () => buttonNamed('Back to the game').click());
    expect(square('e5')?.getAttribute('aria-label')).toBe('e5, black pawn');
    expect(container.querySelector('[data-movable]')).not.toBeNull();
  });

  it('labels the reviewed position and moves the turn dot to its side (#66)', async () => {
    const dot = () =>
      [...container.querySelectorAll('.player-strip[data-to-move]')].map((node) =>
        node.getAttribute('data-side'),
      );
    await mount(played);
    expect(dot()).toEqual(['white']);
    await act(async () => buttonNamed('Show the board after 1. e4').click());
    expect(dot()).toEqual(['black']);

    await act(async () => root.render(<></>));
    await mount({ ...played, state: 'completed', result: 'black_win', resultReason: 'resign' });
    expect(dot()).toEqual([]);
    await act(async () => buttonNamed('Show the board after 1. e4').click());
    expect(container.querySelector('[role="grid"]')?.getAttribute('aria-label')).toBe(
      'Chessboard. black to move. Last move e2e4.',
    );
    expect(dot()).toEqual(['black']);
  });

  it('steps back to the start with the arrow buttons', async () => {
    await mount(played);
    await act(async () => buttonNamed('Previous move').click());
    await act(async () => buttonNamed('Previous move').click());
    expect(container.textContent).toContain('The starting position');
    expect(square('e2')?.getAttribute('aria-label')).toBe('e2, white pawn');
  });
});
