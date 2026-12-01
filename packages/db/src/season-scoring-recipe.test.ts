import {
  FIXED_MVP_POINTS_RECIPE,
  isWithinSeasonScoreCap,
  nightAttendanceScore,
  publishedPuzzleScore,
  scoreCompletedGame,
} from '@between-moves/domain';
import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { PgSeasonScoringRepository } from './pg-season-scoring-repository';

const recipe = FIXED_MVP_POINTS_RECIPE;
const game = {
  gameId: 'game-id',
  houseId: 'house-id',
  seasonId: 'season-id',
  whiteMembershipId: 'white-id',
  blackMembershipId: 'black-id',
};
const [win, played] = scoreCompletedGame({ ...game, result: 'white_win' });
const [draw] = scoreCompletedGame({ ...game, result: 'draw' });

describe('fixed Season scoring recipe', () => {
  it.each([
    {
      sourceKind: 'game_win',
      award: win,
      points: recipe.completedGame + recipe.win,
      capKind: 'games',
    },
    { sourceKind: 'game_played', award: played, points: recipe.completedGame, capKind: 'games' },
    {
      sourceKind: 'game_draw',
      award: draw,
      points: recipe.completedGame + recipe.draw,
      capKind: 'games',
    },
    {
      sourceKind: 'night_attendance',
      award: nightAttendanceScore('night-id', 'white-id'),
      points: recipe.nightAttendance,
      capKind: 'nights',
    },
    {
      sourceKind: 'puzzle_published',
      award: publishedPuzzleScore('puzzle-id', 'white-id'),
      points: recipe.publishedPuzzle,
      capKind: 'puzzles',
    },
  ] as const)(
    '$sourceKind is generated and validated against the charter recipe',
    async ({ sourceKind, award, points, capKind }) => {
      const cap = recipe.caps[capKind];
      const database = new Pool();
      const transactionBoundary = new Error('scoring transaction requested');
      const connect = vi.spyOn(database, 'connect').mockRejectedValue(transactionBoundary);
      const repository = new PgSeasonScoringRepository(database);
      const createdAt = new Date('2026-09-01T00:00:00.000Z');

      if (award === undefined) throw new Error(`Missing award for ${sourceKind}`);
      const source = award;
      function append(fields: Pick<typeof source, 'points' | 'cap' | 'capKind'>) {
        return repository.append({
          houseId: game.houseId,
          seasonId: game.seasonId,
          entries: [{ ...source, sourceKind, ...fields, id: 'entry-id' }],
          createdAt,
          recordedAt: createdAt,
          resultEventId: 'result-id',
          sourceEventId: 'event-id',
          sourceTopic: 'scoring-test',
        });
      }

      await expect.soft(append({ points, cap, capKind })).rejects.toBe(transactionBoundary);
      await expect.soft(append({ points: points + 1, cap, capKind })).rejects.toMatchObject({
        code: 'validation_failed',
      });
      await expect.soft(append({ points, cap: cap + 1, capKind })).rejects.toMatchObject({
        code: 'validation_failed',
      });
      const wrongCapKind = capKind === 'games' ? 'nights' : 'games';
      await expect
        .soft(append({ points, cap: recipe.caps[wrongCapKind], capKind: wrongCapKind }))
        .rejects.toMatchObject({ code: 'validation_failed' });
      expect.soft(connect).toHaveBeenCalledTimes(1);
      expect.soft(award).toMatchObject({ sourceKind, points, capKind, cap });
      expect.soft(isWithinSeasonScoreCap(capKind, cap)).toBe(true);
      expect(isWithinSeasonScoreCap(capKind, cap + 1)).toBe(false);
    },
  );
});
