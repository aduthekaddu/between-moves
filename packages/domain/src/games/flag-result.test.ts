import { describe, expect, it } from 'vitest';
import { flagResult } from './flag-result';

describe('BM-041 flag result', () => {
  it.each([
    ['7k/8/8/8/8/8/P7/7K', 'white', 'draw'],
    ['7k/p7/8/8/8/8/8/7K', 'black', 'draw'],
    ['7k/8/8/8/8/8/8/1N5K', 'black', 'draw'],
    ['7k/8/8/8/8/8/8/1NN4K', 'black', 'white_win'],
    ['7k/p7/8/8/8/8/8/1N5K', 'black', 'white_win'],
    ['2b4k/8/8/8/8/8/8/5B1K', 'white', 'draw'],
    ['2b4k/8/8/8/8/8/8/2B4K', 'white', 'black_win'],
    ['7k/8/8/8/8/8/8/1B1B3K', 'black', 'draw'],
    ['7k/8/8/8/8/8/8/1B1N3K', 'black', 'white_win'],
    ['7k/8/8/8/8/8/P7/1b5K', 'white', 'black_win'],
    ['6rk/8/8/8/8/8/8/7K', 'white', 'black_win'],
  ] as const)('%s with %s out of time gives %s', (board, expired, result) => {
    expect(flagResult(board + (expired === 'white' ? ' w' : ' b') + ' - - 0 1', expired)).toBe(
      result,
    );
  });
});
