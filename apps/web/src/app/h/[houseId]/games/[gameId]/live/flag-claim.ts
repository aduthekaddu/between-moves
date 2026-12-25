import { useEffect } from 'react';
import { postHouseCommand } from '@/app/_components/house-command';
import type { BoardStore } from '../board-store';
import { generateClientCommandId } from '../client-command-id';
import type { MoveEntryPosition } from '../move-entry-wire';
import { remainingTime } from './countdown';

/**
 * [BM-041] A seated Member's board reports the running clock when it reaches zero, so a player who
 * stops moving still loses on time. The server decides. It refuses a claim that comes too early,
 * and the next board read starts this wait again.
 */
export function useFlagClaim(
  houseId: string,
  gameId: string,
  position: MoveEntryPosition,
  dispatch: BoardStore['dispatch'],
): void {
  useEffect(() => {
    if (position.viewerColor === null || position.state !== 'active') return;
    const remaining = remainingTime(position, 0);
    if (remaining === null) return;
    const timer = window.setTimeout(async () => {
      const outcome = await postHouseCommand(
        `/api/houses/${encodeURIComponent(houseId)}/games/${encodeURIComponent(gameId)}/flag`,
        { body: { clientCommandId: generateClientCommandId() } },
      );
      if (outcome.ok) dispatch({ type: 'reconcileWanted', background: true });
    }, remaining[position.sideToMove]);
    return () => window.clearTimeout(timer);
  }, [dispatch, gameId, houseId, position]);
}
