import type { Viewer } from '../identity';
import type { AuthorizeHouseAction } from '../houses';
import type { AuthorizationContext } from '../shared/authorization-context';
import type { GameCompletionReason, PendingDrawOffer } from './complete';
import type { SideToMove } from './rules-adapter';

export type GamePositionState = 'active' | 'completed';
export type GamePositionResult = 'white_win' | 'black_win' | 'draw' | 'aborted';

export interface GamePositionMember {
  readonly membershipId: string;
  readonly name: string;
}

/**
 * Every finished Game these two Members have played against each other in this House.
 * Wins are counted for this Game's White and Black players, whatever colours they had.
 */
export interface HeadToHead {
  readonly whiteWins: number;
  readonly blackWins: number;
  readonly draws: number;
}

export interface GamePositionMove {
  readonly ply: number;
  readonly uci: string;
  readonly san: string;
}

/** Durable, server-derived state used to seed the Game board. */
export interface GamePosition {
  readonly gameId: string;
  readonly mode: 'correspondence' | 'live';
  readonly state: GamePositionState;
  readonly currentFen: string;
  readonly currentPly: number;
  readonly sideToMove: SideToMove;
  readonly version: number;
  readonly white: GamePositionMember;
  readonly black: GamePositionMember;
  readonly viewerColor: SideToMove | null;
  readonly canMove: boolean;
  readonly moveDueAt: Date | null;
  readonly liveClock?: {
    readonly whiteMs: number;
    readonly blackMs: number;
    readonly turnStartedAt: Date | null;
  };
  readonly result: GamePositionResult | null;
  /** How a completed Game ended; null while it is still being played. */
  readonly resultReason: GameCompletionReason | null;
  readonly inCheck: boolean;
  readonly moves: readonly GamePositionMove[];
  /** [DR-DRAW-02] An unanswered draw offer; the next Move withdraws it. */
  readonly pendingDrawOffer: PendingDrawOffer | null;
  /** An offer at the current ply was declined; the next offer waits for another Move. */
  readonly drawOfferDeclined: boolean;
}

/** What a realtime subscription needs to know about a Game. */
export type GameStatus = Pick<GamePosition, 'mode' | 'state'>;

export interface GamePositionReadRepository {
  readGamePosition(context: AuthorizationContext, gameId: string): Promise<GamePosition | null>;
  readGameStatus(context: AuthorizationContext, gameId: string): Promise<GameStatus | null>;
  readHeadToHead(context: AuthorizationContext, gameId: string): Promise<HeadToHead | null>;
}

export interface ReadGamePositionQuery {
  readonly houseId: string;
  readonly gameId: string;
  readonly viewer: Viewer;
}

export interface ReadGamePositionDependencies<
  Read extends keyof GamePositionReadRepository = 'readGamePosition',
> {
  readonly authorizeHouseAction: AuthorizeHouseAction;
  readonly games: Pick<GamePositionReadRepository, Read>;
}
