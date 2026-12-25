import { SystemClock, generateUuidV7 } from '@between-moves/adapters';
import {
  changeNightSchedule as changeNightScheduleUseCase,
  createAuthorizeHouseAction,
  readScheduledNights as readScheduledNightsUseCase,
} from '@between-moves/application';
import { PgHouseAuthorizationMembershipRepository, PgNightRepository } from '@between-moves/db';
import type {
  HouseAuthorizationMembershipRepository,
  HouseNightView,
  NightDependencies,
} from '@between-moves/domain';
import {
  createHouseAuthorizationMetricStubs,
  createNightScheduleChangeRecorder,
} from '@between-moves/observability';
import { getConfig } from '../config';
import { getDatabase } from './database';
import { createHouseAuthorizationDenialRecorder } from './house-authorization-observability';
import { getLogger } from './logger';
import type { NightCommandHandlerDependencies } from './night-command-handler';
import { requestMemberships } from './request-memberships';
import { getViewer, requireViewer } from './viewer';
import { readRequestId } from '../kernel/request';

const clock = new SystemClock();
const authorizationMetrics = createHouseAuthorizationMetricStubs();

function dependencies(
  requestId: string,
  memberships: HouseAuthorizationMembershipRepository = new PgHouseAuthorizationMembershipRepository(
    getDatabase().pool,
  ),
): NightDependencies {
  const database = getDatabase().pool;
  return {
    authorizeHouseAction: createAuthorizeHouseAction({
      memberships,
      nightHosts: { isAssignedNightHost: async () => false },
      denials: createHouseAuthorizationDenialRecorder({
        logger: getLogger(),
        metrics: authorizationMetrics,
        requestId,
      }),
    }),
    clock,
    ids: { generate: () => generateUuidV7() },
    nights: new PgNightRepository(database),
    changes: createNightScheduleChangeRecorder({ logger: getLogger(), requestId }),
  };
}

/** [BM-020] Web composition for Night schedule edits. */
export function nightCommandHandlerDependencies(request: Request): NightCommandHandlerDependencies {
  const nightDependencies = dependencies(readRequestId(request));
  return {
    expectedOrigin: getConfig().appOrigin.origin,
    requireViewer,
    changeNightSchedule: (command) => changeNightScheduleUseCase(command, nightDependencies),
  };
}

/** [BM-020] Member-scoped scheduled Nights read. */
export async function getScheduledNights(
  request: Request,
  houseId: string,
): Promise<readonly HouseNightView[]> {
  const nightDependencies = dependencies(readRequestId(request), requestMemberships(request));
  return readScheduledNightsUseCase(
    { houseId, viewer: await getViewer(request) },
    nightDependencies,
  );
}
