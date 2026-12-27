import {
  DomainError,
  HouseAuthorizationDeniedError,
  type AuthorizationContext,
  type IdGenerator,
  type MembershipLeaveInput,
  type MembershipLeaveResult,
  type MembershipRemovalInput,
  type MembershipRemovalResult,
} from '@between-moves/domain';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { completeGame } from './game-completion-write';
import {
  asMembershipAdminTransactionError,
  parseMembershipRole,
  parseMembershipString,
  rollbackMembershipAdminTransaction,
} from './pg-membership-admin-support';

interface RemovalRow extends QueryResultRow {
  readonly actor_membership_id: unknown;
  readonly actor_role: unknown;
  readonly target_role: unknown;
  readonly target_status: unknown;
  readonly target_user_id: unknown;
}

interface LeaveRow extends QueryResultRow {
  readonly membership_id: unknown;
  readonly role: unknown;
  readonly status: unknown;
}

interface DepartingGameRow extends QueryResultRow {
  readonly id: unknown;
  readonly house_id: unknown;
  readonly white_membership_id: unknown;
  readonly season_id: unknown;
  readonly mode: unknown;
  readonly white_clock_ms: unknown;
  readonly black_clock_ms: unknown;
  readonly turn_started_at: unknown;
  readonly current_fen: unknown;
  readonly side_to_move: unknown;
  readonly version: unknown;
  readonly outbox_sequence: unknown;
}

/**
 * How a departure ends the Games the departing Member still had in play.
 *
 * `forfeit`: a Member who leaves by choice loses each of them, as if they had resigned.
 * `abort`: a removal or an account deletion ends each of them with no result and no Season points.
 */
export type DepartureGameEnding = 'forfeit' | 'abort';

/**
 * [BM-015] End every Game the departing Members still had in play, on the departure's own
 * transaction, so no opponent is left with a Game that can never move again. A running clock
 * decides first, exactly as it does for a resignation at zero.
 *
 * Memberships come first, then Games, then the Season sequence: the order a Move and a resignation
 * take. The caller holds the House and memberships `for no key update`, because whoever already has
 * the Game still has to check foreign keys to them: a Move, a Nudge, any outbox event. A plain
 * `for update` would block those checks and deadlock.
 */
export async function endDepartingMemberGames(
  client: PoolClient,
  membershipIds: readonly string[],
  ending: DepartureGameEnding,
  endedAt: Date,
  eventIds: IdGenerator,
): Promise<void> {
  if (membershipIds.length === 0) return;
  const locked = await client.query<DepartingGameRow>(
    `select g.id::text as id, g.house_id::text as house_id,
            g.white_membership_id::text as white_membership_id,
            g.season_id::text as season_id, g.mode,
            g.white_clock_ms, g.black_clock_ms, g.turn_started_at,
            g.current_fen, g.side_to_move, g.version, g.outbox_sequence::text
       from games g
      where g.state = 'active'
        and (g.white_membership_id = any($1::uuid[]) or g.black_membership_id = any($1::uuid[]))
      order by g.id
      for update of g`,
    [membershipIds],
  );
  for (const row of locked.rows) {
    const departingIsWhite = membershipIds.includes(
      parseMembershipString(row.white_membership_id, 'white membership id'),
    );
    await completeGame(
      client,
      parseMembershipString(row.house_id, 'House id'),
      parseMembershipString(row.id, 'id'),
      row,
      ending === 'abort'
        ? { result: 'aborted' as const, reason: 'abort' as const }
        : { result: departingIsWhite ? 'black_win' : 'white_win', reason: 'resign' as const },
      {
        completedAt: endedAt,
        completedEventId: eventIds.generate(),
        analysisEventId: eventIds.generate(),
      },
    );
  }
}

export async function cancelDepartingMemberSeats(
  client: PoolClient,
  membershipIds: readonly string[],
): Promise<void> {
  if (membershipIds.length === 0) return;
  const lockedGames = await client.query<{ id: string }>(
    `select g.id::text as id
       from games g
      where g.state = 'waiting'
        and exists (
          select 1
            from memberships m
            join open_seats s
              on s.house_id = m.house_id
             and s.game_id = g.id
             and m.id in (s.creator_membership_id, s.intended_membership_id)
           where m.id = any($1::uuid[])
             and s.house_id = g.house_id
             and s.state = 'open'
        )
      order by g.id
      for update of g`,
    [membershipIds],
  );
  const gameIds = lockedGames.rows.map((row) => row.id);
  if (gameIds.length === 0) return;

  const lockedSeats = await client.query<{ id: string; game_id: string }>(
    `select s.id::text as id, s.game_id::text as game_id
       from open_seats s
      where s.game_id = any($1::uuid[])
        and s.state = 'open'
        and (s.creator_membership_id = any($2::uuid[]) or s.intended_membership_id = any($2::uuid[]))
      order by s.id
      for update`,
    [gameIds, membershipIds],
  );
  if (lockedSeats.rows.length === 0) return;

  const seatIds = lockedSeats.rows.map((row) => row.id);
  const cancelledGameIds = lockedSeats.rows.map((row) => row.game_id);
  await client.query(
    `update games set state = 'cancelled'
      where id = any($1::uuid[]) and state = 'waiting'`,
    [cancelledGameIds],
  );
  await client.query(
    `update open_seats set state = 'cancelled'
      where id = any($1::uuid[]) and state = 'open'`,
    [seatIds],
  );
}

/** Remove one unprotected active Member and append its audit. */
export async function removeMembershipInPostgres(
  database: Pool,
  context: AuthorizationContext,
  input: MembershipRemovalInput,
): Promise<MembershipRemovalResult> {
  const client = await database.connect();
  try {
    await client.query('begin');
    const found = await client.query<RemovalRow>(
      `select actor.id::text as actor_membership_id,
              actor.role as actor_role,
              target.user_id::text as target_user_id,
              target.role as target_role,
              target.status as target_status
         from houses h
         join memberships actor
           on actor.house_id = h.id
          and actor.user_id = $2
          and actor.status = 'active'
          and actor.role in ('owner', 'steward')
         join memberships target
           on target.house_id = h.id
          and target.id = $3
        where h.id = $1 and h.status = 'active'
        for no key update of h, actor, target`,
      [context.houseId, context.viewerId, input.targetMembershipId],
    );
    const row = found.rows[0];
    if (row === undefined) throw new DomainError('not_found', 'Membership is unavailable');

    const actorRole = parseMembershipRole(row.actor_role);
    const targetRole = parseMembershipRole(row.target_role);
    if (targetRole === 'owner' || (actorRole === 'steward' && targetRole === 'steward')) {
      throw new HouseAuthorizationDeniedError('protected_member', false);
    }
    if (row.target_status !== 'active') {
      await client.query('commit');
      return {
        membershipId: input.targetMembershipId,
        removedNow: false,
        invalidatedSessionCount: 0,
      };
    }

    const actorMembershipId = parseMembershipString(row.actor_membership_id, 'actor id');
    const targetUserId = parseMembershipString(row.target_user_id, 'target user id');
    const invalidated = await client.query(
      `update sessions
          set revoked_at = $2, updated_at = $2
        where user_id = $1 and revoked_at is null and expires_at > $2
      returning id`,
      [targetUserId, input.removedAt],
    );
    await client.query(
      `update memberships
          set status = 'removed', left_at = $2, updated_at = $2
        where id = $1`,
      [input.targetMembershipId, input.removedAt],
    );
    await endDepartingMemberGames(
      client,
      [input.targetMembershipId],
      'abort',
      input.removedAt,
      input.gameEventIds,
    );
    await cancelDepartingMemberSeats(client, [input.targetMembershipId]);
    await client.query(
      `insert into membership_audit
        (id, house_id, actor_membership_id, action, target_membership_id, metadata, created_at)
       values ($1, $2, $3, 'member_removed', $4, $5, $6)`,
      [
        input.auditId,
        context.houseId,
        actorMembershipId,
        input.targetMembershipId,
        { from_role: targetRole },
        input.removedAt,
      ],
    );
    await client.query('commit');
    return {
      membershipId: input.targetMembershipId,
      removedNow: true,
      invalidatedSessionCount: invalidated.rowCount ?? 0,
    };
  } catch (error) {
    await rollbackMembershipAdminTransaction(client);
    throw asMembershipAdminTransactionError(error);
  } finally {
    client.release();
  }
}

/** Leave a House while holding its Owner guard lock. */
export async function leaveMembershipInPostgres(
  database: Pool,
  context: AuthorizationContext,
  input: MembershipLeaveInput,
): Promise<MembershipLeaveResult> {
  const client = await database.connect();
  try {
    await client.query('begin');
    const found = await client.query<LeaveRow>(
      `select m.id::text as membership_id, m.role, m.status
         from houses h
         join memberships m
           on m.house_id = h.id
          and m.user_id = $2
        where h.id = $1 and h.status = 'active'
        for no key update of h, m`,
      [context.houseId, context.viewerId],
    );
    const row = found.rows[0];
    if (row === undefined) throw new DomainError('not_found', 'Membership is unavailable');
    const membershipId = parseMembershipString(row.membership_id, 'id');
    if (row.status !== 'active') {
      await client.query('commit');
      return { membershipId, leftNow: false };
    }
    if (parseMembershipRole(row.role) === 'owner') {
      throw new DomainError('validation_failed', 'Transfer ownership before you leave this House.');
    }

    await client.query(
      `update memberships
          set status = 'left', left_at = $2, updated_at = $2
        where id = $1`,
      [membershipId, input.leftAt],
    );
    await endDepartingMemberGames(
      client,
      [membershipId],
      'forfeit',
      input.leftAt,
      input.gameEventIds,
    );
    await cancelDepartingMemberSeats(client, [membershipId]);
    await client.query(
      `insert into membership_audit
        (id, house_id, actor_membership_id, action, target_membership_id, metadata, created_at)
       values ($1, $2, $3, 'member_left', $3, null, $4)`,
      [input.auditId, context.houseId, membershipId, input.leftAt],
    );
    await client.query('commit');
    return { membershipId, leftNow: true };
  } catch (error) {
    await rollbackMembershipAdminTransaction(client);
    throw asMembershipAdminTransactionError(error);
  } finally {
    client.release();
  }
}
