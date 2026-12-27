import type { IdGenerator } from '@between-moves/domain';

/**
 * UUID v7 identifiers in a fixed order, so a test can read the rows a repository wrote.
 * Each call returns the next identifier from `start`.
 */
export function sequentialIds(start: number): IdGenerator {
  let next = start;
  return {
    generate: () => {
      const suffix = next;
      next += 1;
      return `01941f29-7c00-7000-8000-${suffix.toString().padStart(12, '0')}`;
    },
  };
}
