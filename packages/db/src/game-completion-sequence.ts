import type { PoolClient } from 'pg';

/**
 * [BM-034] Allocate the durable, Season-scoped order used by the Game scoring cap.
 *
 * Updating the Season row serializes concurrent completions before their outbox
 * events can become visible. Later completions therefore cannot acquire an
 * earlier scoring position, even when their application timestamps are older.
 */
export async function allocateGameCompletionSequence(
  client: PoolClient,
  houseId: string,
  seasonId: string,
  completedAt: Date,
): Promise<{ sequence: bigint; completedAt: Date }> {
  const result = await client.query<{ value: string; state: string }>(
    `update seasons
        set game_completion_sequence=game_completion_sequence+1
      where id=$1 and house_id=$2
      returning game_completion_sequence::text as value, state`,
    [seasonId, houseId],
  );
  const value = result.rows[0]?.value;
  if (value === undefined || !/^\d+$/.test(value) || BigInt(value) < 1n) {
    throw new Error('Game Season completion sequence is unavailable');
  }
  const sequence = BigInt(value);
  const state = result.rows[0]?.state;
  if (state !== 'closing' && state !== 'closed') return { sequence, completedAt };

  // The update may have waited for a concurrent close. Read its committed cutoff
  // in a new statement. The book includes the cutoff millisecond itself.
  const snapshot = await client.query<{ finalized_at: Date }>(
    `select finalized_at from season_final_standings
      where season_id=$1 and house_id=$2 limit 1`,
    [seasonId, houseId],
  );
  const cutoff = snapshot.rows[0]?.finalized_at;
  return {
    sequence,
    completedAt: cutoff && completedAt <= cutoff ? new Date(cutoff.getTime() + 1) : completedAt,
  };
}
