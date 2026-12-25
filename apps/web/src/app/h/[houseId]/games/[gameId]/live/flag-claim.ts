import { useEffect } from 'react';
import { postHouseCommand } from '@/app/_components/house-command';
import type { BoardStore } from '../board-store';
import { generateClientCommandId } from '../client-command-id';
import type { MoveEntryPosition } from '../move-entry-wire';
import { remainingTime } from './countdown';

const RETRY_MS = 3_000;

/**
 * [BM-041] A seated Member's board reports the running clock when it reaches zero, so a player who
 * stops moving still loses on time. The server decides. It refuses a claim that comes too early,
 * and the next board read starts this wait again. A claim that got no answer is sent again from
 * here, because a board in a background tab reads nothing.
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
    const url = `/api/houses/${encodeURIComponent(houseId)}/games/${encodeURIComponent(gameId)}/flag`;
    const body = { clientCommandId: generateClientCommandId() };
    let stopped = false;
    let timer = window.setTimeout(claim, remaining[position.sideToMove]);
    async function claim() {
      const outcome = await postHouseCommand(url, { body });
      if (outcome.ok) dispatch({ type: 'reconcileWanted', background: true });
      else if (!stopped && (outcome.status === 0 || outcome.status >= 500)) {
        timer = window.setTimeout(claim, RETRY_MS);
      }
    }
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [dispatch, gameId, houseId, position]);
}
