import { PgHouseAuthorizationMembershipRepository } from '@between-moves/db';
import type {
  HouseAuthorizationMembership,
  HouseAuthorizationMembershipRepository,
} from '@between-moves/domain';
import { getDatabase } from './database';

const repositories = new WeakMap<Request, HouseAuthorizationMembershipRepository>();

/**
 * Memberships for the reads of one Request: each viewer and House is looked up once.
 * A command must build its own repository, so that it authorizes on current data.
 */
export function requestMemberships(request: Request): HouseAuthorizationMembershipRepository {
  let memberships = repositories.get(request);
  if (memberships === undefined) {
    const database = new PgHouseAuthorizationMembershipRepository(getDatabase().pool);
    const found = new Map<string, Promise<HouseAuthorizationMembership | null>>();
    memberships = {
      findMembership(input) {
        const key = `${input.houseId}:${input.viewerId}`;
        let membership = found.get(key);
        if (membership === undefined) {
          membership = database.findMembership(input);
          found.set(key, membership);
        }
        return membership;
      },
      findMembershipById: (input) => database.findMembershipById(input),
    };
    repositories.set(request, memberships);
  }
  return memberships;
}
