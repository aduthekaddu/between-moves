import { describe, expect, it } from 'vitest';
import {
  applyRailRealtimeEvent,
  applyRailRealtimeEventOrRepair,
  compareNightRailReads,
  GAME_COMPLETED_TOPIC,
  GAME_DRAW_OFFER_CHANGED_TOPIC,
  GAME_STARTED_TOPIC,
  GAME_MOVE_ACCEPTED_TOPIC,
  nightSequenceForState,
  type NightRailResult,
  type NightRailSnapshot,
} from './rail';

const gameId = '01941f29-7c00-7000-8000-000000000801';
const nightId = '01941f29-7c00-7000-8000-000000000901';

function snapshot(overrides: Partial<NightRailSnapshot> = {}): NightRailSnapshot {
  return {
    houseId: '01941f29-7c00-7000-8000-000000000201',
    nightId,
    seasonId: '01941f29-7c00-7000-8000-000000000701',
    state: 'live',
    scheduledStart: new Date('2026-09-04T14:00:00.000Z'),
    scheduledEnd: new Date('2026-09-04T16:00:00.000Z'),
    startedAt: new Date('2026-09-04T14:00:00.000Z'),
    endedAt: null,
    nightSequence: 1n,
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
        gameId,
        sequence: 1n,
        currentFen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1',
        currentPly: 1,
        sideToMove: 'black',
        lastSan: 'e4',
        white: { membershipId: 'white', name: 'Ada' },
        black: { membershipId: 'black', name: 'Bea' },
      },
    ],
    recentResults: [],
    ...overrides,
  };
}

describe('Night rail snapshot application', () => {
  it('[BM-038] applies the next Game Move and ignores a redelivered sequence', () => {
    const current = snapshot();
    const applied = applyRailRealtimeEvent(current, {
      topic: GAME_MOVE_ACCEPTED_TOPIC,
      aggregateId: gameId,
      sequence: 2n,
      payload: {
        ply: 2,
        uci: 'e7e5',
        san: 'e5',
        fenAfter: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2',
        sideToMove: 'white',
      },
    });

    expect(applied.kind).toBe('applied');
    if (applied.kind !== 'applied') return;
    expect(applied.snapshot.activeBoards[0]).toMatchObject({
      sequence: 2n,
      lastSan: 'e5',
      sideToMove: 'white',
      currentPly: 2,
    });
    expect(
      applyRailRealtimeEvent(applied.snapshot, {
        topic: GAME_MOVE_ACCEPTED_TOPIC,
        aggregateId: gameId,
        sequence: 2n,
        payload: {
          ply: 2,
          uci: 'e7e5',
          san: 'e5',
          fenAfter: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2',
          sideToMove: 'white',
        },
      }),
    ).toEqual({ kind: 'ignored' });
  });

  it('[BM-038] signals a sequence gap so the client can repair from a durable read', () => {
    expect(
      applyRailRealtimeEvent(snapshot(), {
        topic: GAME_MOVE_ACCEPTED_TOPIC,
        aggregateId: gameId,
        sequence: 4n,
        payload: {
          ply: 4,
          uci: 'g1f3',
          san: 'Nf3',
          fenAfter: '8/8/8/8/8/5N2/8/8 b - - 1 2',
          sideToMove: 'black',
        },
      }),
    ).toEqual({ kind: 'gap' });
  });

  it('[BM-028] advances a board past a draw offer so the next Move is not a gap', () => {
    const offered = applyRailRealtimeEvent(snapshot(), {
      topic: GAME_DRAW_OFFER_CHANGED_TOPIC,
      aggregateId: gameId,
      sequence: 2n,
      payload: { change: 'offered', ply: 1 },
    });
    expect(offered.kind).toBe('applied');
    if (offered.kind !== 'applied') return;
    expect(offered.snapshot.activeBoards[0]).toMatchObject({
      sequence: 2n,
      currentPly: 1,
      lastSan: 'e4',
    });

    const reply = applyRailRealtimeEvent(offered.snapshot, {
      topic: GAME_MOVE_ACCEPTED_TOPIC,
      aggregateId: gameId,
      sequence: 3n,
      payload: {
        fenAfter: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2',
        san: 'e5',
        ply: 2,
        sideToMove: 'white',
      },
    });
    expect(reply.kind).toBe('applied');
    expect(
      applyRailRealtimeEvent(snapshot(), {
        topic: GAME_DRAW_OFFER_CHANGED_TOPIC,
        aggregateId: gameId,
        sequence: 4n,
        payload: { change: 'declined', ply: 1 },
      }),
    ).toEqual({ kind: 'gap' });
  });

  it('[BM-038] moves a completed board onto recent results', () => {
    const applied = applyRailRealtimeEvent(snapshot(), {
      topic: GAME_COMPLETED_TOPIC,
      aggregateId: gameId,
      sequence: 2n,
      payload: {
        result: 'white_win',
        resultReason: 'resign',
        completedAt: '2026-09-04T14:20:00.000Z',
      },
    });

    expect(applied.kind).toBe('applied');
    if (applied.kind !== 'applied') return;
    expect(applied.snapshot.activeBoards).toEqual([]);
    expect(applied.snapshot.recentResults).toEqual([
      expect.objectContaining({
        gameId,
        result: 'white_win',
        sequence: 2n,
        white: { membershipId: 'white', name: 'Ada' },
      }),
    ]);
  });

  it('[BM-038] treats an unknown board as a gap so a durable read can add it', () => {
    expect(
      applyRailRealtimeEvent(snapshot({ activeBoards: [] }), {
        topic: GAME_MOVE_ACCEPTED_TOPIC,
        aggregateId: gameId,
        sequence: 1n,
        payload: {
          ply: 1,
          uci: 'e2e4',
          san: 'e4',
          fenAfter: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1',
          sideToMove: 'black',
        },
      }),
    ).toEqual({ kind: 'gap' });
  });

  it('[BM-038] asks for a durable read when a Game starts that the rail does not hold (#213)', () => {
    const started = {
      topic: GAME_STARTED_TOPIC,
      aggregateId: gameId,
      sequence: 0n,
      payload: {},
    };
    expect(applyRailRealtimeEvent(snapshot({ activeBoards: [] }), started)).toEqual({
      kind: 'gap',
    });
    expect(applyRailRealtimeEvent(snapshot(), started)).toEqual({ kind: 'ignored' });
  });

  it('[BM-038] [BM-039] applies the next Night event without changing ephemeral presence', () => {
    const applied = applyRailRealtimeEvent(snapshot(), {
      topic: 'night.ended',
      aggregateId: nightId,
      sequence: 2n,
      payload: { presenceCount: 0, at: '2026-09-04T16:00:00.000Z' },
    });

    expect(applied).toMatchObject({
      kind: 'applied',
      snapshot: {
        state: 'ended',
        nightSequence: 2n,
        presenceCount: 2,
        presence: snapshot().presence,
        endedAt: new Date('2026-09-04T16:00:00.000Z'),
      },
    });
  });

  it('[BM-038] ignores a Night lifecycle event without the committed instant', () => {
    expect(
      applyRailRealtimeEvent(snapshot(), {
        topic: 'night.ended',
        aggregateId: nightId,
        sequence: 2n,
        payload: { presenceCount: 0 },
      }),
    ).toEqual({ kind: 'ignored' });
  });

  it('[BM-038] derives the durable Night sequence from lifecycle state', () => {
    expect(nightSequenceForState('scheduled')).toBe(0n);
    expect(nightSequenceForState('live')).toBe(1n);
    expect(nightSequenceForState('ended')).toBe(2n);
    expect(nightSequenceForState('cancelled')).toBe(0n);
  });

  it('[BM-038] repairs a sequence gap from a fresh durable read', async () => {
    const repaired = snapshot({
      activeBoards: [
        {
          gameId,
          sequence: 4n,
          currentFen: '8/8/8/8/8/5N2/8/8 b - - 1 2',
          currentPly: 4,
          sideToMove: 'black',
          lastSan: 'Nf3',
          white: { membershipId: 'white', name: 'Ada' },
          black: { membershipId: 'black', name: 'Bea' },
        },
      ],
    });
    const result = await applyRailRealtimeEventOrRepair(
      snapshot(),
      {
        topic: GAME_MOVE_ACCEPTED_TOPIC,
        aggregateId: gameId,
        sequence: 4n,
        payload: {
          ply: 4,
          uci: 'g1f3',
          san: 'Nf3',
          fenAfter: '8/8/8/8/8/5N2/8/8 b - - 1 2',
          sideToMove: 'black',
        },
      },
      async () => repaired,
    );

    expect(result).toEqual({ snapshot: repaired, outcome: 'repaired' });
  });
});

describe('Night rail read order', () => {
  const board = snapshot().activeBoards[0]!;
  const at = (gameSequence: bigint, nightSequence = 1n) =>
    snapshot({ nightSequence, activeBoards: [{ ...board, sequence: gameSequence }] });

  it('[BM-038] lands a read that is the same or newer on every sequence both rails hold', () => {
    expect(compareNightRailReads(at(1n), at(1n))).toBe('same-or-newer');
    expect(compareNightRailReads(at(12n, 2n), at(9n))).toBe('same-or-newer');
    const newGame = { ...board, gameId: '01941f29-7c00-7000-8000-000000000802', sequence: 1n };
    expect(
      compareNightRailReads(
        snapshot({ activeBoards: [{ ...board, sequence: 9n }, newGame] }),
        at(9n),
      ),
    ).toBe('same-or-newer');
  });

  it('[BM-038] calls a read older when one shared sequence is behind and none is ahead', () => {
    expect(compareNightRailReads(at(9n), at(12n))).toBe('older');
    expect(compareNightRailReads(at(12n, 1n), at(12n, 2n))).toBe('older');
    const finished = snapshot({
      activeBoards: [],
      recentResults: [
        {
          gameId,
          sequence: 13n,
          result: 'draw',
          resultReason: null,
          completedAt: new Date('2026-09-04T15:00:00.000Z'),
          white: board.white,
          black: board.black,
        },
      ],
    });
    expect(compareNightRailReads(at(12n), finished)).toBe('older');
  });

  it('[BM-038] calls a read mixed when it is ahead on one sequence and behind on another', () => {
    expect(compareNightRailReads(at(1n, 2n), at(2n, 1n))).toBe('mixed');
  });

  it('[BM-038] calls a read mixed when it brings a Game the rail on screen lacks and is behind on another', () => {
    const newGame = { ...board, gameId: '01941f29-7c00-7000-8000-000000000802', sequence: 1n };
    expect(
      compareNightRailReads(
        snapshot({ activeBoards: [{ ...board, sequence: 9n }, newGame] }),
        at(12n),
      ),
    ).toBe('mixed');
    const finishedNewGame = {
      gameId: newGame.gameId,
      sequence: 4n,
      result: 'draw' as const,
      resultReason: null,
      completedAt: new Date('2026-09-04T15:00:00.000Z'),
      white: board.white,
      black: board.black,
    };
    expect(
      compareNightRailReads(
        snapshot({
          activeBoards: [{ ...board, sequence: 9n }],
          recentResults: [finishedNewGame],
        }),
        at(12n),
      ),
    ).toBe('mixed');
  });

  it('[BM-038] still calls a read older when the Game it lacks is only on the rail on screen', () => {
    const newGame = { ...board, gameId: '01941f29-7c00-7000-8000-000000000802', sequence: 1n };
    expect(
      compareNightRailReads(
        at(9n),
        snapshot({ activeBoards: [{ ...board, sequence: 12n }, newGame] }),
      ),
    ).toBe('older');
  });

  it('[BM-038] calls a read older when it only lacks a Game the rail on screen holds', () => {
    const newGame = { ...board, gameId: '01941f29-7c00-7000-8000-000000000802', sequence: 1n };
    const shown = snapshot({ activeBoards: [{ ...board, sequence: 9n }, newGame] });
    expect(compareNightRailReads(at(9n), shown)).toBe('older');
    expect(compareNightRailReads(at(10n), shown)).toBe('mixed');
  });

  describe('when newer results fill the list', () => {
    const result = (index: number): NightRailResult => ({
      gameId: `result-${index}`,
      sequence: 20n,
      result: 'draw',
      resultReason: null,
      completedAt: new Date(Date.UTC(2026, 8, 4, 15, index)),
      white: board.white,
      black: board.black,
    });
    const results = (newest: number, oldest: number) =>
      Array.from({ length: newest - oldest + 1 }, (_, index) => result(newest - index));

    it('[BM-038] takes a read whose newest result pushed the oldest one out', () => {
      const before = snapshot({ recentResults: results(8, 1) });
      const after = snapshot({ recentResults: results(9, 2) });
      expect(compareNightRailReads(after, before)).toBe('same-or-newer');
      expect(compareNightRailReads(before, after)).toBe('older');
    });

    it('[BM-038] takes a read after a board finished and eight later results pushed it out', () => {
      const before = snapshot({ recentResults: results(3, 1) });
      const after = snapshot({ activeBoards: [], recentResults: results(12, 5) });
      expect(compareNightRailReads(after, before)).toBe('same-or-newer');
      expect(compareNightRailReads(before, after)).toBe('older');
    });

    it('[BM-038] breaks equal completedAt ties by gameId like the database query', () => {
      const sameTime = new Date(Date.UTC(2026, 8, 4, 15, 0));
      const tied = (id: string): NightRailResult => ({
        ...result(1),
        gameId: id,
        completedAt: sameTime,
      });
      const older = snapshot({
        recentResults: ['8', '7', '6', '5', '4', '3', '2', '1'].map((id) => tied(`game-0${id}`)),
      });
      const newer = snapshot({
        recentResults: ['9', '8', '7', '6', '5', '4', '3', '2'].map((id) => tied(`game-0${id}`)),
      });
      expect(compareNightRailReads(newer, older)).toBe('same-or-newer');
      expect(compareNightRailReads(older, newer)).toBe('older');
    });
  });
});
