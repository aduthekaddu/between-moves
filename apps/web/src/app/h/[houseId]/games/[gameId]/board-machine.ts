import type { ChessMoveProposal, ChessSquare, SideToMove } from '@between-moves/domain';
import { parseFenPieces, type Fen } from './board-model';
import type { BoardSlide, PromotionPiece } from './chess-board';
import { legalMoves, proposalOutcome, type LegalMoves } from './legal-moves';
import type { MoveAnswer, MoveEntryPosition } from './move-entry-wire';

/** A correspondence Move waits this long before it is sent, so a slip can be taken back. */
export const UNDO_WINDOW_MS = 5_000;

const COULD_NOT_SYNC = 'Could not sync the Game. Refresh before moving.';
const NOT_SAVED = "Something went wrong. Your last change wasn't saved — try again.";
const NOT_CONFIRMED = 'Something went wrong. Your last change could not be confirmed — try again.';
const MOVED_ON = "That position moved on. Here's the latest board.";
const GAME_CHANGED = "That Game changed. Here's the latest board.";
const CHECKING = 'Your Move got no answer. Checking the Game.';

export interface SubmitCommand {
  readonly proposal: ChessMoveProposal;
  readonly expectedPly: number;
  readonly clientCommandId: string;
}

export type Selection =
  | { readonly kind: 'none' }
  | { readonly kind: 'piece'; readonly from: ChessSquare }
  | { readonly kind: 'promotion'; readonly from: ChessSquare; readonly to: ChessSquare };

/** A board the server reported, with the version and ply it belongs to. */
export interface KnownBoard {
  readonly version: number;
  readonly ply: number;
  readonly fen: Fen;
  readonly sideToMove: SideToMove;
  /** The Move that led here, as its from and to squares. */
  readonly lastMove: string | null;
}

export type Command =
  | { readonly kind: 'none' }
  | { readonly kind: 'staged'; readonly command: SubmitCommand; readonly san: string }
  | { readonly kind: 'sending'; readonly command: SubmitCommand; readonly requestId: number }
  /** The send got no answer the player can use; Try again sends the same command. */
  | {
      readonly kind: 'retryable';
      readonly command: SubmitCommand;
      readonly outcome: Unsent;
    };

/**
 * What the player can know about a Move that got no answer. The server may hold it until a read
 * that started after the failure shows it missing, so `unknown` waits for a read with a request
 * id from `readsFrom` on.
 */
export type Unsent =
  { readonly kind: 'unknown'; readonly readsFrom: number } | { readonly kind: 'absent' };

/**
 * What the status line says. `quiet` is a page that has said nothing yet, which `transition` ends
 * with the Game. `text` is a fixed line. `hint` is a line about a gesture, which `transition` drops
 * when the Game ends or the board reaches another ply. `turn` is a lead
 * sentence, maybe empty, and then whose turn it is on the newest board this client knows
 * (`liveBoard`, not a board the player reviews), which `statusLine` reads when the line is drawn, so
 * a later read cannot leave the turn behind. `selection` says what the player picked, which `statusLine`
 * reads from `selection`, so the line ends when the selection does. A read of the Game that failed
 * is not stored here: `statusLine` reads it from `sync`, so it ends when that failure does.
 */
export type Status =
  | { readonly kind: 'quiet' }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'hint'; readonly text: string }
  | { readonly kind: 'turn'; readonly lead: string }
  | { readonly kind: 'selection' };

const say = (text: string): Status => ({ kind: 'text', text });
const hint = (text: string): Status => ({ kind: 'hint', text });
const leading = (lead: string): Status => ({ kind: 'turn', lead });
const turnOnly: Status = leading('');
const selecting: Status = { kind: 'selection' };

/**
 * What to tell the player once the read after a Move answer settles. `taken` is a 2xx the client
 * could not read, so it does not know whether the Move was saved or the flag fell. `unanswered`
 * is a send with no answer by its deadline; the read shows whether `command` landed.
 */
type Settle =
  | { readonly kind: 'accepted'; readonly san: string }
  | { readonly kind: 'flag' }
  | { readonly kind: 'taken' }
  | { readonly kind: 'unanswered'; readonly command: SubmitCommand };

/** A send with no answer is settled once the snapshot holds its Move. */
function settledBy(settle: Settle, snapshot: MoveEntryPosition): Settle {
  if (settle.kind !== 'unanswered') return settle;
  const held = heldMove(snapshot, settle.command);
  return held === undefined ? settle : { kind: 'accepted', san: held.san };
}

/** The message and alert when the read after a Move answer fails, from the board it leaves. */
function notRefreshed(
  unsettled: Settle,
  snapshot: MoveEntryPosition,
): { readonly message: string; readonly alert: string } {
  const settle = settledBy(unsettled, snapshot);
  switch (settle.kind) {
    case 'accepted':
      return {
        message: `Move accepted: ${settle.san}. Refresh the Game before moving again.`,
        alert: 'The Move was saved, but the full Game could not be refreshed.',
      };
    case 'flag':
      return {
        message: 'Time expired. Refresh the Game.',
        alert: 'The Game completed, but the board could not be refreshed.',
      };
    case 'taken':
      return {
        message: 'Your Move reached the server. Refresh the Game before moving again.',
        alert: 'Your Move reached the server, but the Game could not be refreshed.',
      };
    case 'unanswered':
      return {
        message: 'Your Move got no answer, and the Game could not be refreshed.',
        alert: 'Your Move got no answer, and the Game could not be refreshed.',
      };
  }
}

function settledStatus(unsettled: Settle, landed: BoardState): Status {
  const settle = settledBy(unsettled, landed.snapshot);
  switch (settle.kind) {
    case 'accepted':
      return leading(`Move accepted: ${settle.san}.`);
    case 'flag':
      return say('Time expired. Game complete.');
    case 'taken':
      return leading('Your Move reached the server.');
    case 'unanswered': {
      const { command } = landed;
      if (command.kind !== 'retryable') return turnOnly;
      return leading(
        command.outcome.kind === 'absent'
          ? 'Your Move was not saved.'
          : 'Your Move could not be confirmed.',
      );
    }
  }
}

/**
 * One more read of the Game wanted after the read that is out, because that read left before
 * whatever prompted the ask. `background` is for a poll, focus or realtime event: the board stays
 * usable. `foreground` is for a refresh the player asked for: the board waits for it.
 */
export type Again = 'none' | 'background' | 'foreground';

/**
 * Whether the snapshot can be trusted. `reading` is the one current read of the Game; an answer to
 * an earlier read still applies when it is newer than the snapshot. `ahead` is a board from a Move
 * answer that the snapshot does not have yet; only a read that lands at its version or later
 * clears it, so a fresh board never has one. `again` is the one more read wanted after this one.
 */
export type Sync =
  | { readonly kind: 'fresh'; readonly reading: null }
  | {
      readonly kind: 'fresh';
      readonly reading: number;
      readonly again: Exclude<Again, 'foreground'>;
    }
  | {
      readonly kind: 'stale';
      readonly reading: number;
      readonly background: boolean;
      readonly settle: Settle | null;
      readonly ahead: KnownBoard | null;
      readonly again: Again;
    }
  /** `settle` stays from the read that failed, so the read that repairs it can still say it. */
  | { readonly kind: 'failed'; readonly settle: Settle | null; readonly ahead: KnownBoard | null };

export interface BoardState {
  readonly live: boolean;
  readonly startedActive: boolean;
  /** The newest full Game snapshot. */
  readonly snapshot: MoveEntryPosition;
  readonly sync: Sync;
  readonly command: Command;
  readonly nextRequestId: number;
  readonly selection: Selection;
  readonly reviewPly: number | null;
  readonly slide: BoardSlide | null;
  /** The ply of the player's own Move that already slid, so its arrival does not slide again. */
  readonly ownSlidePly: number | null;
  readonly status: Status;
  /** What the server said to the last Move, until the player starts another. `boardAlert` adds the rest. */
  readonly notice: string;
  readonly offlineBannerDismissed: boolean;
}

export interface Environment {
  readonly online: boolean;
  readonly visible: boolean;
  /** Live play needs a viewport at least 768 px wide. */
  readonly wideEnough: boolean;
}

export type BoardEvent =
  | { readonly type: 'squareTapped'; readonly square: ChessSquare; readonly commandId: string }
  | { readonly type: 'dragStarted'; readonly square: ChessSquare }
  | {
      readonly type: 'pieceDropped';
      readonly from: ChessSquare;
      readonly to: ChessSquare | null;
      readonly commandId: string;
    }
  | { readonly type: 'promotionChosen'; readonly piece: PromotionPiece; readonly commandId: string }
  | { readonly type: 'promotionCancelled' }
  | { readonly type: 'undoPressed' }
  | { readonly type: 'undoWindowEnded'; readonly clientCommandId: string }
  | { readonly type: 'pageHidden' }
  | { readonly type: 'retryPressed' }
  /** Refresh board, or a draw or resign command settled. Follows a read already out. */
  | { readonly type: 'refreshRequested' }
  /** Focus, a poll, or a realtime event. */
  | { readonly type: 'reconcileWanted'; readonly background: boolean }
  /** `snapshot` is null when the read failed or its body was not a Game this board can use. */
  | {
      readonly type: 'readAnswered';
      readonly requestId: number;
      readonly snapshot: MoveEntryPosition | null;
    }
  | { readonly type: 'moveAnswered'; readonly requestId: number; readonly answer: MoveAnswer }
  | { readonly type: 'reviewShown'; readonly ply: number | null }
  | { readonly type: 'reviewStepped'; readonly step: 'previous' | 'next' }
  | { readonly type: 'offlineBannerDismissed' };

export type BoardEffect =
  | { readonly kind: 'readGame'; readonly requestId: number }
  | {
      readonly kind: 'sendMove';
      readonly requestId: number;
      readonly command: SubmitCommand;
      readonly keepalive: boolean;
    }
  | { readonly kind: 'startUndoTimer'; readonly clientCommandId: string }
  | { readonly kind: 'playSound'; readonly san: string };

type Step = readonly [BoardState, readonly BoardEffect[]];

const noSelection: Selection = { kind: 'none' };
const noCommand: Command = { kind: 'none' };
const noSquares: ReadonlySet<ChessSquare> = new Set();

export function initialBoardState(initial: MoveEntryPosition): BoardState {
  return {
    live: initial.mode === 'live',
    startedActive: initial.state === 'active',
    snapshot: initial,
    sync: { kind: 'fresh', reading: null },
    command: noCommand,
    nextRequestId: 1,
    selection: noSelection,
    reviewPly: null,
    slide: null,
    ownSlidePly: null,
    status: { kind: 'quiet' },
    notice: '',
    offlineBannerDismissed: false,
  };
}

export interface BoardAlert {
  readonly text: string;
  /** Try again sends the retryable command. */
  readonly retry: boolean;
  /** Refresh board reads the Game after a failed read. */
  readonly refresh: boolean;
}

/**
 * The failed read the banner and the status line both report, or null. A background read of a fresh
 * board stays fresh, so a stale background read follows a failed one. The failure stays until that
 * read lands, so a poll that fails again does not announce it again.
 */
function unsyncedRead(sync: Sync): Extract<Sync, { kind: 'failed' | 'stale' }> | null {
  return sync.kind === 'failed' || (sync.kind === 'stale' && sync.background) ? sync : null;
}

/** The banner, from the state it describes, so it lasts exactly as long as that state does. */
export function boardAlert(state: BoardState): BoardAlert | null {
  const { notice, command, sync } = state;
  const retry = command.kind === 'retryable';
  const unsynced = unsyncedRead(sync);
  // After a send with no answer, only the read says whether the Move was saved.
  const unanswered = sync.kind !== 'fresh' && sync.settle?.kind === 'unanswered';
  const lines = [
    notice,
    command.kind !== 'retryable' || unanswered
      ? ''
      : command.outcome.kind === 'absent'
        ? NOT_SAVED
        : NOT_CONFIRMED,
    unsynced === null
      ? ''
      : unsynced.settle === null
        ? COULD_NOT_SYNC
        : notRefreshed(unsynced.settle, state.snapshot).alert,
  ].filter((line) => line !== '');
  return lines.length === 0 ? null : { text: lines.join(' '), retry, refresh: unsynced !== null };
}

export function turnLabel(side: SideToMove): string {
  return side === 'white' ? 'White to move' : 'Black to move';
}

/** The status line, from the state it describes, so it lasts exactly as long as that state does. */
export function statusLine(state: BoardState): string {
  const { command, status, sync } = state;
  // A Move on its way comes before a failed read: the banner is an alert, so it says that itself.
  if (command.kind === 'sending') {
    return `Sending ${command.command.proposal.from} to ${command.command.proposal.to}.`;
  }
  // The banner reports a failed read for as long as it lasts, and so does the line.
  const unsynced = unsyncedRead(sync);
  if (unsynced) {
    return unsynced.settle === null
      ? COULD_NOT_SYNC
      : notRefreshed(unsynced.settle, state.snapshot).message;
  }
  if (status.kind === 'quiet') return '';
  if (status.kind === 'text') return status.text;
  if (status.kind === 'hint') return status.text;
  const { selection } = state;
  if (status.kind === 'selection' && selection.kind !== 'none') {
    if (selection.kind === 'promotion') return 'Choose the piece your pawn becomes.';
    const count = legalMoves(liveBoard(state).fen).get(selection.from)?.size ?? 0;
    return `${selection.from} selected. ${count === 1 ? '1 legal move' : `${count} legal moves`}.`;
  }
  const lead = status.kind === 'turn' ? status.lead : '';
  const turn =
    state.snapshot.state === 'completed'
      ? 'Game complete.'
      : `${turnLabel(liveBoard(state).sideToMove)}.`;
  return lead === '' ? turn : `${lead} ${turn}`;
}

function aheadOf(sync: Sync): KnownBoard | null {
  return sync.kind === 'fresh' ? null : sync.ahead;
}

function againOf(sync: Sync): Again {
  return sync.kind === 'failed' || sync.reading === null ? 'none' : sync.again;
}

/** The newest board this client knows: a Move answer's board, or the snapshot's. */
export function liveBoard(state: BoardState): KnownBoard {
  const ahead = aheadOf(state.sync);
  if (ahead !== null) return ahead;
  const { snapshot } = state;
  return {
    version: snapshot.version,
    ply: snapshot.currentPly,
    fen: snapshot.currentFen,
    sideToMove: snapshot.sideToMove,
    lastMove: snapshot.moves.at(-1)?.uci.slice(0, 4) ?? null,
  };
}

/** A staged or sending Move, which the board shows until it is answered or taken back. */
export function pendingCommand(state: BoardState): SubmitCommand | null {
  return state.command.kind === 'staged' || state.command.kind === 'sending'
    ? state.command.command
    : null;
}

export function reviewing(state: BoardState, positions: readonly Fen[] | null): boolean {
  return (
    state.reviewPly !== null && positions !== null && state.reviewPly < state.snapshot.moves.length
  );
}

/**
 * The one position the board draws: the reviewed one, else a pending Move on the newest board,
 * else the newest board. `positions` is the replay from `replayPositions`.
 */
export function shownPosition(
  state: BoardState,
  positions: readonly Fen[] | null,
): { readonly fen: Fen; readonly lastMove: string | null } {
  if (positions !== null && reviewing(state, positions)) {
    const ply = state.reviewPly!;
    return {
      fen: positions[ply]!,
      lastMove: ply === 0 ? null : (state.snapshot.moves[ply - 1]?.uci.slice(0, 4) ?? null),
    };
  }
  const live = liveBoard(state);
  const pending = pendingCommand(state);
  if (pending !== null && pending.expectedPly === live.ply) {
    const outcome = proposalOutcome(live.fen, pending.proposal);
    if (outcome !== null) {
      return { fen: outcome.fen, lastMove: `${pending.proposal.from}${pending.proposal.to}` };
    }
  }
  return { fen: live.fen, lastMove: live.lastMove };
}

export function canMove(state: BoardState, env: Pick<Environment, 'online' | 'wideEnough'>) {
  const { snapshot } = state;
  return (
    (!state.live || env.wideEnough) &&
    state.sync.kind === 'fresh' &&
    snapshot.state === 'active' &&
    snapshot.viewerColor === snapshot.sideToMove &&
    state.command.kind !== 'staged' &&
    env.online
  );
}

/** The player's pieces that have a legal Move, when the board takes one. */
export function movableSquares(
  state: BoardState,
  env: Pick<Environment, 'online' | 'wideEnough'>,
  legal: LegalMoves,
): ReadonlySet<ChessSquare> {
  if (!canMove(state, env) || state.command.kind === 'sending') return noSquares;
  const pieces = parseFenPieces(liveBoard(state).fen);
  return new Set(
    [...legal.keys()].filter((square) => pieces[square]?.color === state.snapshot.viewerColor),
  );
}

function pick(state: BoardState, square: ChessSquare): BoardState {
  return { ...state, selection: { kind: 'piece', from: square }, status: selecting };
}

/** Reads the Game. Only for a board with no read out. */
function startRead(state: BoardState, background: boolean): Step {
  const requestId = state.nextRequestId;
  const sync: Sync =
    background && state.sync.kind === 'fresh'
      ? { kind: 'fresh', reading: requestId, again: 'none' }
      : {
          kind: 'stale',
          reading: requestId,
          background,
          settle: state.sync.kind === 'failed' ? state.sync.settle : null,
          ahead: aheadOf(state.sync),
          again: 'none',
        };
  return [{ ...state, nextRequestId: requestId + 1, sync }, [{ kind: 'readGame', requestId }]];
}

/**
 * A poll, focus or realtime event reads the Game. When a read is already out, that read may have
 * left before whatever prompted this one, so it asks for one more read after the answer.
 */
function reconcile(state: BoardState, background: boolean): Step {
  const { sync } = state;
  if (sync.kind === 'failed' || sync.reading === null) return startRead(state, background);
  if (sync.again !== 'none') return [state, []];
  return [{ ...state, sync: { ...sync, again: 'background' } }, []];
}

/** A refresh reads the Game, or joins the read already out and asks for one more after it. */
function refresh(state: BoardState): Step {
  const { sync } = state;
  if (sync.kind === 'failed' || sync.reading === null) return startRead(state, false);
  return [
    {
      ...state,
      sync:
        sync.kind === 'stale'
          ? { ...sync, background: false, again: 'foreground' }
          : {
              kind: 'stale',
              reading: sync.reading,
              background: false,
              settle: null,
              ahead: null,
              again: 'foreground',
            },
    },
    [],
  ];
}

/** After a Move answer the board reads the Game again at once; a read already out becomes earlier. */
function readAfterAnswer(state: BoardState, ahead: KnownBoard | null, settle: Settle | null): Step {
  const kept = ahead !== null && ahead.version > state.snapshot.version ? ahead : null;
  const requestId = state.nextRequestId;
  return [
    {
      ...state,
      nextRequestId: requestId + 1,
      sync: {
        kind: 'stale',
        reading: requestId,
        background: false,
        settle,
        ahead: kept,
        again: 'none',
      },
    },
    [{ kind: 'readGame', requestId }],
  ];
}

function send(
  state: BoardState,
  command: SubmitCommand,
  keepalive: boolean,
  env: Environment,
): Step {
  if (state.command.kind === 'sending' || (state.live && !env.wideEnough)) return [state, []];
  const requestId = state.nextRequestId;
  return [
    {
      ...state,
      nextRequestId: requestId + 1,
      command: { kind: 'sending', command, requestId },
      notice: '',
    },
    [{ kind: 'sendMove', requestId, command, keepalive }],
  ];
}

function commit(
  state: BoardState,
  proposal: ChessMoveProposal,
  via: 'tap' | 'drag' | 'promotion',
  commandId: string,
  env: Environment,
): Step {
  const live = liveBoard(state);
  const command: SubmitCommand = { proposal, expectedPly: live.ply, clientCommandId: commandId };
  const san = proposalOutcome(live.fen, proposal)?.san ?? `${proposal.from}-${proposal.to}`;
  const played: BoardState = {
    ...state,
    selection: noSelection,
    reviewPly: null,
    ownSlidePly: live.ply + 1,
    slide:
      via === 'drag' ? null : { key: `own:${commandId}`, from: proposal.from, to: proposal.to },
  };
  const sound: BoardEffect = { kind: 'playSound', san };
  if (state.live) {
    const [sent, effects] = send(played, command, false, env);
    return [sent, [sound, ...effects]];
  }
  return [
    {
      ...played,
      command: { kind: 'staged', command, san },
      status: say(`You played ${san}. It sends in five seconds unless you press Undo.`),
    },
    [sound, { kind: 'startUndoTimer', clientCommandId: commandId }],
  ];
}

/** A legal destination plays at once; a promotion asks first. Null when `to` is not legal. */
function play(
  state: BoardState,
  from: ChessSquare,
  to: ChessSquare,
  via: 'tap' | 'drag',
  commandId: string,
  env: Environment,
  legal: LegalMoves,
): Step | null {
  const promotes = legal.get(from)?.get(to);
  if (promotes === undefined) return null;
  if (promotes) {
    return [
      {
        ...state,
        selection: { kind: 'promotion', from, to },
        status: selecting,
      },
      [],
    ];
  }
  return commit(state, { from, to }, via, commandId, env);
}

/** A tap or a drag: the board takes it only when it takes a Move. */
function takesGesture(state: BoardState, env: Environment): boolean {
  return canMove(state, env) && state.command.kind !== 'sending';
}

/** Any gesture on the board starts a new Move, so the last Move's notice and retry give way. */
function touched(state: BoardState): BoardState {
  return {
    ...state,
    notice: '',
    command: state.command.kind === 'retryable' ? noCommand : state.command,
  };
}

function tapSquare(
  state: BoardState,
  square: ChessSquare,
  commandId: string,
  env: Environment,
): Step {
  if (!takesGesture(state, env)) return [state, []];
  const legal = legalMoves(liveBoard(state).fen);
  const cleared = touched(state);
  const { selection } = cleared;
  if (selection.kind === 'piece') {
    if (square === selection.from) {
      return [{ ...cleared, selection: noSelection, status: hint('Selection cleared.') }, []];
    }
    const played = play(cleared, selection.from, square, 'tap', commandId, env, legal);
    if (played !== null) return played;
  }
  if (movableSquares(cleared, env, legal).has(square)) return [pick(cleared, square), []];
  const own = parseFenPieces(liveBoard(state).fen)[square]?.color === state.snapshot.viewerColor;
  return [
    {
      ...cleared,
      selection: noSelection,
      status: own
        ? leading(`The piece on ${square} has no legal move.`)
        : hint('Choose one of your pieces.'),
    },
    [],
  ];
}

function releaseStaged(state: BoardState, keepalive: boolean, env: Environment): Step {
  if (state.command.kind !== 'staged') return [state, []];
  return send({ ...state, command: noCommand }, state.command.command, keepalive, env);
}

/** The snapshot's Move that the command proposes, when a read already brought it in. */
function heldMove(snapshot: MoveEntryPosition, command: SubmitCommand) {
  const { from, to, promotion } = command.proposal;
  return snapshot.moves.find(
    (move) => move.ply === command.expectedPly + 1 && move.uci === `${from}${to}${promotion ?? ''}`,
  );
}

function knownVersion(state: BoardState): number {
  return liveBoard(state).version;
}

/** A Move that did not get through can be sent again only while the Game still waits for it. */
function stillOpen(snapshot: MoveEntryPosition, command: SubmitCommand): boolean {
  return snapshot.state === 'active' && snapshot.currentPly <= command.expectedPly;
}

/** What to tell the player when the snapshot no longer takes the unsent Move. */
function closedNotice(snapshot: MoveEntryPosition, command: SubmitCommand): string {
  return snapshot.currentPly > command.expectedPly ? MOVED_ON : GAME_CHANGED;
}

/**
 * A Move that did not get through: Try again while the Game still waits for it, else the notice
 * that it does not. Either way the status line stops saying the Move is sending.
 */
function notSent(state: BoardState, command: SubmitCommand): BoardState {
  const open = stillOpen(state.snapshot, command);
  const next: BoardState = open
    ? {
        ...state,
        command: {
          kind: 'retryable',
          command,
          outcome: { kind: 'unknown', readsFrom: state.nextRequestId },
        },
      }
    : { ...state, notice: closedNotice(state.snapshot, command) };
  return { ...next, status: unsentStatus(next, command) };
}

/**
 * The status line for a Move that got no answer. While a check of the Game is out, it says so;
 * otherwise it says only what the player can know. A check that failed is read from `sync`.
 */
function unsentStatus(state: BoardState, command: SubmitCommand): Status {
  const { sync } = state;
  if (sync.kind !== 'fresh' && sync.settle?.kind === 'unanswered') return say(CHECKING);
  return settledStatus({ kind: 'unanswered', command }, state);
}

/**
 * A read that started after a send failed with no word shows its Move missing, which the settled
 * message then says. An earlier read proves nothing: the server may have taken the Move since.
 */
function unsentSettle(state: BoardState, readId: number): Settle | null {
  const { command } = state;
  return command.kind === 'retryable' &&
    command.outcome.kind === 'unknown' &&
    readId >= command.outcome.readsFrom
    ? { kind: 'unanswered', command: command.command }
    : null;
}

/** A notice that a Move was not saved goes when the snapshot turns out to hold it. */
function noticeAfter(notice: string, settle: Settle, snapshot: MoveEntryPosition): string {
  return settle.kind === 'unanswered' && settledBy(settle, snapshot).kind === 'accepted'
    ? ''
    : notice;
}

function settledState(state: BoardState, settle: Settle, readId: number): BoardState {
  const { command } = state;
  const checked: BoardState =
    settle.kind === 'unanswered' &&
    command.kind === 'retryable' &&
    command.outcome.kind === 'unknown' &&
    readId >= command.outcome.readsFrom
      ? { ...state, command: { ...command, outcome: { kind: 'absent' } } }
      : state;
  return {
    ...checked,
    status: settledStatus(settle, checked),
    notice: noticeAfter(checked.notice, settle, checked.snapshot),
  };
}

/** One version has one list of Moves, so a poll that finds nothing new keeps the list in use. */
function keepSameMoves(shown: MoveEntryPosition, read: MoveEntryPosition): MoveEntryPosition {
  return read.version === shown.version ? { ...read, moves: shown.moves } : read;
}

/**
 * Takes in a newer full snapshot: drops a stale selection, and slides a new arrival. A retry stays
 * until the Game moves on, because only then can the unsaved Move be out of date. When it goes, the
 * player is told why: the Move landed after all, or the Game moved past it.
 */
function applySnapshot(state: BoardState, snapshot: MoveEntryPosition, background: boolean): Step {
  const versionMoved = snapshot.version !== knownVersion(state);
  let next: BoardState = { ...state, snapshot: keepSameMoves(state.snapshot, snapshot) };
  // A lead describes the Move just answered; a snapshot with another ply, or an ended Game, ends it.
  const moved =
    snapshot.currentPly !== state.snapshot.currentPly || snapshot.state !== state.snapshot.state;
  if (moved && next.status.kind === 'turn') next = { ...next, status: turnOnly };
  if (!background || versionMoved) next = { ...next, selection: noSelection };
  if (versionMoved && next.command.kind === 'retryable') {
    const { command } = next.command;
    const held = heldMove(snapshot, command);
    next = { ...next, command: noCommand };
    if (held !== undefined) {
      next = { ...next, status: settledStatus({ kind: 'accepted', san: held.san }, next) };
    } else {
      next = { ...next, notice: closedNotice(snapshot, command) };
      // A check read that is still out writes the status line when it lands.
      const checking = state.sync.kind !== 'fresh' && state.sync.settle !== null;
      if (!checking)
        next = { ...next, status: settledStatus({ kind: 'unanswered', command }, next) };
    }
  }
  const arrived = snapshot.moves.at(-1);
  // Draw offers and resignations move the version too; only a new ply is an arrival.
  if (
    arrived === undefined ||
    arrived.ply <= state.snapshot.currentPly ||
    arrived.ply === state.ownSlidePly
  ) {
    return [next, []];
  }
  return [
    {
      ...next,
      slide: {
        key: `${arrived.ply}:${arrived.uci}`,
        from: arrived.uci.slice(0, 2) as ChessSquare,
        to: arrived.uci.slice(2, 4) as ChessSquare,
        san: arrived.san,
      },
    },
    [{ kind: 'playSound', san: arrived.san }],
  ];
}

function readAnswered(
  state: BoardState,
  requestId: number,
  answer: MoveEntryPosition | null,
): Step {
  const { sync } = state;
  const snapshot = answer !== null && (!state.live || answer.mode === 'live') ? answer : null;
  if (sync.kind === 'failed' || sync.reading !== requestId) {
    if (snapshot === null || snapshot.version <= state.snapshot.version) return [state, []];
    const [applied, effects] = applySnapshot(state, snapshot, true);
    if (applied.sync.kind === 'fresh') return [applied, effects];
    const { ahead } = applied.sync;
    const kept = ahead !== null && ahead.version > snapshot.version ? ahead : null;
    // A failed read left the board waiting for a snapshot; one as new as everything known repairs it.
    // So does one that lands while the poll after the failure is out: that poll is only a background
    // read of a board that is now fresh, so it keeps reading but no longer holds the board back.
    const waiting =
      applied.sync.kind === 'failed' || (applied.sync.kind === 'stale' && applied.sync.background);
    if (waiting && kept === null) {
      const { settle } = applied.sync;
      const { sync: waited } = applied;
      const repaired: BoardState = {
        ...applied,
        sync:
          waited.kind === 'stale'
            ? {
                kind: 'fresh',
                reading: waited.reading,
                again: waited.again === 'background' ? 'background' : 'none',
              }
            : { kind: 'fresh', reading: null },
      };
      if (settle === null) return [repaired, effects];
      return [settledState(repaired, settle, requestId), effects];
    }
    return [{ ...applied, sync: { ...applied.sync, ahead: kept } }, effects];
  }
  const background = sync.kind === 'fresh' || sync.background;
  const settle = sync.kind === 'stale' ? sync.settle : null;
  const ahead = aheadOf(sync);
  if (snapshot === null || (ahead !== null && snapshot.version < ahead.version)) {
    const failed: BoardState = { ...state, sync: { kind: 'failed', settle, ahead: aheadOf(sync) } };
    if (settle === null) return [failed, []];
    return [{ ...failed, notice: noticeAfter(failed.notice, settle, state.snapshot) }, []];
  }

  // An earlier read can already have brought a newer snapshot than this one.
  const [applied, effects] =
    snapshot.version >= state.snapshot.version
      ? applySnapshot(state, snapshot, background)
      : [state, []];
  const landed: BoardState = { ...applied, sync: { kind: 'fresh', reading: null } };
  const again = againOf(sync);
  if (again === 'foreground') {
    const [reading, read] = readAfterAnswer(landed, null, settle);
    return [reading, [...effects, ...read]];
  }
  const unsent = settle ?? unsentSettle(landed, requestId);
  const settled = unsent === null ? landed : settledState(landed, unsent, requestId);
  if (again === 'background') {
    const [reading, read] = startRead(settled, true);
    return [reading, [...effects, ...read]];
  }
  return [settled, effects];
}

function moveAnswered(state: BoardState, requestId: number, answer: MoveAnswer): Step {
  const { command } = state;
  if (command.kind !== 'sending' || command.requestId !== requestId) return [state, []];
  const answered: BoardState = { ...state, command: noCommand, status: turnOnly };
  const ahead = aheadOf(state.sync);
  switch (answer.kind) {
    case 'accepted': {
      const { move } = answer;
      const cleared: BoardState = {
        ...answered,
        selection: noSelection,
        status: say(`Move accepted: ${move.san}.`),
      };
      // A retried command can return its first answer after the Game moved on; keep the newer board.
      if (move.version <= knownVersion(state)) {
        return readAfterAnswer(cleared, ahead, { kind: 'accepted', san: move.san });
      }
      if (state.live) {
        // The live snapshot carries clocks the answer does not, so it waits for the read.
        return readAfterAnswer(
          cleared,
          {
            version: move.version,
            ply: move.ply,
            fen: move.fenAfter,
            sideToMove: move.sideToMove,
            lastMove: move.uci.slice(0, 4),
          },
          { kind: 'accepted', san: move.san },
        );
      }
      const { snapshot } = cleared;
      return readAfterAnswer(
        {
          ...cleared,
          snapshot: {
            ...snapshot,
            currentFen: move.fenAfter,
            currentPly: move.ply,
            sideToMove: move.sideToMove,
            version: move.version,
            moves: [...snapshot.moves, { ply: move.ply, uci: move.uci, san: move.san }],
          },
        },
        ahead,
        { kind: 'accepted', san: move.san },
      );
    }
    case 'flagFall':
      return readAfterAnswer(
        { ...answered, selection: noSelection, status: say('Time expired. Game complete.') },
        ahead,
        { kind: 'flag' },
      );
    case 'taken':
      return readAfterAnswer(
        { ...answered, selection: noSelection, status: say('Your Move reached the server.') },
        ahead,
        { kind: 'taken' },
      );
    case 'conflict': {
      const { position } = answer;
      const conflicted: BoardState = {
        ...answered,
        ownSlidePly: null,
        selection: noSelection,
        notice: position === null ? GAME_CHANGED : MOVED_ON,
      };
      if (position === null || position.version <= knownVersion(state)) {
        return readAfterAnswer(conflicted, ahead, null);
      }
      return readAfterAnswer(
        conflicted,
        {
          version: position.version,
          ply: position.currentPly,
          fen: position.currentFen,
          sideToMove: position.sideToMove,
          lastMove: null,
        },
        null,
      );
    }
    case 'rejected':
      return [
        {
          ...answered,
          selection: noSelection,
          ownSlidePly: null,
          notice: answer.illegal
            ? 'That Move is not legal from the current position. Choose another Move.'
            : NOT_SAVED,
        },
        [],
      ];
    case 'unreachable': {
      const held = heldMove(state.snapshot, command.command);
      if (held !== undefined) {
        const accepted: Settle = { kind: 'accepted', san: held.san };
        return [{ ...answered, status: settledStatus(accepted, answered) }, []];
      }
      return [notSent(answered, command.command), []];
    }
    case 'timedOut': {
      const held = heldMove(state.snapshot, command.command) !== undefined;
      const [checking, effects] = readAfterAnswer(
        held ? answered : notSent(answered, command.command),
        ahead,
        { kind: 'unanswered', command: command.command },
      );
      return [{ ...checking, status: say(CHECKING) }, effects];
    }
  }
}

/** Every board event goes through here, and only here decides whether a late answer applies. */
export function transition(state: BoardState, event: BoardEvent, env: Environment): Step {
  const [next, effects] = step(state, event, env);
  return [endOutdatedLine(state, next), effects];
}

/** The end of a Game is always said. A hint is about one position, so it also ends with that ply. */
function endOutdatedLine(before: BoardState, after: BoardState): BoardState {
  const { status, snapshot } = after;
  if (status.kind !== 'quiet' && status.kind !== 'hint') return after;
  const ended = before.snapshot.state === 'active' && snapshot.state !== 'active';
  const outdated =
    ended || (status.kind === 'hint' && liveBoard(after).ply !== liveBoard(before).ply);
  return outdated ? { ...after, status: turnOnly } : after;
}

function step(state: BoardState, event: BoardEvent, env: Environment): Step {
  switch (event.type) {
    case 'squareTapped':
      return tapSquare(state, event.square, event.commandId, env);
    case 'dragStarted': {
      if (!takesGesture(state, env)) return [state, []];
      const cleared = touched(state);
      const { selection } = cleared;
      if (selection.kind === 'piece' && selection.from === event.square) return [cleared, []];
      return [pick(cleared, event.square), []];
    }
    case 'pieceDropped': {
      if (!takesGesture(state, env)) return [state, []];
      const cleared = touched(state);
      const legal = legalMoves(liveBoard(state).fen);
      if (event.to !== null && event.to !== event.from) {
        const played = play(cleared, event.from, event.to, 'drag', event.commandId, env, legal);
        if (played !== null) return played;
      }
      return [pick(cleared, event.from), []];
    }
    case 'promotionChosen': {
      const { selection } = state;
      if (selection.kind !== 'promotion') return [state, []];
      const proposal = { from: selection.from, to: selection.to, promotion: event.piece };
      return commit(state, proposal, 'promotion', event.commandId, env);
    }
    case 'promotionCancelled': {
      const { selection } = state;
      if (selection.kind !== 'promotion') return [state, []];
      return [pick(state, selection.from), []];
    }
    case 'undoPressed': {
      if (state.command.kind !== 'staged') return [state, []];
      return [
        {
          ...state,
          command: noCommand,
          ownSlidePly: null,
          slide: null,
          status: leading(`${state.command.san} taken back.`),
        },
        [],
      ];
    }
    case 'undoWindowEnded':
      if (
        state.command.kind !== 'staged' ||
        state.command.command.clientCommandId !== event.clientCommandId
      ) {
        return [state, []];
      }
      return releaseStaged(state, false, env);
    case 'pageHidden':
      return releaseStaged(state, true, env);
    case 'retryPressed':
      if (state.command.kind !== 'retryable' || !env.online) return [state, []];
      return send({ ...state, selection: noSelection }, state.command.command, false, env);
    case 'refreshRequested':
      return refresh(state);
    case 'reconcileWanted':
      if (!env.visible || !env.online || pendingCommand(state) !== null) return [state, []];
      return reconcile(state, event.background);
    case 'readAnswered':
      return readAnswered(state, event.requestId, event.snapshot);
    case 'moveAnswered':
      return moveAnswered(state, event.requestId, event.answer);
    case 'reviewShown': {
      const end = state.snapshot.moves.length;
      return [{ ...state, reviewPly: event.ply === end ? null : event.ply }, []];
    }
    case 'reviewStepped': {
      const end = state.snapshot.moves.length;
      const current = state.reviewPly;
      const reviewPly =
        event.step === 'previous'
          ? Math.max(0, (current ?? end) - 1)
          : current === null || current + 1 >= end
            ? null
            : current + 1;
      return [{ ...state, reviewPly }, []];
    }
    case 'offlineBannerDismissed':
      return [{ ...state, offlineBannerDismissed: true }, []];
  }
}
