import { createViewerResolver } from '@between-moves/application';
import type { AuthenticatedViewer, SessionIdentityReader, Viewer } from '@between-moves/domain';
import { getAuth } from './auth';
import { createBetterAuthSessionReader } from './better-auth-session-reader';
import { getIdentityRecoveryRepository } from './identity-recovery';
import { getLogger } from './logger';

type SessionIdentity = ReturnType<SessionIdentityReader<Request>['read']>;

const identities = new WeakMap<Request, SessionIdentity>();

/** A page passes one Request to every reader, so its session is checked once. */
const sessions: SessionIdentityReader<Request> = {
  read(request) {
    let identity = identities.get(request);
    if (identity === undefined) {
      identity = createBetterAuthSessionReader(
        getAuth(),
        getIdentityRecoveryRepository(),
        getLogger(),
      ).read(request);
      identities.set(request, identity);
    }
    return identity;
  },
};
const resolver = createViewerResolver(sessions);

/** [BM-007] Resolve a request to authenticated or anonymous identity. */
export function getViewer(request: Request): Promise<Viewer> {
  return resolver.getViewer(request);
}

/** [BM-007] Reject unless a DB-validated authenticated identity exists. */
export function requireViewer(request: Request): Promise<AuthenticatedViewer> {
  return resolver.requireViewer(request);
}
