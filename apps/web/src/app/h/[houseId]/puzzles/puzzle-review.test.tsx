import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { PuzzleReview } from './puzzle-review';

it.each([5, 6])('labels ply %i as move 3', (sourcePly) => {
  const candidate = {
    id: 'candidate',
    gameId: 'game',
    sourcePly,
    positionFen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 3',
  };
  const html = renderToStaticMarkup(
    <PuzzleReview houseId="house" initial={{ candidates: [candidate], published: [] }} />,
  );
  expect(html).toContain('Game moment · move 3');
});
