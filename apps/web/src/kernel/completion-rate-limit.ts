import {
  createAccountRateLimit,
  type AccountRateLimit,
  type AccountRateLimitDependencies,
} from './rate-limit';

const POLICY = {
  account: { limit: 60, windowSeconds: 60 },
  ip: { limit: 120, windowSeconds: 60 },
} as const;
const FALLBACK_POLICY = {
  account: { limit: 30, windowSeconds: 60 },
  ip: { limit: 60, windowSeconds: 60 },
} as const;

export type CompletionRateLimit = AccountRateLimit;

/**
 * [BM-028] [DR-SEC-04] Fail-open per-account and per-IP limiter shared by resign, draw and flag.
 * Its count is separate from Moves, so fast play never stops a player from resigning.
 */
export function createCompletionRateLimit(
  dependencies: AccountRateLimitDependencies,
): CompletionRateLimit {
  return createAccountRateLimit(
    { scope: 'game-completion', policy: POLICY, fallbackPolicy: FALLBACK_POLICY },
    dependencies,
  );
}
