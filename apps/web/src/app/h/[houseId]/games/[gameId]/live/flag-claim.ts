import { useEffect } from 'react';
import { postHouseCommand } from '@/app/_components/house-command';
import { readGame, type BoardStore } from '../board-store';
import { generateClientCommandId } from '../client-command-id';
import type { MoveEntryPosition } from '../move-entry-wire';
import { remainingTime } from './countdown';

const RETRY_MS = 10_000;
const SOONEST_AFTER_REFUSAL_MS = 1_000;

/**
 * [BM-041] A seated Member's board reports the running clock when it reaches zero, so a player who
 * stops moving still loses on time. The server decides. It refuses a claim that comes too early,
 * and the next board read starts this wait again. A board in a background tab reads nothing, so
 * after a refusal this reads the Game itself and waits for the clock that runs now.
 */
export function useFlagClaim(
  houseId: string,
  gameId: string,
  position: MoveEntryPosition,
  dispatch: BoardStore['dispatch'],
): void {
  useEffect(() => {
    if (position.viewerColor === null) return;
    const url = `/api/houses/${encodeURIComponent(houseId)}/games/${encodeURIComponent(gameId)}`;
    let stopped = false;
    let timer: number | undefined;

    function claimAtZero(known: MoveEntryPosition, soonest = 0) {
      const remaining = known.state === 'active' ? remainingTime(known, 0) : null;
      if (remaining === null) return;
      const body = { clientCommandId: generateClientCommandId() };
      timer = window.setTimeout(claim, Math.max(soonest, remaining[known.sideToMove]), body);
    }

    async function claim(body: { readonly clientCommandId: string }) {
      const { ok, status } = await postHouseCommand(`${url}/flag`, { body });
      if (ok) dispatch({ type: 'reconcileWanted', background: true });
      if (ok || stopped) return;
      if (status === 409) {
        const known = await readGame(url);
        if (stopped) return;
        if (known !== null) return claimAtZero(known, SOONEST_AFTER_REFUSAL_MS);
      } else if (status !== 0 && status !== 429 && status < 500) return;
      timer = window.setTimeout(claim, RETRY_MS, body);
    }

    claimAtZero(position);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [dispatch, gameId, houseId, position]);
}
