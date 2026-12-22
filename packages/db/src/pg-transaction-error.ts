import { RetryableTransactionError } from '@between-moves/domain';

/** Map PostgreSQL serialization and deadlock errors to a retryable domain error. */
export function asRetryableTransactionError(error: unknown, message: string): unknown {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === '40001' || error.code === '40P01')
  ) {
    return new RetryableTransactionError(message, { cause: error });
  }
  return error;
}
