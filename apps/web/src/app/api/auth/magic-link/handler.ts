import type { RateLimitResult } from '@between-moves/domain';
import { z } from 'zod';
import { DISPLAY_NAME_MAX_LENGTH } from '@/kernel/display-name';
import { invitationReturnPath } from '@/kernel/invitation-return-path';
import { readJsonBody } from '@/kernel/request';

const MAXIMUM_BODY_BYTES = 4_096;
const bodySchema = z
  .object({
    email: z.email(),
    name: z.string().trim().min(1).max(DISPLAY_NAME_MAX_LENGTH).optional(),
    returnTo: z.string().optional(),
  })
  .strict();

interface SignInMetrics {
  incrementSignInAttempt(outcome: 'accepted' | 'rejected' | 'error'): void;
}

export interface MagicLinkRequestHandlerDependencies {
  readonly expectedOrigin: string;
  readonly requestMagicLink: (
    email: string,
    name: string | undefined,
    headers: Headers,
    returnTo: string | null,
  ) => Promise<void>;
  readonly rateLimit: (request: Request, email: string) => Promise<RateLimitResult>;
  readonly metrics: SignInMetrics;
}

function empty(status: number, headers?: HeadersInit): Response {
  return new Response(null, headers === undefined ? { status } : { status, headers });
}

/** [BM-008] [BM-009] [DR-ID-03] [DR-SEC-04] Enumeration-safe magic-link seam. */
export function createMagicLinkRequestHandler(
  dependencies: MagicLinkRequestHandlerDependencies,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.headers.get('origin') !== dependencies.expectedOrigin) {
      dependencies.metrics.incrementSignInAttempt('rejected');
      return empty(403);
    }

    const body = await readJsonBody(request, MAXIMUM_BODY_BYTES);
    if (body.kind !== 'ok') {
      dependencies.metrics.incrementSignInAttempt('rejected');
      return empty(body.kind === 'too_large' ? 413 : 422);
    }
    const parsed = bodySchema.safeParse(body.value);
    if (!parsed.success) {
      dependencies.metrics.incrementSignInAttempt('rejected');
      return empty(422);
    }
    const returnTo = invitationReturnPath(parsed.data.returnTo);
    if (parsed.data.returnTo !== undefined && returnTo === null) {
      dependencies.metrics.incrementSignInAttempt('rejected');
      return empty(422);
    }

    const rateLimit = await dependencies.rateLimit(request, parsed.data.email);
    if (!rateLimit.allowed) {
      dependencies.metrics.incrementSignInAttempt('rejected');
      return empty(429, {
        'Cache-Control': 'no-store',
        'Retry-After': String(rateLimit.retryAfterSeconds),
      });
    }

    try {
      await dependencies.requestMagicLink(
        parsed.data.email,
        parsed.data.name,
        request.headers,
        returnTo,
      );
      dependencies.metrics.incrementSignInAttempt('accepted');
    } catch {
      // Deliberately suppress account/provider details at the public enumeration boundary.
      dependencies.metrics.incrementSignInAttempt('error');
    }
    return empty(204);
  };
}
