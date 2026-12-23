import { RetryableTransactionError } from '@between-moves/domain';
import { describe, expect, it } from 'vitest';
import { asRetryableTransactionError } from './pg-transaction-error';

describe('PostgreSQL retryable transaction errors', () => {
  it.each(['40001', '40P01'])('maps PostgreSQL %s to a RetryableTransactionError', (code) => {
    const cause = { code };
    const mapped = asRetryableTransactionError(cause, 'Transaction must be retried');

    expect(mapped).toBeInstanceOf(RetryableTransactionError);
    expect(mapped).toEqual(
      expect.objectContaining({
        name: 'RetryableTransactionError',
        code: 'conflict',
        message: 'Transaction must be retried',
        cause,
      }),
    );
  });

  it('returns non-transient errors unchanged', () => {
    const error = new Error('check constraint failed');

    expect(asRetryableTransactionError(error, 'Transaction must be retried')).toBe(error);
  });
});
