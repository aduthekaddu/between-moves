import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { fenToPieces } from './_landing/mini-board';
import { PositionBoard } from './_components/position-board';
import { parseFenPieces } from './h/[houseId]/games/[gameId]/board-model';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

const cases: Record<string, string> = {
  valid: START,
  'valid with extra fields': `${START} extra fields here`,
  'short rank': 'rnbqkbn/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w - - 0 1',
  'long rank': 'rnbqkbnrr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w - - 0 1',
  'bad piece letter': 'rnbqkbnx/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w - - 0 1',
  'digit nine': '9/8/8/8/8/8/8/8 w - - 0 1',
  'digit zero': '08/8/8/8/8/8/8/K7 w - - 0 1',
  'seven ranks': '8/8/8/8/8/8/K7 w - - 0 1',
  'nine ranks': '8/8/8/8/8/8/8/8/K7 w - - 0 1',
  'empty string': '',
  'digits overflow a rank': '44k/8/8/8/8/8/8/K7 w - - 0 1',
};

const letters: Record<string, string> = {
  king: 'k',
  queen: 'q',
  rook: 'r',
  bishop: 'b',
  knight: 'n',
  pawn: 'p',
};

/** Piece letters per square, White upper case, '.' empty, ranks 8 to 1 split by '/'. */
function placementOf(pieceBySquare: Record<string, string>): string {
  return [8, 7, 6, 5, 4, 3, 2, 1]
    .map((rank) => [...'abcdefgh'].map((file) => pieceBySquare[`${file}${rank}`] ?? '.').join(''))
    .join('/');
}

function letter(colorKind: string): string {
  const [color = '', kind = ''] = colorKind.split('-');
  const l = letters[kind] ?? '?';
  return color === 'white' ? l.toUpperCase() : l;
}

function game(fen: string): string {
  try {
    const pieces = parseFenPieces(fen);
    return placementOf(
      Object.fromEntries(
        Object.entries(pieces).map(([sq, p]) => [sq, letter(`${p.color}-${p.kind}`)]),
      ),
    );
  } catch (error) {
    return `throws ${(error as Error).message}`;
  }
}

function landing(fen: string): string {
  return placementOf(
    Object.fromEntries(Object.entries(fenToPieces(fen)).map(([sq, p]) => [sq, letter(p)])),
  );
}

/** Every square the page prints, in order, as one letter or '.', so a short rank shows as fewer. */
function position(fen: string): string {
  const html = renderToStaticMarkup(<PositionBoard fen={fen} />);
  return html
    .split('<span class="puzzle-board__square')
    .slice(1)
    .map((chunk) => {
      const piece = /data-piece="([^"]+)"/.exec(chunk)?.[1];
      return piece === undefined ? '.' : letter(piece);
    })
    .join('');
}

const startBoard = 'rnbqkbnr/pppppppp/......../......../......../......../PPPPPPPP/RNBQKBNR';
const empty = '......../......../......../......../......../......../......../........';
const invalid = 'throws Invalid Game FEN';
const dots = (n: number) => '.'.repeat(n);

/**
 * Expected outputs, recorded from the three walks on main before they shared one helper. The
 * three landing entries marked "head" are the only differences: main keyed a piece past the
 * board as `undefined8` or `a0`; the shared walk drops it.
 */
const expected: Record<string, { game: string; landing: string; position: string }> = {
  valid: {
    game: startBoard,
    landing: startBoard,
    position: 'rnbqkbnrpppppppp' + dots(32) + 'PPPPPPPPRNBQKBNR',
  },
  'valid with extra fields': {
    game: startBoard,
    landing: startBoard,
    position: 'rnbqkbnrpppppppp' + dots(32) + 'PPPPPPPPRNBQKBNR',
  },
  'short rank': {
    game: invalid,
    landing: 'rnbqkbn./pppppppp/......../......../......../......../PPPPPPPP/RNBQKBNR',
    position: 'rnbqkbnpppppppp' + dots(32) + 'PPPPPPPPRNBQKBNR',
  },
  'long rank': {
    game: invalid,
    landing: startBoard, // head: main also had an `undefined8` key for the ninth piece
    position: 'rnbqkbnrrpppppppp' + dots(32) + 'PPPPPPPPRNBQKBNR',
  },
  'bad piece letter': {
    game: invalid,
    landing: 'rnbqkbn./pppppppp/......../......../......../......../PPPPPPPP/RNBQKBNR',
    position: 'rnbqkbn.pppppppp' + dots(32) + 'PPPPPPPPRNBQKBNR',
  },
  'digit nine': { game: invalid, landing: empty, position: dots(65) },
  'digit zero': {
    game: invalid,
    landing: '......../......../......../......../......../......../......../K.......',
    position: dots(57) + 'K' + dots(7),
  },
  'seven ranks': {
    game: invalid,
    landing: '......../......../......../......../......../......../K......./........',
    position: dots(48) + 'K' + dots(7),
  },
  'nine ranks': { game: invalid, landing: empty, position: dots(64) + 'K' + dots(7) }, // landing: head drops the a0 key
  'empty string': { game: invalid, landing: empty, position: '' },
  'digits overflow a rank': {
    game: invalid,
    landing: '......../......../......../......../......../......../......../K.......',
    position: dots(8) + 'k' + dots(48) + 'K' + dots(7),
  },
};

describe('FEN placement across the three boards', () => {
  it.each(Object.keys(expected))('reads %s the same way as before', (name) => {
    const fen = cases[name] ?? '';
    expect({ game: game(fen), landing: landing(fen), position: position(fen) }).toEqual(
      expected[name],
    );
  });
});

describe('the landing board', () => {
  it('names no square off the board', () => {
    expect(fenToPieces('rnbqkbnrr/8/8/8/8/8/8/8/K7 w - - 0 1')).toEqual({
      a8: 'black-rook',
      b8: 'black-knight',
      c8: 'black-bishop',
      d8: 'black-queen',
      e8: 'black-king',
      f8: 'black-bishop',
      g8: 'black-knight',
      h8: 'black-rook',
    });
  });
});
