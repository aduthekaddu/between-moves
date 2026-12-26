import { SystemClock, generateUuidV7 } from '@between-moves/adapters';
import {
  assignNightHost,
  createAuthorizeHouseAction,
  endNight,
  readNightHostCandidates,
  rsvpNight,
  startNight,
} from '@between-moves/application';
import {
  PgHouseAuthorizationMembershipRepository,
  PgNightLifecycleRepository,
  PgNightRsvpRepository,
} from '@between-moves/db';
import type {
  HouseAuthorizationMembershipRepository,
  NightHostCandidate,
  NightLifecycleDependencies,
} from '@between-moves/domain';
import {
  createHouseAuthorizationMetricStubs,
  createNightLifecycleRecorder,
} from '@between-moves/observability';
import { getConfig } from '../../config';
import { getDatabase } from '../../server/database';
import { createHouseAuthorizationDenialRecorder } from '../../server/house-authorization-observability';
import { getLogger } from '../../server/logger';
import type { NightLifecycleHandlerDependencies } from '../../server/night-lifecycle-handler';
import { requestMemberships } from '../../server/request-memberships';
import { getViewer, requireViewer } from '../../server/viewer';
import { readRequestId } from '../../kernel/request';

const clock = new SystemClock();
const authorizationMetrics = createHouseAuthorizationMetricStubs();

function dependencies(
  request: Request,
  memberships: HouseAuthorizationMembershipRepository = new PgHouseAuthorizationMembershipRepository(
    getDatabase().pool,
  ),
): NightLifecycleDependencies {
  const database = getDatabase().pool;
  const id = readRequestId(request);
  const lifecycle = new PgNightLifecycleRepository(database);
  return {
    authorizeHouseAction: createAuthorizeHouseAction({
      memberships,
      nightHosts: lifecycle,
      denials: createHouseAuthorizationDenialRecorder({
        logger: getLogger(),
        metrics: authorizationMetrics,
        requestId: id,
      }),
    }),
    clock,
    ids: { generate: () => generateUuidV7() },
    lifecycle,
    rsvps: new PgNightRsvpRepository(database),
    changes: createNightLifecycleRecorder({ logger: getLogger(), requestId: id }),
  };
}

/** [BM-035] Web composition for Night RSVP, host assignment, and start/end. */
export function nightLifecycleHandlerDependencies(
  request: Request,
): NightLifecycleHandlerDependencies {
  const lifecycleDependencies = dependencies(request);
  return {
    expectedOrigin: getConfig().appOrigin.origin,
    requireViewer,
    startNight: (command) => startNight(command, lifecycleDependencies),
    endNight: (command) => endNight(command, lifecycleDependencies),
    assignNightHost: (command) => assignNightHost(command, lifecycleDependencies),
    rsvpNight: (command) => rsvpNight(command, lifecycleDependencies),
  };
}

/** [BM-035] Member-scoped Night host candidates for assignment. */
export async function getNightHostCandidates(
  request: Request,
  houseId: string,
): Promise<readonly NightHostCandidate[]> {
  return readNightHostCandidates(
    { houseId, viewer: await getViewer(request) },
    dependencies(request, requestMemberships(request)),
  );
}
