import {
  DomainError,
  advanceLiveClock,
  flagResult,
  type CompletedGameResult,
  type FinishedGameReason,
  type FinishedGameResult,
} from '@between-moves/domain';
import type { PoolClient } from 'pg';
import { enqueueGameCompletionEvents } from './game-completion-events';
import { allocateGameCompletionSequence } from './game-completion-sequence';
import { bigInteger, integer, side, text } from './pg-game-completion-state';

/** The Game columns every ending reads, whichever command or lifecycle step ends the Game. */
export interface CompletableGameRow {
  readonly season_id: unknown;
  readonly mode: unknown;
  readonly white_clock_ms: unknown;
  readonly black_clock_ms: unknown;
  readonly turn_started_at: unknown;
  readonly current_fen: unknown;
  readonly side_to_move: unknown;
  readonly version: unknown;
  readonly outbox_sequence: unknown;
}

export interface GameEndingIds {
  readonly completedAt: Date;
  readonly completedEventId: string;
  readonly analysisEventId: string;
}

/**
 * Write one Game's ending with its completion events, on the caller's transaction, after the
 * caller has locked the Game row. A running clock decides first: when the side to move is already
 * out of time at `completedAt`, the flag ends the Game and `requested` is ignored. Passing
 * `requested` as `null` ends the Game only on that flag.
 *
 * The caller must hold the Game lock before this allocates the Season sequence, so that every
 * writer takes Games before Seasons and a Move cannot deadlock against a departure.
 */
export async function completeGame<R extends FinishedGameResult, N extends FinishedGameReason>(
  client: PoolClient,
  houseId: string,
  gameId: string,
  game: CompletableGameRow,
  requested: { readonly result: R; readonly reason: N } | null,
  input: GameEndingIds,
): Promise<{
  readonly result: R | CompletedGameResult;
  readonly reason: N | 'flag';
  readonly completedAt: Date;
}> {
  const turn = side(game.side_to_move);
  let clock = null;
  if (game.mode === 'live') {
    if (!(game.turn_started_at instanceof Date))
      throw new Error('Invalid live Game turn timestamp');
    clock = advanceLiveClock(
      {
        whiteMs: integer(game.white_clock_ms, 'white clock'),
        blackMs: integer(game.black_clock_ms, 'black clock'),
        turnStartedAt: game.turn_started_at,
      },
      turn,
      input.completedAt,
      0,
      false,
    );
  }
  const ending = clock?.flagged
    ? { result: flagResult(text(game.current_fen, 'current FEN'), turn), reason: 'flag' as const }
    : requested;
  if (ending === null) throw new DomainError('conflict', 'The clock still has time');
  const { result, reason } = ending;
  const nextVersion = integer(game.version, 'version') + 1;
  const firstEventSequence = bigInteger(game.outbox_sequence, 'outbox sequence') + 1n;
  const { sequence, completedAt } = await allocateGameCompletionSequence(
    client,
    houseId,
    text(game.season_id, 'Season id'),
    input.completedAt,
  );
  await client.query(
    `update games set state='completed', result=$3, result_reason=$4, completed_at=$5,
                      version=$6, move_due_at=null, turn_started_at=null,
                      draw_offer_membership_id=null, draw_offer_ply=null,
                      outbox_sequence=$7, season_completion_sequence=$8,
                      white_clock_ms=$9, black_clock_ms=$10
      where id=$1 and house_id=$2`,
    [
      gameId,
      houseId,
      result,
      reason,
      completedAt,
      nextVersion,
      (firstEventSequence + 1n).toString(),
      sequence.toString(),
      clock?.whiteMs ?? null,
      clock?.blackMs ?? null,
    ],
  );
  await enqueueGameCompletionEvents(
    houseId,
    {
      gameId,
      completedEventId: input.completedEventId,
      analysisEventId: input.analysisEventId,
      result,
      resultReason: reason,
      completedAt,
      firstSequence: firstEventSequence,
    },
    client,
  );
  return { result, reason, completedAt };
}
