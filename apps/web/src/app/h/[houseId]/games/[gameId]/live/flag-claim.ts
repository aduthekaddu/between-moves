import { useEffect, useRef } from 'react';
import { postHouseCommand } from '@/app/_components/house-command';
import { readGame, type BoardStore } from '../board-store';
import { generateClientCommandId } from '../client-command-id';
import type { MoveEntryPosition } from '../move-entry-wire';
import { remainingTime } from './countdown';

const REQUEST_TIMEOUT_MS = 10_000;
const RETRY_MS = 10_000;
const SOONEST_AFTER_REFUSAL_MS = 1_000;

/**
 * [BM-041] A seated Member's board reports the running clock when it reaches zero, so a player who
 * stops moving still loses on time. The server decides. It refuses a claim that comes too early,
 * and this reads the Game and waits for the clock that runs now. Same-version serverNow polls do
 * not reset an in-flight claim or retry backoff.
 */
export function useFlagClaim(
  houseId: string,
  gameId: string,
  position: MoveEntryPosition,
  dispatch: BoardStore['dispatch'],
): void {
  const latest = useRef(position);
  const tighten = useRef<((known: MoveEntryPosition) => void) | null>(null);
  useEffect(() => {
    latest.current = position;
  });
  const hasServerNow = position.serverNow !== undefined;
  const turnStartedAt = position.liveClock?.turnStartedAt ?? null;
  const whiteMs = position.liveClock?.whiteMs ?? null;
  const blackMs = position.liveClock?.blackMs ?? null;

  useEffect(() => {
    const initial = latest.current;
    if (initial.viewerColor === null || initial.state !== 'active') return;
    const url = `/api/houses/${encodeURIComponent(houseId)}/games/${encodeURIComponent(gameId)}`;
    let stopped = false;
    let waitingForZero = false;
    let scheduledAt = Number.POSITIVE_INFINITY;
    let timer: number | undefined;
    let inFlight: AbortController | undefined;

    function claimAtZero(known: MoveEntryPosition, soonest = 0, initialWait = false) {
      const remaining = known.state === 'active' ? remainingTime(known, 0) : null;
      if (remaining === null) return;
      const delay = Math.max(soonest, remaining[known.sideToMove]);
      const body = { clientCommandId: generateClientCommandId() };
      waitingForZero = initialWait;
      scheduledAt = Date.now() + delay;
      timer = window.setTimeout(claim, delay, body);
    }

    async function claim(body: { readonly clientCommandId: string }) {
      waitingForZero = false;
      const controller = new AbortController();
      inFlight = controller;
      const deadline = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      let outcome: Awaited<ReturnType<typeof postHouseCommand>>;
      try {
        outcome = await postHouseCommand(`${url}/flag`, { body, signal: controller.signal });
      } finally {
        window.clearTimeout(deadline);
        if (inFlight === controller) inFlight = undefined;
      }
      const { ok, status, retryAfterSeconds } = outcome;
      if (ok) dispatch({ type: 'reconcileWanted', background: true });
      if (ok || stopped) return;
      if (status === 409) {
        const known = await readGame(url);
        if (stopped) return;
        if (known !== null) return claimAtZero(known, SOONEST_AFTER_REFUSAL_MS);
      } else if (status !== 0 && status !== 429 && status < 500) return;
      const retryMs =
        status === 429 && retryAfterSeconds !== undefined
          ? Math.max(SOONEST_AFTER_REFUSAL_MS, retryAfterSeconds * 1_000)
          : RETRY_MS;
      timer = window.setTimeout(claim, retryMs, body);
    }

    tighten.current = (known) => {
      if (stopped || !waitingForZero) return;
      const remaining = known.state === 'active' ? remainingTime(known, 0) : null;
      if (remaining === null) return;
      const delay = remaining[known.sideToMove];
      if (Date.now() + delay >= scheduledAt) return;
      window.clearTimeout(timer);
      claimAtZero(known, 0, true);
    };

    claimAtZero(initial, 0, true);
    return () => {
      stopped = true;
      tighten.current = null;
      window.clearTimeout(timer);
      inFlight?.abort();
    };
  }, [
    blackMs,
    dispatch,
    gameId,
    hasServerNow,
    houseId,
    position.sideToMove,
    position.state,
    position.version,
    position.viewerColor,
    turnStartedAt,
    whiteMs,
  ]);

  useEffect(() => {
    if (position.serverNow !== undefined) tighten.current?.(latest.current);
  }, [position.serverNow]);
}
