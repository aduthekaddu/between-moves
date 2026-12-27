import { expect, it, vi } from 'vitest';
import { GET } from '../app/api/houses/[houseId]/nights/[nightId]/rail/live/route';

const { unsubscribeRail, unsubscribePresence, readEvents } = vi.hoisted(() => ({
  unsubscribeRail: vi.fn(),
  unsubscribePresence: vi.fn(),
  readEvents: vi.fn(async () => []),
}));
vi.mock('@/modules/nights/rail', () => ({
  getNightRail: async () => ({ presence: [] }),
  nightRailStreamDependencies: () => ({
    fanout: { subscribe: () => unsubscribeRail },
    presenceStore: {
      readPublic: async () => ({ members: [] }),
      subscribe: () => unsubscribePresence,
    },
    events: { claim: () => true, read: readEvents },
    metrics: { setPresenceCount: () => undefined },
  }),
}));

function openRail(signal: AbortSignal): Promise<Response> {
  return GET(new Request('https://app.example.test/rail/live', { signal }), {
    params: Promise.resolve({
      houseId: '01941f29-7c00-7000-8000-000000000201',
      nightId: '01941f29-7c00-7000-8000-000000000901',
    }),
  });
}

it('releases both subscriptions and timers when the Night rail request aborts', async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const response = await openRail(controller.signal);
    const reader = response.body!.getReader();
    await reader.read();
    controller.abort();
    expect(unsubscribeRail).toHaveBeenCalledOnce();
    expect(unsubscribePresence).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    await expect(reader.read()).resolves.toMatchObject({ done: true });
  } finally {
    vi.useRealTimers();
  }
});

it('reads this Night events as the stream opens and stops reading once it closes', async () => {
  vi.useFakeTimers();
  readEvents.mockClear();
  try {
    const controller = new AbortController();
    const response = await openRail(controller.signal);
    const reader = response.body!.getReader();
    await reader.read();
    expect(readEvents).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(readEvents).toHaveBeenCalledTimes(3);
    controller.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(readEvents).toHaveBeenCalledTimes(3);
    await reader.cancel();
  } finally {
    vi.useRealTimers();
  }
});
