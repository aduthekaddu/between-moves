import { statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CAST, CHESS_WORDS } from '../app/_landing/content';

describe('Devanagari landing font (#173)', () => {
  it('draws exactly the words it was cut for', () => {
    // anek-devanagari.woff2 has no shapes for any other letter: cut it again before adding a word.
    const words = [
      ...CHESS_WORDS.filter(({ font }) => font === 'var(--font-deva)').map(({ word }) => word),
      ...CAST.map(({ sanskrit }) => sanskrit),
    ];
    expect(words).toEqual([
      'शतरंज',
      'बुद्धिबळ',
      'चतुरङ्ग',
      'राजा',
      'मन्त्री',
      'रथ',
      'गज',
      'अश्व',
      'पदाति',
    ]);
  });

  it('stays small enough to load on a phone', () => {
    const file = new URL('../fonts/anek-devanagari.woff2', import.meta.url);
    expect(statSync(file).size).toBeLessThan(20 * 1024);
  });
});
