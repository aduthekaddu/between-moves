import {
  AuthorizationDeniedError,
  DomainError,
  GAME_STARTED_TOPIC,
  type AuthorizationContext,
  type GameSeatAcceptanceInput,
  type GameSeatAcceptanceRepository,
  type GameSeatAcceptanceResult,
} from '@between-moves/domain';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { enqueueOutboxEvent } from './enqueue-outbox-event';
import { asRetryableTransactionError } from './pg-transaction-error';

interface GameLockRow extends QueryResultRow {
  readonly game_state: unknown;
  readonly white_membership_id: unknown;
  readonly black_membership_id: unknown;
  readonly clock_policy: unknown;
  readonly mode: unknown;
  readonly night_id: unknown;
}

interface SeatLockRow extends QueryResultRow {
  readonly seat_state: unknown;
  readonly creator_membership_id: unknown;
  readonly intended_membership_id: unknown;
  readonly expires_at: unknown;
}

interface ParticipantRow extends QueryResultRow {
  readonly id: unknown;
  readonly user_id: unknown;
}

type AcceptanceRow = GameLockRow & SeatLockRow & { readonly actor_membership_id: string };

type TransactionResult = GameSeatAcceptanceResult | { readonly expired: true };

function stringValue(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`Invalid Game acceptance ${field}`);
  return value;
}

function nullableString(value: unknown, field: string): string | null {
  return value === null ? null : stringValue(value, field);
}

function perMoveHours(value: unknown): number {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid correspondence clock policy');
  }
  const policy = value as Record<string, unknown>;
  if (
    policy.kind !== 'correspondence' ||
    !Number.isInteger(policy.perMoveHours) ||
    typeof policy.perMoveHours !== 'number' ||
    policy.perMoveHours <= 0
  ) {
    throw new Error('Invalid correspondence clock policy');
  }
  return policy.perMoveHours;
}

async function lockedAcceptanceRow(
  client: PoolClient,
  context: AuthorizationContext,
  gameId: string,
): Promise<AcceptanceRow> {
  const house = await client.query(
    `select id from houses where id = $1 and status = 'active' for share`,
    [context.houseId],
  );
  if (house.rowCount !== 1) throw new DomainError('not_found', 'Open seat is unavailable');

  const participants = await client.query<ParticipantRow>(
    `select m.id::text, m.user_id::text
       from memberships m
      where m.house_id = $1 and m.status = 'active'
        and (m.user_id = $3 or m.id in (
          select creator_membership_id from open_seats where house_id = $1 and game_id = $2
        ))
      order by m.id
      for share`,
    [context.houseId, gameId, context.viewerId],
  );
  let actorMembershipId: string | undefined;
  const activeMemberIds = new Set<string>();
  for (const participant of participants.rows) {
    const memberId = stringValue(participant.id, 'membership id');
    activeMemberIds.add(memberId);
    if (stringValue(participant.user_id, 'user id') === context.viewerId) {
      actorMembershipId = memberId;
    }
  }
  if (actorMembershipId === undefined) {
    throw new DomainError('not_found', 'Open seat is unavailable');
  }

  const season = await client.query<{ id: unknown }>(
    `select id::text from seasons where house_id = $1 and state = 'active' for share`,
    [context.houseId],
  );
  const seasonRow = season.rows[0];
  if (seasonRow === undefined) throw new DomainError('not_found', 'Open seat is unavailable');
  const seasonId = stringValue(seasonRow.id, 'Season id');

  const gameResult = await client.query<GameLockRow>(
    `select g.state as game_state, g.white_membership_id::text, g.black_membership_id::text,
            g.clock_policy, g.mode, g.night_id::text
       from games g
      where g.house_id = $1 and g.id = $2 and g.season_id = $3
      for update`,
    [context.houseId, gameId, seasonId],
  );
  const gameRow = gameResult.rows[0];
  if (gameRow === undefined) throw new DomainError('not_found', 'Open seat is unavailable');

  const seatResult = await client.query<SeatLockRow>(
    `select s.state as seat_state, s.creator_membership_id::text,
            s.intended_membership_id::text, s.expires_at
       from open_seats s
      where s.house_id = $1 and s.game_id = $2
      order by s.created_at desc
      limit 1
      for update`,
    [context.houseId, gameId],
  );
  const seatRow = seatResult.rows[0];
  if (seatRow === undefined) throw new DomainError('not_found', 'Open seat is unavailable');
  const creatorMembershipId = stringValue(seatRow.creator_membership_id, 'creator membership id');
  if (!activeMemberIds.has(creatorMembershipId)) {
    throw new DomainError('not_found', 'Open seat is unavailable');
  }

  return { ...gameRow, ...seatRow, actor_membership_id: actorMembershipId };
}

async function acceptInTransaction(
  client: PoolClient,
  context: AuthorizationContext,
  input: GameSeatAcceptanceInput,
): Promise<TransactionResult> {
  const row = await lockedAcceptanceRow(client, context, input.gameId);
  if (row.game_state !== 'waiting' || row.seat_state !== 'open') {
    throw new DomainError('conflict', 'Open seat is already taken');
  }
  const actorMembershipId = stringValue(row.actor_membership_id, 'actor membership id');
  const creatorMembershipId = stringValue(row.creator_membership_id, 'creator membership id');
  const intendedMembershipId = nullableString(row.intended_membership_id, 'intended membership id');
  if (actorMembershipId === creatorMembershipId) {
    throw new AuthorizationDeniedError('A seat creator cannot accept their own Open seat');
  }
  if (intendedMembershipId !== null && intendedMembershipId !== actorMembershipId) {
    throw new AuthorizationDeniedError('Only the intended Member can accept this challenge');
  }
  if (!(row.expires_at instanceof Date) || Number.isNaN(row.expires_at.getTime())) {
    throw new Error('Invalid Game acceptance expiry');
  }
  if (input.acceptedAt.getTime() > row.expires_at.getTime()) {
    await client.query(
      `update open_seats set state = 'expired'
        where game_id = $1 and house_id = $2 and state = 'open'`,
      [input.gameId, context.houseId],
    );
    return { expired: true };
  }

  const priorWhite = nullableString(row.white_membership_id, 'white membership id');
  const priorBlack = nullableString(row.black_membership_id, 'black membership id');
  if ((priorWhite === null) === (priorBlack === null)) {
    throw new Error('Waiting Game must have exactly one occupied seat');
  }
  const whiteMembershipId = priorWhite ?? actorMembershipId;
  const blackMembershipId = priorBlack ?? actorMembershipId;
  const moveDueAt =
    row.mode === 'correspondence'
      ? new Date(input.acceptedAt.getTime() + perMoveHours(row.clock_policy) * 60 * 60 * 1_000)
      : null;
  if (moveDueAt !== null && Number.isNaN(moveDueAt.getTime()))
    throw new Error('Invalid Game move deadline');
  if (row.mode === 'live') {
    const night = await client.query(
      `select 1 from house_nights where id=$1 and house_id=$2 and state='live' for share`,
      [row.night_id, context.houseId],
    );
    if (night.rowCount !== 1) throw new DomainError('conflict', 'Night is no longer live');
  }
  const turnStartedAt =
    row.mode === 'live'
      ? new Date(
          Math.max(
            input.acceptedAt.getTime(),
            (input.startLiveClockAt?.() ?? input.acceptedAt).getTime(),
          ),
        )
      : null;
  if (turnStartedAt !== null && Number.isNaN(turnStartedAt.getTime())) {
    throw new Error('Invalid live Game start time');
  }

  await client.query(
    `update games
        set state = 'active', white_membership_id = $3, black_membership_id = $4,
            move_due_at = $5, turn_started_at = $6
      where id = $1 and house_id = $2 and state = 'waiting'`,
    [input.gameId, context.houseId, whiteMembershipId, blackMembershipId, moveDueAt, turnStartedAt],
  );
  await client.query(
    `update open_seats set state = 'accepted'
      where game_id = $1 and house_id = $2 and state = 'open'`,
    [input.gameId, context.houseId],
  );
  if (turnStartedAt !== null) {
    await enqueueOutboxEvent(
      {
        id: input.startedEventId,
        topic: GAME_STARTED_TOPIC,
        aggregateId: input.gameId,
        sequence: 0n,
        houseId: context.houseId,
        payload: { nightId: row.night_id },
        availableAt: turnStartedAt,
        occurredAt: turnStartedAt,
      },
      client,
    );
  }
  return {
    gameId: input.gameId,
    houseId: context.houseId,
    whiteMembershipId,
    blackMembershipId,
    moveDueAt,
    ...(turnStartedAt === null ? {} : { turnStartedAt }),
    state: 'active',
  };
}

/** Lock and activate one Open seat in a single transaction. */
export class PgGameSeatAcceptanceRepository implements GameSeatAcceptanceRepository {
  constructor(private readonly database: Pool) {}

  async accept(
    context: AuthorizationContext,
    input: GameSeatAcceptanceInput,
  ): Promise<GameSeatAcceptanceResult> {
    const client = await this.database.connect();
    let result: TransactionResult;
    try {
      await client.query('begin');
      result = await acceptInTransaction(client, context, input);
      await client.query('commit');
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw asRetryableTransactionError(error, 'Game seat acceptance transaction must be retried');
    } finally {
      client.release();
    }
    if ('expired' in result) throw new DomainError('not_found', 'Open seat has expired');
    return result;
  }
}
