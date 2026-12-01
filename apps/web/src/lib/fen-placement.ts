/** One cell of a FEN placement: a piece letter, or '' for an empty square. */
export type FenCell = string;

/** Ranks from 8 down to 1, each listing its cells from the a-file. */
export type FenPlacement = readonly (readonly FenCell[])[];

const pieceLetter = /^[kqrbnpKQRBNP]$/;

/**
 * Walk the piece-placement field of a FEN once. `strict` returns null unless the field is
 * exactly eight ranks of eight squares with only piece letters and digits 1 to 8. `lenient`
 * never fails: it reads a digit above 0 as that many empty squares and any other character as
 * one square holding that character, so a damaged FEN still draws something.
 */
export function fenPlacement(fen: string, mode: 'strict'): FenPlacement | null;
export function fenPlacement(fen: string, mode: 'lenient'): FenPlacement;
export function fenPlacement(fen: string, mode: 'strict' | 'lenient'): FenPlacement | null {
  const ranks = (fen.split(' ')[0] ?? '').split('/').map((rank) =>
    [...rank].flatMap((token): FenCell[] => {
      const empty = Number(token);
      if (Number.isInteger(empty) && empty > 0) return Array.from({ length: empty }, () => '');
      return [token];
    }),
  );
  if (mode === 'lenient') return ranks;

  const valid =
    ranks.length === 8 &&
    ranks.every(
      (cells) => cells.length === 8 && cells.every((c) => c === '' || pieceLetter.test(c)),
    );
  return valid ? ranks : null;
}
