// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useMinuteClock } from './due-label';

function Clock({ needed }: { readonly needed: boolean }) {
  return <time>{useMinuteClock(needed) ?? 'none'}</time>;
}

it('ticks each minute only while a due time is on the page (#174)', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ now: Date.parse('2026-11-04T12:00:00.000Z') });
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(<Clock needed={false} />));
  expect(vi.getTimerCount()).toBe(0);

  await act(async () => root.render(<Clock needed />));
  await act(async () => vi.advanceTimersByTime(60_000));
  expect(container.textContent).toBe(String(Date.parse('2026-11-04T12:01:00.000Z')));

  await act(async () => root.render(<Clock needed={false} />));
  expect(vi.getTimerCount()).toBe(0);
  await act(async () => root.unmount());
  vi.useRealTimers();
});
