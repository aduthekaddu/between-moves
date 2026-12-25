import { describe, expect, it } from 'vitest';
import {
  boardAlert,
  initialBoardState,
  liveBoard,
  shownPosition,
  statusLine,
  transition,
  type BoardEffect,
  type BoardEvent,
  type BoardState,
  type Environment,
} from './board-machine';
import { requireFen } from './board-model';
import { replayPositions } from './game-review';
import type { MoveAnswer, MoveEntryPosition } from './move-entry-wire';

const env: Environment = { online: true, visible: true, wideEnough: true };

const start: MoveEntryPosition = {
  mode: 'correspondence',
  currentFen: requireFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'),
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
};
const afterE4: MoveEntryPosition = {
  ...start,
  currentFen: requireFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1'),
  currentPly: 1,
  sideToMove: 'black',
  version: 1,
  moves: [{ ply: 1, uci: 'e2e4', san: 'e4' }],
};
const afterE5: MoveEntryPosition = {
  ...afterE4,
  currentFen: requireFen('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2'),
  currentPly: 2,
  sideToMove: 'white',
  version: 2,
  moves: [...afterE4.moves, { ply: 2, uci: 'e7e5', san: 'e5' }],
};

/** Runs events in order and keeps every effect, as the store would. */
function run(state: BoardState, events: readonly BoardEvent[], environment = env) {
  const effects: BoardEffect[] = [];
  let current = state;
  for (const event of events) {
    const [next, emitted] = transition(current, event, environment);
    current = next;
    effects.push(...emitted);
  }
  return { state: current, effects };
}

function placement(state: BoardState): string {
  const shown = shownPosition(
    state,
    replayPositions(state.snapshot.moves, state.snapshot.currentFen),
  );
  return shown.fen.split(' ')[0]!;
}

const playE4: readonly BoardEvent[] = [
  { type: 'squareTapped', square: 'e2', commandId: 'c1' },
  { type: 'squareTapped', square: 'e4', commandId: 'c1' },
];
const e4Board = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR';
const startBoard = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';

describe('board machine', () => {
  it('keeps a staged Move on the board when a read that started earlier lands (3f99799)', () => {
    const { state } = run(initialBoardState(start), [
      { type: 'reconcileWanted', background: true },
      ...playE4,
      { type: 'readAnswered', requestId: 1, snapshot: start },
    ]);
    expect(state.command.kind).toBe('staged');
    expect(placement(state)).toBe(e4Board);
  });

  it('takes in what a read brings during the Undo window, and Undo shows it (304aa9e)', () => {
    const resigned = {
      ...start,
      version: 1,
      state: 'completed' as const,
      result: 'black_win' as const,
    };
    const { state, effects } = run(initialBoardState(start), [
      { type: 'reconcileWanted', background: true },
      ...playE4,
      { type: 'readAnswered', requestId: 1, snapshot: resigned },
      { type: 'undoPressed' },
    ]);
    expect(state.snapshot.state).toBe('completed');
    expect(placement(state)).toBe(startBoard);
    expect(effects.filter((effect) => effect.kind === 'readGame')).toHaveLength(1);
  });

  it('shows the newest board after a failed send, not the board from before it (#63)', () => {
    const live = { ...start, mode: 'live' as const };
    const elsewhere: MoveEntryPosition = {
      ...afterE4,
      mode: 'live',
      currentFen: requireFen('rnbqkbnr/pppppppp/8/8/8/4P3/PPPP1PPP/RNBQKBNR b KQkq - 0 1'),
      version: 2,
      moves: [{ ply: 1, uci: 'e2e3', san: 'e3' }],
    };
    const { state } = run(initialBoardState(live), [
      ...playE4,
      { type: 'refreshRequested' },
      { type: 'readAnswered', requestId: 2, snapshot: elsewhere },
      { type: 'moveAnswered', requestId: 1, answer: { kind: 'unreachable' } },
    ]);
    expect(state.command.kind).toBe('none');
    expect(boardAlert(state)?.retry).toBe(false);
    expect(placement(state)).toBe('rnbqkbnr/pppppppp/8/8/8/4P3/PPPP1PPP/RNBQKBNR');
    expect(liveBoard(state).version).toBe(2);
  });

  describe('a refresh asked while a read is out', () => {
    const resigned = {
      ...start,
      version: 1,
      state: 'completed' as const,
      result: 'black_win' as const,
    };
    const polling = (): BoardState =>
      run(initialBoardState(start), [{ type: 'reconcileWanted', background: true }]).state;
    const readsOf = (effects: readonly BoardEffect[]) =>
      effects.filter((effect) => effect.kind === 'readGame');

    it('waits for the read that is out, then reads again, so the board shows the action', () => {
      const asked = run(polling(), [{ type: 'refreshRequested' }]);
      expect(asked.effects).toEqual([]);
      expect(asked.state.sync).toMatchObject({ kind: 'stale', reading: 1, again: 'foreground' });

      const earlier = run(asked.state, [{ type: 'readAnswered', requestId: 1, snapshot: start }]);
      expect(readsOf(earlier.effects)).toEqual([{ kind: 'readGame', requestId: 2 }]);
      expect(earlier.state.sync).toMatchObject({ kind: 'stale', reading: 2, again: 'none' });

      const later = run(earlier.state, [
        { type: 'readAnswered', requestId: 2, snapshot: resigned },
      ]);
      expect(later.effects).toEqual([]);
      expect(later.state.sync).toEqual({ kind: 'fresh', reading: null });
      expect(later.state.snapshot.state).toBe('completed');
    });

    it('asks for one more read however many times it is asked', () => {
      const { effects } = run(polling(), [
        { type: 'refreshRequested' },
        { type: 'refreshRequested' },
        { type: 'readAnswered', requestId: 1, snapshot: start },
      ]);
      expect(readsOf(effects)).toHaveLength(1);
    });

    it('does not read again when the read that was out fails', () => {
      const { state, effects } = run(polling(), [
        { type: 'refreshRequested' },
        { type: 'readAnswered', requestId: 1, snapshot: null },
      ]);
      expect(readsOf(effects)).toEqual([]);
      expect(state.sync.kind).toBe('failed');
    });

    it('keeps what the Move answer said to tell the player until the last read lands', () => {
      const { state } = run(initialBoardState(start), [
        ...playE4,
        { type: 'undoWindowEnded', clientCommandId: 'c1' },
        {
          type: 'moveAnswered',
          requestId: 1,
          answer: {
            kind: 'accepted',
            move: {
              ply: 1,
              uci: 'e2e4',
              san: 'e4',
              fenAfter: afterE4.currentFen,
              sideToMove: 'black',
              version: 1,
            },
          },
        },
        { type: 'refreshRequested' },
        { type: 'readAnswered', requestId: 2, snapshot: afterE4 },
      ]);
      expect(state.sync).toMatchObject({ kind: 'stale', reading: 3 });
      const settled = run(state, [{ type: 'readAnswered', requestId: 3, snapshot: afterE4 }]);
      expect(statusLine(settled.state)).toBe('Move accepted: e4. Black to move.');
    });
  });

  it('drops a failed send and its alert when a drag opens a promotion, as a tap does (#104)', () => {
    const promotionStart = {
      ...start,
      currentFen: requireFen('4k3/P7/8/8/8/8/4P3/4K3 w - - 0 1'),
    };
    const { state: failed } = run(initialBoardState(promotionStart), [
      ...playE4,
      { type: 'undoWindowEnded', clientCommandId: 'c1' },
      { type: 'moveAnswered', requestId: 1, answer: { kind: 'unreachable' } },
    ]);
    expect(boardAlert(failed)).toMatchObject({ retry: true });
    const picking = run(failed, [
      { type: 'dragStarted', square: 'a7' },
      { type: 'pieceDropped', from: 'a7', to: 'a8', commandId: 'c2' },
    ]).state;
    expect(picking.selection.kind).toBe('promotion');
    expect(boardAlert(picking)).toBeNull();
    expect(run(picking, [{ type: 'retryPressed' }]).effects).toEqual([]);
    const chosen = run(picking, [{ type: 'promotionChosen', piece: 'q', commandId: 'c2' }]);
    expect(chosen.state.command).toMatchObject({
      kind: 'staged',
      command: { clientCommandId: 'c2', proposal: { from: 'a7', to: 'a8', promotion: 'q' } },
    });
  });

  it('keeps the not-saved alert and the failed read alert apart, each while its state lasts (#102)', () => {
    const failedSend = run(initialBoardState(start), [
      ...playE4,
      { type: 'undoWindowEnded', clientCommandId: 'c1' },
      { type: 'moveAnswered', requestId: 1, answer: { kind: 'unreachable' } },
      { type: 'reconcileWanted', background: true },
      { type: 'readAnswered', requestId: 2, snapshot: null },
    ]).state;
    expect(boardAlert(failedSend)).toEqual({
      text: 'Something went wrong. Your last change could not be confirmed — try again. Could not sync the Game. Refresh before moving.',
      retry: true,
      refresh: true,
    });
    const synced = run(failedSend, [
      { type: 'reconcileWanted', background: true },
      { type: 'readAnswered', requestId: 3, snapshot: start },
    ]).state;
    expect(boardAlert(synced)).toEqual({
      text: "Something went wrong. Your last change wasn't saved — try again.",
      retry: true,
      refresh: false,
    });
  });

  it('keeps a send with no answer retryable through a failed check and Refresh board (#103)', () => {
    const live = { ...start, mode: 'live' as const };
    const checking = run(initialBoardState(live), [
      ...playE4,
      { type: 'moveAnswered', requestId: 1, answer: { kind: 'timedOut' } },
    ]);
    expect(checking.effects).toContainEqual({ kind: 'readGame', requestId: 2 });
    expect(boardAlert(checking.state)).toBeNull();
    const failed = run(checking.state, [{ type: 'readAnswered', requestId: 2, snapshot: null }]);
    expect(boardAlert(failed.state)).toEqual({
      text: 'Your Move got no answer, and the Game could not be refreshed.',
      retry: true,
      refresh: true,
    });
    const refreshed = run(failed.state, [
      { type: 'refreshRequested' },
      { type: 'readAnswered', requestId: 3, snapshot: live },
    ]);
    expect(refreshed.state.command.kind).toBe('retryable');
    expect(boardAlert(refreshed.state)?.text).toBe(
      "Something went wrong. Your last change wasn't saved — try again.",
    );
    expect(statusLine(refreshed.state)).toBe('Your Move was not saved. White to move.');
  });

  it('replaces the not-saved line with the reason once a newer snapshot drops the retry it described', () => {
    const live = { ...start, mode: 'live' as const };
    const failedSend = run(initialBoardState(live), [
      ...playE4,
      { type: 'moveAnswered', requestId: 1, answer: { kind: 'unreachable' } },
    ]).state;
    expect(boardAlert(failedSend)).toMatchObject({ retry: true });
    const { state } = run(failedSend, [
      { type: 'reconcileWanted', background: true },
      { type: 'readAnswered', requestId: 2, snapshot: { ...live, version: 5 } },
    ]);
    expect(state.command.kind).toBe('none');
    expect(boardAlert(state)).toEqual({
      text: "That Game changed. Here's the latest board.",
      retry: false,
      refresh: false,
    });
  });

  it('shows the failed read in the status line when no Move report is waiting (#151)', () => {
    const live = { ...start, mode: 'live' as const };
    const tapped = run(initialBoardState(live), [
      { type: 'squareTapped', square: 'e3', commandId: 'c1' },
    ]).state;
    expect(statusLine(tapped)).toBe('Choose one of your pieces.');
    const first = run(tapped, [
      { type: 'reconcileWanted', background: true },
      { type: 'readAnswered', requestId: 1, snapshot: null },
    ]).state;
    expect(boardAlert(first)?.text).toContain('Could not sync the Game');
    const failedLine = statusLine(first);
    expect(failedLine).toBe('Could not sync the Game. Refresh before moving.');
    const second = run(first, [
      { type: 'reconcileWanted', background: true },
      { type: 'readAnswered', requestId: 2, snapshot: null },
    ]).state;
    expect(statusLine(second)).toBe(failedLine);
    const landed = run(second, [
      { type: 'reconcileWanted', background: true },
      { type: 'readAnswered', requestId: 3, snapshot: live },
    ]).state;
    expect(statusLine(landed)).not.toContain('Could not sync');
  });

  it('keeps the failed read line while the poll that follows a failed read is out', () => {
    const live = { ...start, mode: 'live' as const };
    const failed = run(initialBoardState(live), [
      { type: 'reconcileWanted', background: true },
      { type: 'readAnswered', requestId: 1, snapshot: null },
    ]).state;
    expect(boardAlert(failed)).toMatchObject({ refresh: true });
    const polling = run(failed, [{ type: 'reconcileWanted', background: true }]).state;
    expect(polling.sync).toMatchObject({ kind: 'stale', reading: 2 });
    expect(boardAlert(polling)).toEqual(boardAlert(failed));
    const stillFailing = run(polling, [
      { type: 'readAnswered', requestId: 2, snapshot: null },
    ]).state;
    expect(boardAlert(stillFailing)).toEqual(boardAlert(failed));
    const landed = run(polling, [{ type: 'readAnswered', requestId: 2, snapshot: live }]).state;
    expect(boardAlert(landed)).toBeNull();
  });

  it('drops the retry when a read that was out before the send holds the Move (#113)', () => {
    const live = { ...start, mode: 'live' as const };
    const sending = run(initialBoardState(live), [
      { type: 'reconcileWanted', background: true },
      ...playE4,
    ]);
    expect(sending.state.command.kind).toBe('sending');
    const landed = run(sending.state, [
      { type: 'readAnswered', requestId: 1, snapshot: { ...afterE4, mode: 'live' } },
    ]).state;
    const failed = run(landed, [
      { type: 'moveAnswered', requestId: 2, answer: { kind: 'unreachable' } },
    ]).state;
    expect(failed.command.kind).toBe('none');
    expect(boardAlert(failed)).toBeNull();
    expect(placement(failed)).toBe(e4Board);
    const later = run(failed, [
      { type: 'reconcileWanted', background: true },
      { type: 'readAnswered', requestId: 3, snapshot: { ...afterE4, mode: 'live' } },
      { type: 'retryPressed' },
    ]);
    expect(boardAlert(later.state)).toBeNull();
    expect(later.effects.filter((effect) => effect.kind === 'sendMove')).toHaveLength(0);
  });

  it('shows the Move, not a retry, when a read that was out before the send landed it and the send times out (#103)', () => {
    const live = { ...start, mode: 'live' as const };
    const landed = { ...afterE4, mode: 'live' as const };
    const checking = run(initialBoardState(live), [
      { type: 'reconcileWanted', background: true },
      ...playE4,
      { type: 'readAnswered', requestId: 1, snapshot: landed },
      { type: 'moveAnswered', requestId: 2, answer: { kind: 'timedOut' } },
    ]);
    expect(checking.state.command.kind).toBe('none');
    expect(boardAlert(checking.state)).toBeNull();
    expect(checking.effects).toContainEqual({ kind: 'readGame', requestId: 3 });
    const checked = run(checking.state, [
      { type: 'readAnswered', requestId: 3, snapshot: landed },
    ]).state;
    expect(checked.command.kind).toBe('none');
    expect(boardAlert(checked)).toBeNull();
    expect(statusLine(checked)).toBe('Move accepted: e4. Black to move.');
  });

  it('does not take a different promotion on the same squares for the unsent Move', () => {
    const promotionStart = {
      ...start,
      mode: 'live' as const,
      currentFen: requireFen('4k3/P7/8/8/8/8/8/4K3 w - - 0 1'),
    };
    const knight: MoveEntryPosition = {
      ...promotionStart,
      currentFen: requireFen('N3k3/8/8/8/8/8/8/4K3 b - - 0 1'),
      currentPly: 1,
      sideToMove: 'black',
      version: 1,
      moves: [{ ply: 1, uci: 'a7a8n', san: 'a8=N' }],
    };
    const checked = run(initialBoardState(promotionStart), [
      { type: 'dragStarted', square: 'a7' },
      { type: 'pieceDropped', from: 'a7', to: 'a8', commandId: 'c1' },
      { type: 'promotionChosen', piece: 'q', commandId: 'c1' },
      { type: 'moveAnswered', requestId: 1, answer: { kind: 'timedOut' } },
      { type: 'readAnswered', requestId: 2, snapshot: knight },
    ]).state;
    expect(statusLine(checked)).not.toContain('Move accepted');
  });

  it('offers no retry and no accepted Move when the board holds a different Move than the unsent one', () => {
    const live = { ...start, mode: 'live' as const };
    const elsewhere: MoveEntryPosition = {
      ...afterE4,
      mode: 'live',
      currentFen: requireFen('rnbqkbnr/pppppppp/8/8/8/4P3/PPPP1PPP/RNBQKBNR b KQkq - 0 1'),
      moves: [{ ply: 1, uci: 'e2e3', san: 'e3' }],
    };
    const failed = run(initialBoardState(live), [
      { type: 'reconcileWanted', background: true },
      ...playE4,
      { type: 'readAnswered', requestId: 1, snapshot: elsewhere },
      { type: 'moveAnswered', requestId: 2, answer: { kind: 'unreachable' } },
    ]).state;
    expect(failed.command.kind).toBe('none');
    expect(statusLine(failed)).toBe('Black to move.');
  });

  it('keeps the newer board when a retried Move returns its first answer (version is not ply)', () => {
    const { state } = run(initialBoardState(start), [
      ...playE4,
      { type: 'undoWindowEnded', clientCommandId: 'c1' },
      { type: 'moveAnswered', requestId: 1, answer: { kind: 'unreachable' } },
      { type: 'reconcileWanted', background: true },
      { type: 'readAnswered', requestId: 2, snapshot: { ...afterE5, version: 3 } },
      { type: 'retryPressed' },
    ]);
    expect(state.command.kind).toBe('none');
    const retried = run(state, [
      {
        type: 'moveAnswered',
        requestId: 3,
        answer: {
          kind: 'accepted',
          move: {
            ply: 1,
            uci: 'e2e4',
            san: 'e4',
            fenAfter: afterE4.currentFen,
            sideToMove: 'black',
            version: 1,
          },
        },
      },
    ]);
    expect(retried.state.snapshot.version).toBe(3);
    expect(retried.state.snapshot.moves).toHaveLength(2);
  });

  it('reads again at once after an accepted Move, and an earlier read still counts', () => {
    const live = { ...start, mode: 'live' as const };
    const accepted = {
      kind: 'accepted' as const,
      move: {
        ply: 1,
        uci: 'e2e4',
        san: 'e4',
        fenAfter: afterE4.currentFen,
        sideToMove: 'black' as const,
        version: 1,
      },
    };
    const sent = run(initialBoardState(live), [
      { type: 'reconcileWanted', background: true },
      ...playE4,
      { type: 'moveAnswered', requestId: 2, answer: accepted },
    ]);
    expect(sent.effects.filter((effect) => effect.kind === 'readGame')).toEqual([
      { kind: 'readGame', requestId: 1 },
      { kind: 'readGame', requestId: 3 },
    ]);
    expect(placement(sent.state)).toBe(e4Board);
    const landed = run(sent.state, [
      { type: 'readAnswered', requestId: 3, snapshot: { ...afterE4, mode: 'live' } },
    ]);
    expect(landed.state.sync).toEqual({ kind: 'fresh', reading: null });
    expect(statusLine(landed.state)).toBe('Move accepted: e4. Black to move.');
    const late = run(landed.state, [
      { type: 'readAnswered', requestId: 1, snapshot: live },
      { type: 'readAnswered', requestId: 1, snapshot: { ...afterE4, mode: 'live', version: 2 } },
    ]);
    expect(late.state.snapshot.version).toBe(2);
    expect(placement(late.state)).toBe(e4Board);
  });

  describe('an earlier read that lands after the current read failed', () => {
    const live = { ...start, mode: 'live' as const };
    const accepted = (version: number) => ({
      kind: 'accepted' as const,
      move: {
        ply: 1,
        uci: 'e2e4',
        san: 'e4',
        fenAfter: afterE4.currentFen,
        sideToMove: 'black' as const,
        version,
      },
    });
    const failedRead = (answered: number) =>
      run(initialBoardState(live), [
        { type: 'reconcileWanted', background: true },
        ...playE4,
        { type: 'moveAnswered', requestId: 2, answer: accepted(answered) },
        { type: 'readAnswered', requestId: 3, snapshot: null },
      ]).state;

    it('repairs the board when its snapshot is as new as everything the client knows', () => {
      const failed = failedRead(1);
      expect(failed.sync.kind).toBe('failed');
      expect(boardAlert(failed)?.text).toContain('could not be refreshed');
      expect(statusLine(failed)).toBe('Move accepted: e4. Refresh the Game before moving again.');

      const { state } = run(failed, [
        { type: 'readAnswered', requestId: 1, snapshot: { ...afterE4, mode: 'live', version: 3 } },
      ]);
      expect(state.snapshot.version).toBe(3);
      expect(state.sync).toEqual({ kind: 'fresh', reading: null });
      expect(boardAlert(state)).toBeNull();
      expect(statusLine(state)).toBe('Move accepted: e4. Black to move.');
    });

    it('keeps a draw offer when a delayed poll reports the same ply before the offer', () => {
      const beforeOffer = { ...afterE4, mode: 'live' as const, pendingDrawOffer: null };
      const offer = { offeringMembershipId: 'ada', ply: 1 };
      const { state } = run(failedRead(1), [
        { type: 'reconcileWanted', background: true },
        {
          type: 'readAnswered',
          requestId: 1,
          snapshot: { ...beforeOffer, version: 2, pendingDrawOffer: offer },
        },
        { type: 'readAnswered', requestId: 4, snapshot: beforeOffer },
      ]);

      expect(state.snapshot.pendingDrawOffer).toEqual(offer);
      expect(state.sync).toEqual({ kind: 'fresh', reading: null });
    });

    it('stays failed while the Move answer knows a board the snapshot does not have', () => {
      const failed = failedRead(2);
      const { state } = run(failed, [
        { type: 'readAnswered', requestId: 1, snapshot: { ...afterE4, mode: 'live', version: 1 } },
      ]);
      expect(state.snapshot.version).toBe(1);
      expect(state.sync.kind).toBe('failed');
      expect(liveBoard(state).version).toBe(2);
    });
  });

  describe('the status and the banner follow the same board after overlapping reads (#127)', () => {
    const live = { ...start, mode: 'live' as const };
    const landed = { ...afterE4, mode: 'live' as const };
    const accepted = {
      kind: 'accepted' as const,
      move: {
        ply: 1,
        uci: 'e2e4',
        san: 'e4',
        fenAfter: afterE4.currentFen,
        sideToMove: 'black' as const,
        version: 1,
      },
    };

    it('clears the failed read line when an earlier read lands the Move while a poll is out', () => {
      const polling = run(initialBoardState(live), [
        { type: 'reconcileWanted', background: true },
        ...playE4,
        { type: 'moveAnswered', requestId: 2, answer: accepted },
        { type: 'readAnswered', requestId: 3, snapshot: null },
        { type: 'reconcileWanted', background: true },
      ]).state;
      expect(boardAlert(polling)?.text).toContain('could not be refreshed');

      const { state } = run(polling, [{ type: 'readAnswered', requestId: 1, snapshot: landed }]);
      expect(boardAlert(state)).toBeNull();
      expect(state.sync).toEqual({ kind: 'fresh', reading: 4, again: 'none' });
      expect(statusLine(state)).toBe('Move accepted: e4. Black to move.');
    });

    it('says the Move was accepted when a later read brings the Move a failed send left retryable', () => {
      const unsaved = run(initialBoardState(live), [
        ...playE4,
        { type: 'moveAnswered', requestId: 1, answer: { kind: 'timedOut' } },
        { type: 'readAnswered', requestId: 2, snapshot: live },
      ]).state;
      expect(unsaved.command.kind).toBe('retryable');
      expect(statusLine(unsaved)).toBe('Your Move was not saved. White to move.');

      const { state } = run(unsaved, [
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 3, snapshot: landed },
      ]);
      expect(state.command.kind).toBe('none');
      expect(statusLine(state)).toBe('Move accepted: e4. Black to move.');
      expect(boardAlert(state)).toBeNull();
    });

    it('tells the player when a different Move at the same ply drops the retry', () => {
      const promotionStart = {
        ...live,
        currentFen: requireFen('4k3/P7/8/8/8/8/8/4K3 w - - 0 1'),
      };
      const knight: MoveEntryPosition = {
        ...promotionStart,
        currentFen: requireFen('N3k3/8/8/8/8/8/8/4K3 b - - 0 1'),
        currentPly: 1,
        sideToMove: 'black',
        version: 1,
        moves: [{ ply: 1, uci: 'a7a8n', san: 'a8=N' }],
      };
      const unsaved = run(initialBoardState(promotionStart), [
        { type: 'dragStarted', square: 'a7' },
        { type: 'pieceDropped', from: 'a7', to: 'a8', commandId: 'c1' },
        { type: 'promotionChosen', piece: 'q', commandId: 'c1' },
        { type: 'moveAnswered', requestId: 1, answer: { kind: 'unreachable' } },
      ]).state;
      expect(boardAlert(unsaved)).toMatchObject({ retry: true });

      const { state } = run(unsaved, [
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 2, snapshot: knight },
      ]);
      expect(state.command.kind).toBe('none');
      expect(boardAlert(state)).toEqual({
        text: "That position moved on. Here's the latest board.",
        retry: false,
        refresh: false,
      });
    });

    it('does not say no answer when a read already showed the Move during the send and the check read fails', () => {
      const checking = run(initialBoardState(live), [
        { type: 'reconcileWanted', background: true },
        ...playE4,
        { type: 'readAnswered', requestId: 1, snapshot: landed },
        { type: 'moveAnswered', requestId: 2, answer: { kind: 'timedOut' } },
      ]).state;
      expect(boardAlert(checking)).toBeNull();

      const { state } = run(checking, [{ type: 'readAnswered', requestId: 3, snapshot: null }]);
      expect(statusLine(state)).toBe('Move accepted: e4. Refresh the Game before moving again.');
      expect(boardAlert(state)?.text).toBe(
        'The Move was saved, but the full Game could not be refreshed.',
      );
    });

    it('does not say no answer when an earlier read shows the Move after the send timed out and the check read fails', () => {
      const checking = run(initialBoardState(live), [
        { type: 'reconcileWanted', background: true },
        ...playE4,
        { type: 'moveAnswered', requestId: 2, answer: { kind: 'timedOut' } },
        { type: 'readAnswered', requestId: 1, snapshot: landed },
      ]).state;
      expect(placement(checking)).toBe(e4Board);

      const { state } = run(checking, [{ type: 'readAnswered', requestId: 3, snapshot: null }]);
      expect(state.sync.kind).toBe('failed');
      expect(statusLine(state)).toBe('Move accepted: e4. Refresh the Game before moving again.');
      expect(boardAlert(state)).toEqual({
        text: 'The Move was saved, but the full Game could not be refreshed.',
        retry: false,
        refresh: true,
      });
    });
  });

  describe('Try again, the status and the banner agree with the board after overlapping reads (#143)', () => {
    const live = { ...start, mode: 'live' as const };
    const landed = { ...afterE4, mode: 'live' as const, version: 2 };
    const afterD4: MoveEntryPosition = {
      ...afterE4,
      mode: 'live',
      currentFen: requireFen('rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq d3 0 1'),
      moves: [{ ply: 1, uci: 'd2d4', san: 'd4' }],
    };
    const drawOffered: MoveEntryPosition = { ...live, version: 1 };
    const resigned: MoveEntryPosition = {
      ...live,
      version: 1,
      state: 'completed',
      result: 'black_win',
    };
    const movedOn = {
      text: "That position moved on. Here's the latest board.",
      retry: false,
      refresh: false,
    };
    const gameChanged = {
      text: "That Game changed. Here's the latest board.",
      retry: false,
      refresh: false,
    };
    /** A poll is out when the player sends e4, so its answer can land during or after the send. */
    const sendingWhilePolling = () =>
      run(initialBoardState(live), [{ type: 'reconcileWanted', background: true }, ...playE4])
        .state;
    const sendsOf = (effects: readonly BoardEffect[]) =>
      effects.filter((effect) => effect.kind === 'sendMove');
    const readsOf = (effects: readonly BoardEffect[]) =>
      effects.filter((effect) => effect.kind === 'readGame');

    it('tells the player when a read that only shows a draw offer drops Try again', () => {
      const { state } = run(sendingWhilePolling(), [
        { type: 'moveAnswered', requestId: 2, answer: { kind: 'timedOut' } },
        { type: 'readAnswered', requestId: 1, snapshot: drawOffered },
        { type: 'readAnswered', requestId: 3, snapshot: drawOffered },
      ]);
      expect(state.command.kind).toBe('none');
      expect(boardAlert(state)).toEqual(gameChanged);
      expect(statusLine(state)).toBe('White to move.');
    });

    it('does not say the Move was not saved after a draw offer when the check read shows it', () => {
      const { state } = run(sendingWhilePolling(), [
        { type: 'moveAnswered', requestId: 2, answer: { kind: 'timedOut' } },
        { type: 'readAnswered', requestId: 1, snapshot: drawOffered },
        { type: 'readAnswered', requestId: 3, snapshot: landed },
      ]);
      expect(boardAlert(state)).toBeNull();
      expect(statusLine(state)).toBe('Move accepted: e4. Black to move.');
    });

    it('says the Move could not be confirmed, not that it is sending, when the send is unreachable', () => {
      const { state } = run(sendingWhilePolling(), [
        { type: 'moveAnswered', requestId: 2, answer: { kind: 'unreachable' } },
      ]);
      expect(state.command.kind).toBe('retryable');
      expect(statusLine(state)).toBe('Your Move could not be confirmed. White to move.');
    });

    it('says the Move was not saved only once a read that started after the failed send shows it missing', () => {
      const failed = run(sendingWhilePolling(), [
        { type: 'moveAnswered', requestId: 2, answer: { kind: 'unreachable' } },
      ]).state;
      const early = run(failed, [
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 1, snapshot: live },
      ]);
      expect(readsOf(early.effects)).toEqual([{ kind: 'readGame', requestId: 3 }]);
      expect(statusLine(early.state)).toBe('Your Move could not be confirmed. White to move.');
      expect(boardAlert(early.state)?.text).toContain('could not be confirmed');

      const late = run(early.state, [{ type: 'readAnswered', requestId: 3, snapshot: live }]);
      expect(late.state.command.kind).toBe('retryable');
      expect(statusLine(late.state)).toBe('Your Move was not saved. White to move.');
      expect(boardAlert(late.state)).toEqual({
        text: "Something went wrong. Your last change wasn't saved — try again.",
        retry: true,
        refresh: false,
      });
    });

    it('does not call an unreachable send not saved in the banner either, until a read shows it missing', () => {
      const { state } = run(initialBoardState(live), [
        ...playE4,
        { type: 'moveAnswered', requestId: 1, answer: { kind: 'unreachable' } },
      ]);
      expect(statusLine(state)).toBe('Your Move could not be confirmed. White to move.');
      expect(boardAlert(state)).toEqual({
        text: 'Something went wrong. Your last change could not be confirmed — try again.',
        retry: true,
        refresh: false,
      });
    });

    it('gives the status and the banner one answer when a retry fails after a failed check', () => {
      const { state } = run(initialBoardState(live), [
        ...playE4,
        { type: 'moveAnswered', requestId: 1, answer: { kind: 'timedOut' } },
        { type: 'readAnswered', requestId: 2, snapshot: null },
        { type: 'retryPressed' },
        { type: 'moveAnswered', requestId: 3, answer: { kind: 'unreachable' } },
      ]);
      expect(state.command.kind).toBe('retryable');
      expect(boardAlert(state)?.text).toBe(
        'Your Move got no answer, and the Game could not be refreshed.',
      );
      expect(statusLine(state)).toBe(boardAlert(state)?.text);
    });

    it('resets the status when a read drops the retry of an unreachable send', () => {
      const { state } = run(sendingWhilePolling(), [
        { type: 'moveAnswered', requestId: 2, answer: { kind: 'unreachable' } },
        { type: 'readAnswered', requestId: 1, snapshot: afterD4 },
      ]);
      expect(state.command.kind).toBe('none');
      expect(boardAlert(state)).toEqual(movedOn);
      expect(statusLine(state)).toBe('Black to move.');
    });

    it('offers no Try again when a timed-out send finds another Move at its ply', () => {
      const answered = run(sendingWhilePolling(), [
        { type: 'readAnswered', requestId: 1, snapshot: afterD4 },
        { type: 'moveAnswered', requestId: 2, answer: { kind: 'timedOut' } },
      ]);
      expect(answered.state.command.kind).toBe('none');
      expect(boardAlert(answered.state)).toEqual(movedOn);

      const checked = run(answered.state, [
        { type: 'readAnswered', requestId: 3, snapshot: afterD4 },
        { type: 'retryPressed' },
      ]);
      expect(boardAlert(checked.state)).toEqual(movedOn);
      expect(statusLine(checked.state)).toBe('Black to move.');
      expect(sendsOf(checked.effects)).toHaveLength(0);
    });

    it('offers no Try again when a read already ended the Game before the send fails', () => {
      const { state, effects } = run(sendingWhilePolling(), [
        { type: 'readAnswered', requestId: 1, snapshot: resigned },
        { type: 'moveAnswered', requestId: 2, answer: { kind: 'timedOut' } },
        { type: 'readAnswered', requestId: 3, snapshot: resigned },
        { type: 'retryPressed' },
      ]);
      expect(state.command.kind).toBe('none');
      expect(boardAlert(state)).toEqual(gameChanged);
      expect(statusLine(state)).toBe('Game complete.');
      expect(sendsOf(effects)).toHaveLength(0);
    });
  });

  describe('the status line follows the board after every answer to a send (#146)', () => {
    const live = { ...start, mode: 'live' as const };
    const afterD4: MoveEntryPosition = {
      ...afterE4,
      mode: 'live',
      currentFen: requireFen('rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq d3 0 1'),
      moves: [{ ply: 1, uci: 'd2d4', san: 'd4' }],
    };
    const liveE4 = { ...afterE4, mode: 'live' as const, version: 2 };
    const accepted = {
      ply: 1,
      uci: 'e2e4',
      san: 'e4',
      fenAfter: afterE4.currentFen,
      sideToMove: 'black' as const,
      version: 2,
    };

    it('stops saying the Move is sending when the server answers with a conflict', () => {
      const answered = run(initialBoardState(live), [
        ...playE4,
        {
          type: 'moveAnswered',
          requestId: 1,
          answer: {
            kind: 'conflict',
            position: {
              version: 1,
              currentPly: 1,
              currentFen: afterD4.currentFen,
              sideToMove: 'black',
            },
          },
        },
      ]);
      expect(statusLine(answered.state)).toBe('Black to move.');
      const read = run(answered.state, [
        { type: 'readAnswered', requestId: 2, snapshot: afterD4 },
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 3, snapshot: afterD4 },
      ]);
      expect(statusLine(read.state)).toBe('Black to move.');
    });

    it('stops saying the Move is sending when the server refuses it', () => {
      const answered = run(initialBoardState(live), [
        ...playE4,
        { type: 'moveAnswered', requestId: 1, answer: { kind: 'rejected', illegal: false } },
      ]);
      expect(statusLine(answered.state)).toBe('White to move.');
      const polled = run(answered.state, [
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 2, snapshot: live },
      ]);
      expect(statusLine(polled.state)).toBe('White to move.');
    });

    it('does not say the Move is sending after an accepted answer while its read is out', () => {
      const { state } = run(initialBoardState(live), [
        ...playE4,
        { type: 'moveAnswered', requestId: 1, answer: { kind: 'accepted', move: accepted } },
      ]);
      expect(state.sync.kind).toBe('stale');
      expect(statusLine(state)).toBe('Move accepted: e4.');
    });

    it('says the Game is complete at once when the answer says the clock ran out', () => {
      const { state } = run(initialBoardState(live), [
        ...playE4,
        { type: 'moveAnswered', requestId: 1, answer: { kind: 'flagFall' } },
      ]);
      expect(statusLine(state)).toBe('Time expired. Game complete.');
    });

    it('names the turn of the board the player sees after a plain poll brings a Move', () => {
      const unconfirmed = run(initialBoardState(live), [
        ...playE4,
        { type: 'moveAnswered', requestId: 1, answer: { kind: 'unreachable' } },
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 2, snapshot: { ...live, version: 1 } },
      ]).state;
      expect(statusLine(unconfirmed)).toBe('White to move.');
      const { state } = run(unconfirmed, [
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 3, snapshot: liveE4 },
      ]);
      expect(placement(state)).toBe(e4Board);
      expect(statusLine(state)).toBe('Black to move.');
    });

    it('lets go of the accepted line when a later read brings the opponent reply', () => {
      const accepted2 = run(initialBoardState(live), [
        ...playE4,
        { type: 'moveAnswered', requestId: 1, answer: { kind: 'accepted', move: accepted } },
        { type: 'readAnswered', requestId: 2, snapshot: liveE4 },
      ]).state;
      expect(statusLine(accepted2)).toBe('Move accepted: e4. Black to move.');
      const { state } = run(accepted2, [
        { type: 'reconcileWanted', background: true },
        {
          type: 'readAnswered',
          requestId: 3,
          snapshot: { ...afterE5, mode: 'live', version: 3 },
        },
      ]);
      expect(statusLine(state)).toBe('White to move.');
    });

    it('does not bring back a check line when a refusal ends a retry before the check lands', () => {
      const refused = run(initialBoardState(live), [
        ...playE4,
        { type: 'moveAnswered', requestId: 1, answer: { kind: 'timedOut' } },
        { type: 'retryPressed' },
        { type: 'moveAnswered', requestId: 3, answer: { kind: 'rejected', illegal: false } },
      ]).state;
      expect(statusLine(refused)).toBe('White to move.');
      const { state } = run(refused, [{ type: 'readAnswered', requestId: 2, snapshot: live }]);
      expect(statusLine(state)).toBe('White to move.');
    });

    it('keeps the failed refresh line, as the banner does, when a refusal ends a retry', () => {
      const failedCheck = run(initialBoardState(live), [
        ...playE4,
        { type: 'moveAnswered', requestId: 1, answer: { kind: 'timedOut' } },
        { type: 'retryPressed' },
        { type: 'readAnswered', requestId: 2, snapshot: null },
      ]).state;
      const refused = run(failedCheck, [
        { type: 'moveAnswered', requestId: 3, answer: { kind: 'rejected', illegal: false } },
      ]).state;
      expect(refused.command.kind).toBe('none');
      expect(statusLine(refused)).toBe(
        'Your Move got no answer, and the Game could not be refreshed.',
      );
      expect(boardAlert(refused)?.text).toContain(statusLine(refused));
    });
  });

  describe('the Undo and selection lines follow the board they describe (#148)', () => {
    const pickE2: BoardEvent = { type: 'squareTapped', square: 'e2', commandId: 'c1' };
    const promoting: MoveEntryPosition = {
      ...start,
      currentFen: requireFen('k7/4P3/8/8/8/8/8/K7 w - - 0 1'),
    };
    const resigned: MoveEntryPosition = {
      ...start,
      version: 1,
      state: 'completed',
      result: 'black_win',
    };
    const stagedDuringRead = (): BoardState =>
      run(initialBoardState(start), [{ type: 'reconcileWanted', background: true }, ...playE4])
        .state;

    it('says the Game is complete after Undo when a read ended it during the Undo window', () => {
      const { state } = run(stagedDuringRead(), [
        { type: 'readAnswered', requestId: 1, snapshot: resigned },
        { type: 'undoPressed' },
      ]);
      expect(statusLine(state)).toBe('e4 taken back. Game complete.');
    });

    it('drops the Undo lead when a read brings another Move after Undo', () => {
      const { state } = run(initialBoardState(start), [
        ...playE4,
        { type: 'undoPressed' },
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 1, snapshot: afterE4 },
      ]);
      expect(statusLine(state)).toBe('Black to move.');
    });

    it('says whose turn it is after Undo', () => {
      const { state } = run(initialBoardState(start), [...playE4, { type: 'undoPressed' }]);
      expect(statusLine(state)).toBe('e4 taken back. White to move.');
    });

    it('drops "selected" when a read that moves the board clears the selection', () => {
      const picked = run(initialBoardState(start), [pickE2]).state;
      expect(statusLine(picked)).toBe('e2 selected. 2 legal moves.');
      const { state } = run(picked, [
        { type: 'refreshRequested' },
        { type: 'readAnswered', requestId: 1, snapshot: afterE4 },
      ]);
      expect(state.selection.kind).toBe('none');
      expect(statusLine(state)).toBe('Black to move.');
    });

    it('drops "selected" when a read that only moves the version clears the selection', () => {
      const { state } = run(initialBoardState(start), [
        pickE2,
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 1, snapshot: { ...start, version: 1 } },
      ]);
      expect(state.selection.kind).toBe('none');
      expect(statusLine(state)).toBe('White to move.');
    });

    it('keeps "selected" while a read leaves the selection alone', () => {
      const { state } = run(initialBoardState(start), [
        pickE2,
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 1, snapshot: start },
      ]);
      expect(state.selection.kind).toBe('piece');
      expect(statusLine(state)).toBe('e2 selected. 2 legal moves.');
    });

    it('drops the promotion prompt when a read clears the selection', () => {
      const asking = run(initialBoardState(promoting), [
        { type: 'squareTapped', square: 'e7', commandId: 'c1' },
        { type: 'squareTapped', square: 'e8', commandId: 'c1' },
      ]).state;
      expect(statusLine(asking)).toBe('Choose the piece your pawn becomes.');
      const { state } = run(asking, [
        { type: 'refreshRequested' },
        { type: 'readAnswered', requestId: 1, snapshot: { ...promoting, version: 1 } },
      ]);
      expect(state.selection.kind).toBe('none');
      expect(statusLine(state)).toBe('White to move.');
    });

    it('drops "has no legal move" when a read brings another Move', () => {
      const tapped = run(initialBoardState(start), [
        { type: 'squareTapped', square: 'a1', commandId: 'c1' },
      ]).state;
      expect(statusLine(tapped)).toContain('The piece on a1 has no legal move.');
      const { state } = run(tapped, [
        { type: 'refreshRequested' },
        { type: 'readAnswered', requestId: 1, snapshot: afterE4 },
      ]);
      expect(statusLine(state)).toBe('Black to move.');
    });
  });

  describe('a failed-read line ends with the failed read, not with the answer that copied it (#146)', () => {
    const live = { ...start, mode: 'live' as const };
    const liveE4: MoveEntryPosition = { ...afterE4, mode: 'live' };
    const d4: MoveEntryPosition = {
      ...afterE4,
      currentFen: requireFen('rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq d3 0 1'),
      moves: [{ ply: 1, uci: 'd2d4', san: 'd4' }],
    };
    const liveD4: MoveEntryPosition = { ...d4, mode: 'live' };
    const liveResigned: MoveEntryPosition = {
      ...live,
      version: 1,
      state: 'completed',
      result: 'black_win',
    };
    const conflictAt = (position: MoveEntryPosition): MoveAnswer => ({
      kind: 'conflict',
      position: {
        version: position.version,
        currentPly: position.currentPly,
        currentFen: position.currentFen,
        sideToMove: position.sideToMove,
      },
    });
    const accepted = {
      ply: 1,
      uci: 'e2e4',
      san: 'e4',
      fenAfter: afterE4.currentFen,
      sideToMove: 'black' as const,
      version: 1,
    };

    it('says Black to move once a conflict read lands after a failed check and Try again', () => {
      const failedCheck = run(initialBoardState(start), [
        ...playE4,
        { type: 'undoWindowEnded', clientCommandId: 'c1' },
        { type: 'moveAnswered', requestId: 1, answer: { kind: 'timedOut' } },
        { type: 'readAnswered', requestId: 2, snapshot: null },
        { type: 'retryPressed' },
      ]).state;
      expect(statusLine(failedCheck)).toBe('Sending e2 to e4.');
      const { state } = run(failedCheck, [
        { type: 'moveAnswered', requestId: 3, answer: conflictAt(d4) },
        { type: 'readAnswered', requestId: 4, snapshot: d4 },
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 5, snapshot: d4 },
      ]);
      expect(state.sync).toEqual({ kind: 'fresh', reading: null });
      expect(state.command.kind).toBe('none');
      expect(statusLine(state)).toBe('Black to move.');
    });

    /** Polls three times while every read fails, and returns the line and banner after each step. */
    function pollWhileFailing(from: BoardState): {
      lines: string[];
      alerts: (string | undefined)[];
    } {
      const lines = [statusLine(from)];
      const alerts = [boardAlert(from)?.text];
      let state = from;
      for (let poll = 0; poll < 3; poll++) {
        state = run(state, [{ type: 'reconcileWanted', background: true }]).state;
        lines.push(statusLine(state));
        alerts.push(boardAlert(state)?.text);
        if (state.sync.kind === 'failed' || state.sync.reading === null) throw new Error('no read');
        state = run(state, [
          { type: 'readAnswered', requestId: state.sync.reading, snapshot: null },
        ]).state;
        lines.push(statusLine(state));
        alerts.push(boardAlert(state)?.text);
      }
      return { lines, alerts };
    }

    it('keeps one failed-read line while polls fail, the way the banner does', () => {
      const failed = run(initialBoardState(live), [
        ...playE4,
        { type: 'undoWindowEnded', clientCommandId: 'c1' },
        { type: 'moveAnswered', requestId: 1, answer: { kind: 'accepted', move: accepted } },
        { type: 'readAnswered', requestId: 2, snapshot: null },
      ]).state;
      const { lines, alerts } = pollWhileFailing(failed);
      expect(new Set(lines)).toEqual(
        new Set(['Move accepted: e4. Refresh the Game before moving again.']),
      );
      expect(new Set(alerts)).toEqual(
        new Set(['The Move was saved, but the full Game could not be refreshed.']),
      );
    });

    it('keeps the no-answer failed-read line while polls fail', () => {
      const failed = run(initialBoardState(live), [
        ...playE4,
        { type: 'undoWindowEnded', clientCommandId: 'c1' },
        { type: 'moveAnswered', requestId: 1, answer: { kind: 'timedOut' } },
        { type: 'readAnswered', requestId: 2, snapshot: null },
      ]).state;
      const { lines } = pollWhileFailing(failed);
      expect(new Set(lines)).toEqual(
        new Set(['Your Move got no answer, and the Game could not be refreshed.']),
      );
    });

    /** Answers the read that is out, or starts one first, until the board is fresh. */
    function landReads(from: BoardState, snapshot: MoveEntryPosition): BoardState {
      let state = from;
      for (
        let step = 0;
        step < 4 && (state.sync.kind !== 'fresh' || state.sync.reading !== null);
        step++
      ) {
        if (state.sync.kind === 'failed' || state.sync.reading === null) {
          state = run(state, [{ type: 'reconcileWanted', background: false }]).state;
        }
        const { sync } = state;
        if (sync.kind === 'failed' || sync.reading === null) throw new Error('no read is out');
        state = run(state, [{ type: 'readAnswered', requestId: sync.reading, snapshot }]).state;
      }
      return state;
    }

    it.each<[string, MoveAnswer, MoveEntryPosition]>([
      ['accepted', { kind: 'accepted', move: accepted }, liveE4],
      ['flagFall', { kind: 'flagFall' }, liveResigned],
      ['taken', { kind: 'taken' }, liveE4],
      ['conflict', conflictAt(liveD4), liveD4],
      ['rejected', { kind: 'rejected', illegal: false }, live],
      ['unreachable', { kind: 'unreachable' }, live],
      ['timedOut', { kind: 'timedOut' }, live],
    ])(
      'never keeps a failed-read line on a fresh board after a %s answer to the retry',
      (_name, answer, server) => {
        const failedCheck = run(initialBoardState(live), [
          ...playE4,
          { type: 'moveAnswered', requestId: 1, answer: { kind: 'timedOut' } },
          { type: 'readAnswered', requestId: 2, snapshot: null },
          { type: 'retryPressed' },
        ]).state;
        expect(boardAlert(failedCheck)?.text).toContain('could not be refreshed');
        const answered = run(failedCheck, [{ type: 'moveAnswered', requestId: 3, answer }]).state;
        const landed = landReads(answered, server);
        expect(landed.sync.kind).toBe('fresh');
        expect(statusLine(landed)).not.toMatch(/could not be refreshed|Refresh the Game/);
        expect(boardAlert(landed)?.text ?? '').not.toContain('could not be refreshed');
      },
    );
  });

  describe('a hint to the player ends with the Game (#150)', () => {
    const resigned: MoveEntryPosition = {
      ...start,
      version: 1,
      state: 'completed',
      result: 'black_win',
    };
    const polled = (state: BoardState, snapshot: MoveEntryPosition): BoardState =>
      run(state, [
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 1, snapshot },
      ]).state;

    it('stops telling the player to choose a piece when a read ends the Game', () => {
      const tapped = run(initialBoardState(start), [
        { type: 'squareTapped', square: 'e3', commandId: 'c1' },
      ]).state;
      expect(statusLine(tapped)).toBe('Choose one of your pieces.');
      expect(statusLine(polled(tapped, { ...start, version: 1 }))).toBe(
        'Choose one of your pieces.',
      );
      expect(statusLine(polled(tapped, resigned))).toBe('Game complete.');
    });

    it('stops telling the player to choose a piece when a read hands the turn to the opponent', () => {
      const tapped = run(initialBoardState(start), [
        { type: 'squareTapped', square: 'e3', commandId: 'c1' },
      ]).state;
      const afterD4: MoveEntryPosition = {
        ...afterE4,
        currentFen: requireFen('rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq d3 0 1'),
        moves: [{ ply: 1, uci: 'd2d4', san: 'd4' }],
      };
      expect(statusLine(polled(tapped, afterD4))).toBe('Black to move.');
    });

    it('does not bring the hint back when a later read gives the turn back (#151)', () => {
      const tapped = run(initialBoardState(start), [
        { type: 'squareTapped', square: 'e3', commandId: 'c1' },
      ]).state;
      const afterD4: MoveEntryPosition = {
        ...afterE4,
        currentFen: requireFen('rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq d3 0 1'),
        moves: [{ ply: 1, uci: 'd2d4', san: 'd4' }],
      };
      const afterD5: MoveEntryPosition = {
        ...afterD4,
        currentFen: requireFen('rnbqkbnr/ppp1pppp/8/3p4/3P4/8/PPP1PPPP/RNBQKBNR w KQkq d6 0 2'),
        currentPly: 2,
        sideToMove: 'white',
        version: 2,
        moves: [...afterD4.moves, { ply: 2, uci: 'd7d5', san: 'd5' }],
      };
      const theirTurn = polled(tapped, afterD4);
      expect(statusLine(theirTurn)).toBe('Black to move.');
      const backToMe = run(theirTurn, [
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 2, snapshot: afterD5 },
      ]).state;
      expect(statusLine(backToMe)).toBe('White to move.');
    });

    it('drops the hint when one read brings a whole round of Moves (#153)', () => {
      const tapped = run(initialBoardState(start), [
        { type: 'squareTapped', square: 'e3', commandId: 'c1' },
      ]).state;
      expect(statusLine(polled(tapped, afterE5))).toBe('White to move.');
    });

    it('announces the end of a Game that ends on a read before anything else was said (#153)', () => {
      const opened = initialBoardState(start);
      expect(statusLine(opened)).toBe('');
      expect(statusLine(polled(opened, { ...start, version: 1 }))).toBe('');
      expect(statusLine(polled(opened, resigned))).toBe('Game complete.');
      const { state } = run(opened, [
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 1, snapshot: null },
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 2, snapshot: resigned },
      ]);
      expect(statusLine(state)).toBe('Game complete.');
    });

    it('says nothing on a Game that was already over when the page opened', () => {
      expect(statusLine(polled(initialBoardState(resigned), resigned))).toBe('');
    });

    it('keeps the Sending line while the banner reports a failed read (#153)', () => {
      const { state } = run(initialBoardState({ ...start, mode: 'live' }), [
        { type: 'reconcileWanted', background: true },
        ...playE4,
        { type: 'readAnswered', requestId: 1, snapshot: null },
      ]);
      expect(state.command.kind).toBe('sending');
      expect(boardAlert(state)?.text).toBe('Could not sync the Game. Refresh before moving.');
      expect(statusLine(state)).toBe('Sending e2 to e4.');
    });

    it('stops saying the selection was cleared when a read ends the Game', () => {
      const cleared = run(initialBoardState(start), [
        { type: 'squareTapped', square: 'e2', commandId: 'c1' },
        { type: 'squareTapped', square: 'e2', commandId: 'c1' },
      ]).state;
      expect(statusLine(cleared)).toBe('Selection cleared.');
      expect(statusLine(polled(cleared, resigned))).toBe('Game complete.');
    });
  });

  describe('an event or focus that arrives while a read is out (#137)', () => {
    const polling = (): BoardState =>
      run(initialBoardState(start), [{ type: 'reconcileWanted', background: true }]).state;
    const readsOf = (effects: readonly BoardEffect[]) =>
      effects.filter((effect) => effect.kind === 'readGame');

    it('reads once more after the read that left before the event, so the board ends at the new version', () => {
      const event = run(polling(), [{ type: 'reconcileWanted', background: true }]);
      expect(event.effects).toEqual([]);

      const old = run(event.state, [{ type: 'readAnswered', requestId: 1, snapshot: start }]);
      expect(readsOf(old.effects)).toEqual([{ kind: 'readGame', requestId: 2 }]);
      expect(old.state.sync.kind).toBe('fresh');
      expect(liveBoard(old.state).version).toBe(0);

      const newer = run(old.state, [{ type: 'readAnswered', requestId: 2, snapshot: afterE4 }]);
      expect(newer.state.sync).toEqual({ kind: 'fresh', reading: null });
      expect(liveBoard(newer.state).version).toBe(1);
      expect(placement(newer.state)).toBe(e4Board);
    });

    it('asks for one more read however many events arrive', () => {
      const { state, effects } = run(polling(), [
        { type: 'reconcileWanted', background: true },
        { type: 'reconcileWanted', background: false },
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 1, snapshot: start },
      ]);
      expect(readsOf(effects)).toHaveLength(1);
      const settled = run(state, [{ type: 'readAnswered', requestId: 2, snapshot: start }]);
      expect(readsOf(settled.effects)).toEqual([]);
    });

    it('keeps the board usable while the extra read is out', () => {
      const { state } = run(polling(), [
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 1, snapshot: start },
      ]);
      expect(state.sync.kind).toBe('fresh');
      expect(boardAlert(state)).toBeNull();
    });

    it('reads again after a background read that follows a failed read', () => {
      const failed = run(polling(), [{ type: 'readAnswered', requestId: 1, snapshot: null }]).state;
      const out = run(failed, [{ type: 'reconcileWanted', background: true }]).state;
      expect(out.sync).toMatchObject({ kind: 'stale', reading: 2, background: true });
      const event = run(out, [{ type: 'reconcileWanted', background: true }]);
      expect(event.effects).toEqual([]);
      const landed = run(event.state, [{ type: 'readAnswered', requestId: 2, snapshot: start }]);
      expect(readsOf(landed.effects)).toEqual([{ kind: 'readGame', requestId: 3 }]);
      const newer = run(landed.state, [{ type: 'readAnswered', requestId: 3, snapshot: afterE4 }]);
      expect(liveBoard(newer.state).version).toBe(1);
      expect(newer.state.sync).toEqual({ kind: 'fresh', reading: null });
    });

    it('reads again in the background after a refresh read, without holding the board', () => {
      const { state, effects } = run(initialBoardState(start), [
        { type: 'refreshRequested' },
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 1, snapshot: start },
      ]);
      expect(readsOf(effects)).toEqual([
        { kind: 'readGame', requestId: 1 },
        { kind: 'readGame', requestId: 2 },
      ]);
      expect(state.sync).toEqual({ kind: 'fresh', reading: 2, again: 'none' });
    });

    it('lets a refresh asked after the event still read in the foreground', () => {
      const { state } = run(polling(), [
        { type: 'reconcileWanted', background: true },
        { type: 'refreshRequested' },
        { type: 'readAnswered', requestId: 1, snapshot: start },
      ]);
      expect(state.sync).toMatchObject({ kind: 'stale', reading: 2, background: false });
    });

    it('does not read again when the read that was out fails', () => {
      const { state, effects } = run(polling(), [
        { type: 'reconcileWanted', background: true },
        { type: 'readAnswered', requestId: 1, snapshot: null },
      ]);
      expect(readsOf(effects)).toEqual([]);
      expect(state.sync.kind).toBe('failed');
    });

    it('ignores an event while a Move waits to be sent, as before', () => {
      const staged = run(polling(), playE4).state;
      expect(run(staged, [{ type: 'reconcileWanted', background: true }]).state).toBe(staged);
    });
  });

  it('ignores late answers that bring nothing newer, and timers for other Moves', () => {
    const staged = run(initialBoardState(start), playE4).state;
    expect(run(staged, [{ type: 'readAnswered', requestId: 9, snapshot: start }]).state).toBe(
      staged,
    );
    expect(
      run(staged, [{ type: 'moveAnswered', requestId: 9, answer: { kind: 'unreachable' } }]).state,
    ).toBe(staged);
    expect(run(staged, [{ type: 'undoWindowEnded', clientCommandId: 'other' }]).state).toBe(staged);
  });

  it('slides and sounds a new ply, not a version bump', () => {
    const opened = run(initialBoardState(afterE4), [
      { type: 'reconcileWanted', background: true },
      { type: 'readAnswered', requestId: 1, snapshot: { ...afterE4, version: 2 } },
    ]);
    expect(opened.effects.some((effect) => effect.kind === 'playSound')).toBe(false);
    const arrived = run(opened.state, [
      { type: 'reconcileWanted', background: true },
      { type: 'readAnswered', requestId: 2, snapshot: { ...afterE5, version: 3 } },
    ]);
    expect(arrived.effects).toContainEqual({ kind: 'playSound', san: 'e5' });
  });
});
