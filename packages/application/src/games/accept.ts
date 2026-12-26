import type {
  AcceptGameSeatRequest,
  GameSeatAcceptanceDependencies,
  GameSeatAcceptanceResult,
} from '@between-moves/domain';
import { retryTransaction } from '../shared/retry-transaction';

export async function acceptGameSeat(
  request: AcceptGameSeatRequest,
  dependencies: GameSeatAcceptanceDependencies,
): Promise<GameSeatAcceptanceResult> {
  const context = await dependencies.authorizeHouseAction(
    { kind: 'create_or_join_game' },
    request.houseId,
    request.viewer,
  );
  const input = {
    gameId: request.gameId,
    acceptedAt: dependencies.clock.now(),
    startedEventId: dependencies.ids.generate(),
    startLiveClockAt: () => dependencies.clock.now(),
  };
  return retryTransaction(() => dependencies.acceptances.accept(context, input));
}
