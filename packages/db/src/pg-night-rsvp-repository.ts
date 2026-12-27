import {
  DomainError,
  type AuthorizationContext,
  type NightRsvp,
  type NightRsvpInput,
  type NightRsvpRepository,
  type NightRsvpStatus,
} from '@between-moves/domain';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { nightDate, nightString } from './night-row';

interface RsvpRow extends QueryResultRow {
  readonly id: unknown;
  readonly house_id: unknown;
  readonly night_id: unknown;
  readonly membership_id: unknown;
  readonly status: unknown;
  readonly responded_at: unknown;
}

function statusValue(value: unknown): NightRsvpStatus {
  if (value === 'going' || value === 'not_going') return value;
  throw new Error('Invalid Night RSVP');
}

function parseRsvp(row: RsvpRow): NightRsvp {
  return {
    rsvpId: nightString(row.id, 'id'),
    houseId: nightString(row.house_id, 'House id'),
    nightId: nightString(row.night_id, 'Night id'),
    membershipId: nightString(row.membership_id, 'membership id'),
    status: statusValue(row.status),
    respondedAt: nightDate(row.responded_at, 'responded at'),
  };
}

async function transaction<T>(database: Pool, operation: (client: PoolClient) => Promise<T>) {
  const client = await database.connect();
  try {
    await client.query('begin');
    const result = await operation(client);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Lock House, Member, Season, then Night, the order every House write uses. */
async function lockOpenNight(
  client: PoolClient,
  context: AuthorizationContext,
  nightId: string,
): Promise<string> {
  const house = await client.query(
    `select id from houses where id = $1 and status = 'active' for share`,
    [context.houseId],
  );
  if (house.rowCount !== 1) throw new DomainError('not_found', 'Night is unavailable');

  const membership = await client.query<{ id: unknown }>(
    `select id::text from memberships
      where house_id = $1 and user_id = $2 and status = 'active'
      for share`,
    [context.houseId, context.viewerId],
  );
  if (membership.rows[0] === undefined) throw new DomainError('not_found', 'Night is unavailable');

  const season = await client.query<{ id: unknown }>(
    `select id::text from seasons where house_id = $1 and state = 'active' for share`,
    [context.houseId],
  );
  if (season.rows[0] === undefined) throw new DomainError('not_found', 'Night is unavailable');

  const night = await client.query(
    `select id from house_nights
      where id = $1 and house_id = $2 and season_id = $3 and state in ('scheduled', 'live')
      for share`,
    [nightId, context.houseId, nightString(season.rows[0].id, 'Season id')],
  );
  if (night.rowCount !== 1) throw new DomainError('not_found', 'Night is unavailable');
  return nightString(membership.rows[0].id, 'membership id');
}

export class PgNightRsvpRepository implements NightRsvpRepository {
  constructor(private readonly database: Pool) {}

  async rsvp(context: AuthorizationContext, input: NightRsvpInput): Promise<NightRsvp> {
    if (input.status !== 'going' && input.status !== 'not_going') {
      throw new DomainError('validation_failed', 'Night RSVP is invalid');
    }
    return transaction(this.database, async (client) => {
      const membershipId = await lockOpenNight(client, context, input.nightId);
      const result = await client.query<RsvpRow>(
        `insert into night_rsvps
          (id, house_id, night_id, membership_id, status, responded_at, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $6, $6)
         on conflict (night_id, membership_id) do update
           set status = excluded.status,
               responded_at = excluded.responded_at,
               updated_at = excluded.updated_at
        returning id::text, house_id::text, night_id::text, membership_id::text,
                  status, responded_at`,
        [
          input.rsvpId,
          context.houseId,
          input.nightId,
          membershipId,
          input.status,
          input.respondedAt,
        ],
      );
      return parseRsvp(result.rows[0] as RsvpRow);
    });
  }
}
