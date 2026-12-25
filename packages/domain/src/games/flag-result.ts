import type { CompletedGameResult } from './complete';
import type { SideToMove } from './rules-adapter';

function hasMatingMaterial(board: string, side: SideToMove): boolean {
  const pieces = board.match(side === 'white' ? /[PNBRQ]/g : /[pnbrq]/g) ?? [];
  if (pieces.length === 0) return false;
  if (pieces.some((piece) => /[prq]/i.test(piece))) return true;

  // A defending piece can block its own king's escape, so count possible mate, not forced mate.
  if (pieces.some((piece) => /n/i.test(piece))) {
    return pieces.length > 1 || (side === 'white' ? /[pnbr]/ : /[PNBR]/).test(board);
  }
  if (/[pn]/i.test(board)) return true;
  const colors = new Set<number>();
  for (const [rank, row] of board.split('/').entries()) {
    let file = 0;
    for (const square of row) {
      if (/b/i.test(square)) colors.add((rank + file) % 2);
      file += Number(square) || 1;
    }
  }
  return colors.size > 1;
}

export function flagResult(fen: string, expired: SideToMove): CompletedGameResult {
  const [board] = fen.split(' ');
  if (!board || !board.includes('K') || !board.includes('k')) {
    throw new Error('Invalid Game position');
  }
  const opponent = expired === 'white' ? 'black' : 'white';
  if (!hasMatingMaterial(board, opponent)) return 'draw';
  return opponent === 'white' ? 'white_win' : 'black_win';
}
