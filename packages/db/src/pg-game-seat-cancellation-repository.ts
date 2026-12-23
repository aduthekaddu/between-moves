import {
  AuthorizationDeniedError,
  DomainError,
  type AuthorizationContext,
  type GameSeatCancellationInput,
  type GameSeatCancellationRepository,
  type GameSeatCancellationResult,
} from '@between-moves/domain';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { asRetryableTransactionError } from './pg-transaction-error';

interface LockedGameRow extends QueryResultRow {
  readonly game_state: unknown;
  readonly actor_membership_id: unknown;
}

interface LockedSeatRow extends QueryResultRow {
  readonly open_seat_id: unknown;
  readonly seat_state: unknown;
  readonly creator_membership_id: unknown;
  readonly intended_membership_id: unknown;
  readonly expires_at: unknown;
}

type CancellationTransactionResult = GameSeatCancellationResult | { readonly expired: true };

function text(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`Invalid Open seat ${field}`);
  return value;
}

async function cancelInTransaction(
  client: PoolClient,
  context: AuthorizationContext,
  input: GameSeatCancellationInput,
): Promise<CancellationTransactionResult> {
  if (Number.isNaN(input.cancelledAt.getTime())) {
    throw new DomainError('validation_failed', 'Open seat cancellation timestamp is invalid');
  }
  const lockedGame = await client.query<LockedGameRow>(
    `select g.state as game_state, actor.id::text as actor_membership_id
       from games g
       join houses h on h.id = g.house_id and h.status = 'active'
       join memberships actor
         on actor.house_id = g.house_id and actor.user_id = $3 and actor.status = 'active'
      where g.house_id = $1 and g.id = $2
      for update of g`,
    [context.houseId, input.gameId, context.viewerId],
  );
  const gameRow = lockedGame.rows[0];
  if (gameRow === undefined) throw new DomainError('not_found', 'Open seat is unavailable');

  const lockedSeat = await client.query<LockedSeatRow>(
    `select os.id::text as open_seat_id, os.state as seat_state,
            os.creator_membership_id::text as creator_membership_id,
            os.intended_membership_id::text as intended_membership_id,
            os.expires_at
       from open_seats os
      where os.house_id = $1 and os.game_id = $2
      order by os.created_at desc
      limit 1
      for update`,
    [context.houseId, input.gameId],
  );
  const seatRow = lockedSeat.rows[0];
  if (seatRow === undefined) throw new DomainError('not_found', 'Open seat is unavailable');

  const actor = text(gameRow.actor_membership_id, 'actor membership id');
  const intended =
    seatRow.intended_membership_id === null
      ? null
      : text(seatRow.intended_membership_id, 'intended membership id');
  const cancelledBy =
    actor === text(seatRow.creator_membership_id, 'creator membership id')
      ? 'creator'
      : intended === actor
        ? 'challenged'
        : null;
  if (cancelledBy === null) {
    throw new AuthorizationDeniedError(
      'Only the Member who opened the seat, or the Member it challenges, can cancel it',
    );
  }
  const result = {
    gameId: input.gameId,
    houseId: context.houseId,
    cancelledBy,
    state: 'cancelled',
  } as const;
  if (seatRow.seat_state === 'cancelled' && gameRow.game_state === 'cancelled') {
    return { ...result, cancelledNow: false };
  }
  if (seatRow.seat_state === 'expired') {
    throw new DomainError('not_found', 'Open seat has expired');
  }
  if (seatRow.seat_state !== 'open' || gameRow.game_state !== 'waiting') {
    throw new DomainError('conflict', 'Open seat is already taken');
  }
  if (!(seatRow.expires_at instanceof Date) || Number.isNaN(seatRow.expires_at.getTime())) {
    throw new Error('Invalid Open seat expiry');
  }
  const openSeatId = text(seatRow.open_seat_id, 'id');
  if (input.cancelledAt.getTime() > seatRow.expires_at.getTime()) {
    await client.query(
      `update open_seats set state = 'expired' where id = $1 and house_id = $2 and state = 'open'`,
      [openSeatId, context.houseId],
    );
    return { expired: true };
  }
  await client.query(
    `update games set state = 'cancelled' where id = $1 and house_id = $2 and state = 'waiting'`,
    [input.gameId, context.houseId],
  );
  await client.query(`update open_seats set state = 'cancelled' where id = $1 and house_id = $2`, [
    openSeatId,
    context.houseId,
  ]);
  return { ...result, cancelledNow: true };
}

/** House-scoped cancellation of one waiting Game and its Open seat. */
export class PgGameSeatCancellationRepository implements GameSeatCancellationRepository {
  constructor(private readonly database: Pool) {}

  async cancel(
    context: AuthorizationContext,
    input: GameSeatCancellationInput,
  ): Promise<GameSeatCancellationResult> {
    const client = await this.database.connect();
    let result: CancellationTransactionResult;
    try {
      await client.query('begin');
      result = await cancelInTransaction(client, context, input);
      await client.query('commit');
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw asRetryableTransactionError(
        error,
        'Game seat cancellation transaction must be retried',
      );
    } finally {
      client.release();
    }
    if ('expired' in result) throw new DomainError('not_found', 'Open seat has expired');
    return result;
  }
}
