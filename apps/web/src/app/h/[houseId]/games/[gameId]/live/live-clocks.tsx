'use client';

import { useEffect, useState } from 'react';
import type { MoveEntryPosition } from '../move-entry-wire';
import { formatClock, remainingTime } from './countdown';

/**
 * Milliseconds since this server snapshot arrived. It wakes when the shown second changes, never
 * uses the client's wall clock, and sleeps while the tab is hidden or the clock is at zero.
 */
function useElapsed(position: MoveEntryPosition): number {
  const [reading, setReading] = useState({ position, elapsed: 0 });
  useEffect(() => {
    if (position.state !== 'active') return;
    const receivedAt = performance.now();
    let timer: number | undefined;
    const wakeAtNextSecond = (elapsed: number) => {
      const left = remainingTime(position, elapsed)?.[position.sideToMove] ?? 0;
      if (left > 0 && document.visibilityState === 'visible') {
        timer = window.setTimeout(tick, left % 1000 || 1000);
      }
    };
    const tick = () => {
      window.clearTimeout(timer);
      const elapsed = performance.now() - receivedAt;
      setReading({ position, elapsed });
      wakeAtNextSecond(elapsed);
    };
    wakeAtNextSecond(0);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [position]);
  return reading.position === position ? reading.elapsed : 0;
}

export function LiveClocks({ position }: { readonly position: MoveEntryPosition }) {
  const elapsed = useElapsed(position);
  const remaining = remainingTime(position, elapsed);
  if (remaining === null) return null;
  const colors =
    position.viewerColor === 'black'
      ? (['black', 'white'] as const)
      : (['white', 'black'] as const);
  return (
    <div className="live-clocks" aria-label="Game clocks">
      {colors.map((color) => {
        const running = position.state === 'active' && position.sideToMove === color;
        return (
          <div key={color} className="live-clock" data-running={running}>
            <div className="live-clock__player">
              <span>
                {color === 'white' ? 'White' : 'Black'} · {position[color].name}
              </span>
              <span className="live-clock__turn">
                {running ? 'To move' : position.state === 'completed' ? 'Final' : 'Waiting'}
              </span>
            </div>
            <span
              role="timer"
              aria-live="off"
              aria-label={`${color === 'white' ? 'White' : 'Black'} time remaining`}
              data-testid={`${color}-clock`}
            >
              {formatClock(remaining[color])}
            </span>
          </div>
        );
      })}
    </div>
  );
}
