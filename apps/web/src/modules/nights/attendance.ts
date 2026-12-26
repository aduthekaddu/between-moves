import { SystemClock, generateUuidV7 } from '@between-moves/adapters';
import {
  createAuthorizeHouseAction,
  joinNight,
  leaveNight,
  readNightAttendance,
} from '@between-moves/application';
import {
  PgHouseAuthorizationMembershipRepository,
  PgNightAttendanceRepository,
} from '@between-moves/db';
import {
  HouseAuthorizationDeniedError,
  type HouseAuthorizationMembershipRepository,
  type NightAttendance,
  type NightAttendanceDependencies,
} from '@between-moves/domain';
import {
  createHouseAuthorizationMetricStubs,
  createNightAttendanceEventRecorder,
  createNightJoinLeaveRecorder,
} from '@between-moves/observability';
import { getConfig } from '../../config';
import { getDatabase } from '../../server/database';
import { createHouseAuthorizationDenialRecorder } from '../../server/house-authorization-observability';
import { getLogger } from '../../server/logger';
import type { NightAttendanceHandlerDependencies } from '../../server/night-attendance-handler';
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
): NightAttendanceDependencies {
  const database = getDatabase().pool;
  const id = readRequestId(request);
  return {
    authorizeHouseAction: createAuthorizeHouseAction({
      memberships,
      nightHosts: { isAssignedNightHost: async () => false },
      denials: createHouseAuthorizationDenialRecorder({
        logger: getLogger(),
        metrics: authorizationMetrics,
        requestId: id,
      }),
    }),
    attendance: new PgNightAttendanceRepository(database),
    clock,
    ids: { generate: () => generateUuidV7() },
    events: createNightAttendanceEventRecorder({ logger: getLogger(), requestId: id }),
    joinLeave: createNightJoinLeaveRecorder({ logger: getLogger(), requestId: id }),
  };
}

/** [BM-036] Web composition for durable Night join/leave and attendance accrual. */
export function nightAttendanceHandlerDependencies(
  request: Request,
): NightAttendanceHandlerDependencies {
  const attendanceDependencies = dependencies(request);
  return {
    expectedOrigin: getConfig().appOrigin.origin,
    requireViewer,
    joinNight: (command) => joinNight(command, attendanceDependencies),
    leaveNight: (command) => leaveNight(command, attendanceDependencies),
  };
}

/** [BM-036] The viewer's own attendance for one Night; `null` before their first join. */
export async function getViewerNightAttendance(
  request: Request,
  houseId: string,
  nightId: string,
): Promise<NightAttendance | null> {
  const { authorizeHouseAction } = dependencies(request, requestMemberships(request));
  const attendance = new PgNightAttendanceRepository(getDatabase().pool);
  const viewer = await getViewer(request);
  try {
    return await readNightAttendance(
      { houseId, nightId, viewer },
      { authorizeHouseAction, attendance },
    );
  } catch (error) {
    if (error instanceof HouseAuthorizationDeniedError) return null;
    throw error;
  }
}
