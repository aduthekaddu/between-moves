import type { Viewer } from '../identity';
import type { AuthorizeHouseAction } from '../houses/authorization';
import type { AuthorizationContext } from '../shared/authorization-context';
import type { FinishedGameResult } from '../games/complete';
import type { SideToMove } from '../games/rules-adapter';
import type { NightState } from './night';
import type { NightPresenceReader } from './presence';
import type { SignedRealtimePresence } from './realtime-token';

export const RAIL_RECENT_RESULT_LIMIT = 8;

/** A live Game got its second player. It is event 0 of the Game; the first Move is event 1. */
export const GAME_STARTED_TOPIC = 'game.started';
export const GAME_MOVE_ACCEPTED_TOPIC = 'game.move-accepted';
export const GAME_COMPLETED_TOPIC = 'game.completed';
/** [DR-DRAW-02] A draw offer was made or declined; the board itself is unchanged. */
export const GAME_DRAW_OFFER_CHANGED_TOPIC = 'game.draw-offer-changed';

/** Every Game aggregate event delivered to a Game's realtime channel, in one place. */
export const GAME_REALTIME_TOPICS = [
  GAME_STARTED_TOPIC,
  GAME_MOVE_ACCEPTED_TOPIC,
  GAME_COMPLETED_TOPIC,
  GAME_DRAW_OFFER_CHANGED_TOPIC,
] as const;

export type GameRealtimeTopic = (typeof GAME_REALTIME_TOPICS)[number];

export function isGameRealtimeTopic(topic: string): topic is GameRealtimeTopic {
  return (GAME_REALTIME_TOPICS as readonly string[]).includes(topic);
}

export const REALTIME_PUBLISH_TOPICS = [
  ...GAME_REALTIME_TOPICS,
  'night.started',
  'night.ended',
] as const;

export type RealtimePublishTopic = (typeof REALTIME_PUBLISH_TOPICS)[number];

export interface NightRailPlayer {
  readonly membershipId: string;
  readonly name: string;
}

export type NightRailResultValue = FinishedGameResult;

export interface NightRailBoard {
  readonly gameId: string;
  readonly sequence: bigint;
  readonly currentFen: string;
  readonly currentPly: number;
  readonly sideToMove: SideToMove;
  readonly lastSan: string | null;
  readonly white: NightRailPlayer;
  readonly black: NightRailPlayer;
}

export interface NightRailResult {
  readonly gameId: string;
  readonly sequence: bigint;
  readonly result: NightRailResultValue;
  readonly resultReason: string | null;
  readonly completedAt: Date;
  readonly white: NightRailPlayer;
  readonly black: NightRailPlayer;
}

/** Durable rail data combined with ephemeral signed presence. */
export interface NightRailSnapshot {
  readonly houseId: string;
  readonly nightId: string;
  readonly seasonId: string;
  readonly state: NightState;
  readonly scheduledStart: Date;
  readonly scheduledEnd: Date;
  readonly startedAt: Date | null;
  readonly endedAt: Date | null;
  readonly nightSequence: bigint;
  readonly presence: readonly SignedRealtimePresence[];
  readonly presenceCount: number;
  readonly activeBoards: readonly NightRailBoard[];
  readonly recentResults: readonly NightRailResult[];
}

export interface NightRailRepository {
  read(context: AuthorizationContext, nightId: string): Promise<NightRailSnapshot | null>;
}

export interface ReadNightRailRequest {
  readonly houseId: string;
  readonly nightId: string;
  readonly viewer: Viewer;
}

export interface ReadNightRailDependencies {
  readonly authorizeHouseAction: AuthorizeHouseAction;
  readonly clock: { now(): Date };
  readonly presence: NightPresenceReader;
  readonly rails: NightRailRepository;
}

export interface RailRealtimeEvent {
  readonly topic: string;
  readonly aggregateId: string;
  readonly sequence: bigint;
  readonly payload: Readonly<Record<string, unknown>>;
}

export type ApplyRailRealtimeEventResult =
  | { readonly kind: 'applied'; readonly snapshot: NightRailSnapshot }
  | { readonly kind: 'ignored' }
  | { readonly kind: 'gap' };

function isRealtimePublishTopic(topic: string): topic is RealtimePublishTopic {
  return (REALTIME_PUBLISH_TOPICS as readonly string[]).includes(topic);
}

function isSideToMove(value: unknown): value is SideToMove {
  return value === 'white' || value === 'black';
}

function isResult(value: unknown): value is NightRailResultValue {
  return value === 'white_win' || value === 'black_win' || value === 'draw' || value === 'aborted';
}

function boardById(
  snapshot: NightRailSnapshot,
  gameId: string,
): NightRailBoard | NightRailResult | undefined {
  return (
    snapshot.activeBoards.find((board) => board.gameId === gameId) ??
    snapshot.recentResults.find((board) => board.gameId === gameId)
  );
}

function sequenceRelation(current: bigint, incoming: bigint): 'next' | 'stale' | 'gap' {
  if (incoming <= current) return 'stale';
  if (incoming === current + 1n) return 'next';
  return 'gap';
}

function applyMove(
  snapshot: NightRailSnapshot,
  event: RailRealtimeEvent,
): ApplyRailRealtimeEventResult {
  const fenAfter = event.payload.fenAfter;
  const san = event.payload.san;
  const ply = event.payload.ply;
  const sideToMove = event.payload.sideToMove;
  if (
    typeof fenAfter !== 'string' ||
    typeof san !== 'string' ||
    typeof ply !== 'number' ||
    !Number.isInteger(ply) ||
    ply < 1 ||
    !isSideToMove(sideToMove)
  ) {
    return { kind: 'ignored' };
  }

  const existing = boardById(snapshot, event.aggregateId);
  if (existing === undefined) return { kind: 'gap' };
  const relation = sequenceRelation(existing.sequence, event.sequence);
  if (relation === 'stale') return { kind: 'ignored' };
  if (relation === 'gap') return { kind: 'gap' };
  if (!('currentFen' in existing)) return { kind: 'ignored' };

  return {
    kind: 'applied',
    snapshot: {
      ...snapshot,
      activeBoards: snapshot.activeBoards.map((board) =>
        board.gameId === event.aggregateId
          ? {
              ...board,
              sequence: event.sequence,
              currentFen: fenAfter,
              currentPly: ply,
              sideToMove,
              lastSan: san,
            }
          : board,
      ),
    },
  };
}

function applyCompleted(
  snapshot: NightRailSnapshot,
  event: RailRealtimeEvent,
): ApplyRailRealtimeEventResult {
  const result = event.payload.result;
  const completedAtValue = event.payload.completedAt;
  if (!isResult(result) || typeof completedAtValue !== 'string') return { kind: 'ignored' };
  const completedAt = new Date(completedAtValue);
  if (Number.isNaN(completedAt.getTime())) return { kind: 'ignored' };

  const existing = boardById(snapshot, event.aggregateId);
  if (existing === undefined) return { kind: 'gap' };
  const relation = sequenceRelation(existing.sequence, event.sequence);
  if (relation === 'stale') return { kind: 'ignored' };
  if (relation === 'gap') return { kind: 'gap' };

  const completed: NightRailResult = {
    gameId: event.aggregateId,
    sequence: event.sequence,
    result,
    resultReason:
      typeof event.payload.resultReason === 'string' ? event.payload.resultReason : null,
    completedAt,
    white: existing.white,
    black: existing.black,
  };
  return {
    kind: 'applied',
    snapshot: {
      ...snapshot,
      activeBoards: snapshot.activeBoards.filter((board) => board.gameId !== event.aggregateId),
      recentResults: [
        completed,
        ...snapshot.recentResults.filter((board) => board.gameId !== event.aggregateId),
      ].slice(0, RAIL_RECENT_RESULT_LIMIT),
    },
  };
}

function applyNight(
  snapshot: NightRailSnapshot,
  event: RailRealtimeEvent,
  nextState: NightState,
): ApplyRailRealtimeEventResult {
  if (event.aggregateId !== snapshot.nightId) return { kind: 'ignored' };
  const relation = sequenceRelation(snapshot.nightSequence, event.sequence);
  if (relation === 'stale') return { kind: 'ignored' };
  if (relation === 'gap') return { kind: 'gap' };
  const atValue = event.payload.at;
  const at = typeof atValue === 'string' ? new Date(atValue) : null;
  if (at === null || Number.isNaN(at.getTime())) return { kind: 'ignored' };
  return {
    kind: 'applied',
    snapshot: {
      ...snapshot,
      state: nextState,
      nightSequence: event.sequence,
      startedAt:
        nextState === 'live' || nextState === 'ended'
          ? (snapshot.startedAt ?? at)
          : snapshot.startedAt,
      endedAt: nextState === 'ended' ? at : snapshot.endedAt,
    },
  };
}

/**
 * A draw offer shares the Game's event sequence but changes nothing on the rail, so
 * the board only advances its sequence; otherwise the next Move would look like a gap.
 */
function applyDrawOfferChanged(
  snapshot: NightRailSnapshot,
  event: RailRealtimeEvent,
): ApplyRailRealtimeEventResult {
  const existing = boardById(snapshot, event.aggregateId);
  if (existing === undefined) return { kind: 'gap' };
  const relation = sequenceRelation(existing.sequence, event.sequence);
  if (relation === 'stale') return { kind: 'ignored' };
  if (relation === 'gap') return { kind: 'gap' };
  if (!('currentFen' in existing)) return { kind: 'ignored' };
  return {
    kind: 'applied',
    snapshot: {
      ...snapshot,
      activeBoards: snapshot.activeBoards.map((board) =>
        board.gameId === event.aggregateId ? { ...board, sequence: event.sequence } : board,
      ),
    },
  };
}

/** Apply a sequenced realtime event, or signal a gap that needs a durable re-read. */
export function applyRailRealtimeEvent(
  snapshot: NightRailSnapshot,
  event: RailRealtimeEvent,
): ApplyRailRealtimeEventResult {
  if (!isRealtimePublishTopic(event.topic)) return { kind: 'ignored' };
  if (event.topic === GAME_STARTED_TOPIC) {
    return { kind: boardById(snapshot, event.aggregateId) === undefined ? 'gap' : 'ignored' };
  }
  if (event.topic === GAME_MOVE_ACCEPTED_TOPIC) return applyMove(snapshot, event);
  if (event.topic === GAME_COMPLETED_TOPIC) return applyCompleted(snapshot, event);
  if (event.topic === GAME_DRAW_OFFER_CHANGED_TOPIC) return applyDrawOfferChanged(snapshot, event);
  if (event.topic === 'night.started') return applyNight(snapshot, event, 'live');
  return applyNight(snapshot, event, 'ended');
}

export type NightRailReadOrder = 'same-or-newer' | 'older' | 'mixed';

/** A Game leaves the rail only after it finishes and a full list of later results pushes it out. */
function pushedOut(
  game: NightRailBoard | NightRailResult,
  from: NightRailSnapshot,
  to: NightRailSnapshot,
): boolean {
  if (to.recentResults.length < RAIL_RECENT_RESULT_LIMIT) return false;
  return to.recentResults.every((result) =>
    'completedAt' in game
      ? result.completedAt > game.completedAt ||
        (result.completedAt.getTime() === game.completedAt.getTime() && result.gameId > game.gameId)
      : from.recentResults.every((earlier) => earlier.gameId !== result.gameId),
  );
}

/** Whether one rail knows something the other does not. */
function holdsNews(rail: NightRailSnapshot, other: NightRailSnapshot): boolean {
  return (
    rail.nightSequence > other.nightSequence ||
    [...rail.activeBoards, ...rail.recentResults].some((game) => {
      const known = boardById(other, game.gameId);
      return known === undefined ? !pushedOut(game, rail, other) : game.sequence > known.sequence;
    })
  );
}

/**
 * Order a rail read against the rail on screen by the Night sequence, every Game sequence, and the
 * Games only one of them holds. A mixed read is ahead on one part and behind on another, so neither
 * side is whole.
 */
export function compareNightRailReads(
  incoming: NightRailSnapshot,
  current: NightRailSnapshot,
): NightRailReadOrder {
  if (!holdsNews(current, incoming)) return 'same-or-newer';
  return holdsNews(incoming, current) ? 'mixed' : 'older';
}

/** Night aggregate sequence committed with start/end outbox events. */
export function nightSequenceForState(state: NightState): bigint {
  if (state === 'ended') return 2n;
  if (state === 'live') return 1n;
  return 0n;
}

export type RepairRailRealtimeEventResult = {
  readonly snapshot: NightRailSnapshot;
  readonly outcome: 'applied' | 'ignored' | 'repaired';
};

/** Apply the next sequence, or replace the snapshot from a durable read on a gap. */
export async function applyRailRealtimeEventOrRepair(
  snapshot: NightRailSnapshot,
  event: RailRealtimeEvent,
  readFresh: () => Promise<NightRailSnapshot>,
): Promise<RepairRailRealtimeEventResult> {
  const result = applyRailRealtimeEvent(snapshot, event);
  if (result.kind === 'applied') return { snapshot: result.snapshot, outcome: 'applied' };
  if (result.kind === 'ignored') return { snapshot, outcome: 'ignored' };
  return { snapshot: await readFresh(), outcome: 'repaired' };
}
