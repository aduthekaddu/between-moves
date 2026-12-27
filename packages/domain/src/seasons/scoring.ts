import type { FinishedGameResult } from '../games/complete';
import type { Viewer } from '../identity';
import { nightAttendanceSourceKey } from '../nights/attendance';
import type { AuthorizationContext } from '../shared/authorization-context';
import type { AuthorizeHouseAction } from '../houses/authorization';

export const GAME_COMPLETED_SCORING_TOPIC = 'game.completed';
export const PUZZLE_PUBLISHED_SCORING_TOPIC = 'puzzle.published';
export const SEASON_RESULT_RECORDED_TOPIC = 'season.result-recorded';

export type SeasonScoreSourceKind =
  'game_played' | 'game_win' | 'game_draw' | 'night_attendance' | 'puzzle_published';

export type SeasonScoreCapKind = 'games' | 'nights' | 'puzzles';

export interface PointsRecipe {
  readonly completedGame: number;
  readonly win: number;
  readonly draw: number;
  readonly nightAttendance: number;
  readonly publishedPuzzle: number;
  readonly caps: {
    readonly games: number;
    readonly nights: number;
    readonly puzzles: number;
  };
}

export const FIXED_MVP_POINTS_RECIPE: PointsRecipe = {
  completedGame: 1,
  win: 2,
  draw: 1,
  nightAttendance: 1,
  publishedPuzzle: 1,
  caps: { games: 8, nights: 4, puzzles: 2 },
};

const awardRules = {
  game_played: { points: FIXED_MVP_POINTS_RECIPE.completedGame, capKind: 'games' },
  game_win: {
    points: FIXED_MVP_POINTS_RECIPE.completedGame + FIXED_MVP_POINTS_RECIPE.win,
    capKind: 'games',
  },
  game_draw: {
    points: FIXED_MVP_POINTS_RECIPE.completedGame + FIXED_MVP_POINTS_RECIPE.draw,
    capKind: 'games',
  },
  night_attendance: { points: FIXED_MVP_POINTS_RECIPE.nightAttendance, capKind: 'nights' },
  puzzle_published: { points: FIXED_MVP_POINTS_RECIPE.publishedPuzzle, capKind: 'puzzles' },
} as const satisfies Record<SeasonScoreSourceKind, { points: number; capKind: SeasonScoreCapKind }>;

export function seasonScoreAwardRule(sourceKind: SeasonScoreSourceKind) {
  const { points, capKind } = awardRules[sourceKind];
  return { points, capKind, cap: FIXED_MVP_POINTS_RECIPE.caps[capKind] };
}

export interface SeasonScoreAward {
  readonly membershipId: string;
  readonly sourceId: string;
  readonly sourceKind: SeasonScoreSourceKind;
  readonly sourceKey: string;
  /** One key shared by every ledger row awarded to this Member for this source. */
  readonly capSourceKey: string;
  readonly points: number;
  readonly capKind: SeasonScoreCapKind;
  readonly cap: number;
}

export interface CompletedGameScoringSource {
  readonly gameId: string;
  readonly houseId: string;
  readonly seasonId: string;
  readonly whiteMembershipId: string;
  readonly blackMembershipId: string;
  readonly result: FinishedGameResult;
}

export interface SeasonScoreLedgerCandidate extends SeasonScoreAward {
  readonly id: string;
}

export interface SeasonScoreLedgerEntry {
  readonly id: string;
  readonly houseId: string;
  readonly seasonId: string;
  readonly membershipId: string;
  readonly sourceKind: SeasonScoreSourceKind;
  readonly sourceKey: string;
  readonly points: number;
  readonly createdAt: Date;
}

export type SeasonScoreAppendOutcome = 'recorded' | 'capped' | 'duplicate';

export interface SeasonScoreAppendResult {
  readonly outcome: SeasonScoreAppendOutcome;
  readonly entries: readonly SeasonScoreLedgerEntry[];
}

export interface SeasonStanding {
  readonly membershipId: string;
  readonly points: number;
}

export interface SeasonStandings {
  readonly houseId: string;
  readonly seasonId: string;
  /** True once closing froze the standings snapshot; later ledger rows do not count. */
  readonly finalized: boolean;
  readonly standings: readonly SeasonStanding[];
}

export interface SeasonScoringRepository {
  findCompletedGame(houseId: string, gameId: string): Promise<CompletedGameScoringSource | null>;
  append(input: {
    readonly houseId: string;
    readonly seasonId: string;
    readonly entries: readonly SeasonScoreLedgerCandidate[];
    readonly createdAt: Date;
    readonly recordedAt: Date;
    readonly resultEventId: string;
    readonly sourceEventId: string;
    readonly sourceTopic: string;
  }): Promise<SeasonScoreAppendResult>;
  readStandings(context: AuthorizationContext, seasonId: string): Promise<SeasonStandings | null>;
}

export interface ReadSeasonStandingsRequest {
  readonly houseId: string;
  readonly seasonId: string;
  readonly viewer: Viewer;
}

export interface ReadSeasonStandingsDependencies {
  readonly authorizeHouseAction: AuthorizeHouseAction;
  readonly scoring: Pick<SeasonScoringRepository, 'readStandings'>;
}

export interface SeasonScoringEventObservation {
  readonly eventId: string;
  readonly houseId: string | null;
  readonly seasonId: string | null;
  readonly topic: string;
  readonly outcome: SeasonScoreAppendOutcome | 'failed';
  readonly ledgerEntryCount: number;
  readonly points: number;
}

export interface SeasonScoringEventRecorder {
  record(observation: SeasonScoringEventObservation): void;
}

function gameAward(
  gameId: string,
  membershipId: string,
  result: 'played' | 'win' | 'draw',
): SeasonScoreAward {
  const sourceKey = `game:${gameId}:${result}`;
  const sourceKind = `game_${result}` as const;
  return {
    membershipId,
    sourceId: gameId,
    sourceKind,
    sourceKey,
    capSourceKey: sourceKey,
    ...seasonScoreAwardRule(sourceKind),
  };
}

/**
 * [DR-SCORE-01..04] Apply the fixed Game recipe without I/O. A Game ended with no result, such as
 * one a removed Member left in play, earns neither side any points.
 */
export function scoreCompletedGame(
  source: CompletedGameScoringSource,
): readonly SeasonScoreAward[] {
  if (source.result === 'aborted') return [];
  if (source.result === 'white_win') {
    return [
      gameAward(source.gameId, source.whiteMembershipId, 'win'),
      gameAward(source.gameId, source.blackMembershipId, 'played'),
    ];
  }
  if (source.result === 'black_win') {
    return [
      gameAward(source.gameId, source.whiteMembershipId, 'played'),
      gameAward(source.gameId, source.blackMembershipId, 'win'),
    ];
  }
  return [
    gameAward(source.gameId, source.whiteMembershipId, 'draw'),
    gameAward(source.gameId, source.blackMembershipId, 'draw'),
  ];
}

/** [DR-SCORE-05/08] Apply the fixed qualified-Night award. */
export function nightAttendanceScore(nightId: string, membershipId: string): SeasonScoreAward {
  const sourceKey = nightAttendanceSourceKey(nightId);
  return {
    membershipId,
    sourceId: nightId,
    sourceKind: 'night_attendance',
    sourceKey,
    capSourceKey: sourceKey,
    ...seasonScoreAwardRule('night_attendance'),
  };
}

export function publishedPuzzleScore(puzzleId: string, membershipId: string): SeasonScoreAward {
  const sourceKey = `puzzle:${puzzleId}`;
  return {
    membershipId,
    sourceId: puzzleId,
    sourceKind: 'puzzle_published',
    sourceKey,
    capSourceKey: sourceKey,
    ...seasonScoreAwardRule('puzzle_published'),
  };
}

/** [DR-SCORE-04..06] Decide cap eligibility from a durable source ordinal. */
export function isWithinSeasonScoreCap(capKind: SeasonScoreCapKind, ordinal: number): boolean {
  return (
    Number.isInteger(ordinal) && ordinal > 0 && ordinal <= FIXED_MVP_POINTS_RECIPE.caps[capKind]
  );
}
