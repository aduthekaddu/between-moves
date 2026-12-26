import { expect, it, vi } from 'vitest';
import { GET } from '../app/api/houses/[houseId]/nights/[nightId]/rail/live/route';

const { unsubscribeRail, unsubscribePresence } = vi.hoisted(() => ({
  unsubscribeRail: vi.fn(),
  unsubscribePresence: vi.fn(),
}));
vi.mock('@/modules/nights/rail', () => ({ getNightRail: async () => ({ presence: [] }) }));
vi.mock('@/modules/nights/presence', () => ({
  getNightPresenceStore: () => ({ subscribe: () => unsubscribePresence }),
}));
vi.mock('@/server/realtime-fanout', () => ({
  getRealtimeNightFanout: () => ({ subscribe: () => unsubscribeRail }),
}));

it('releases both subscriptions and timers when the Night rail request aborts', async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const response = await GET(
      new Request('https://app.example.test/rail/live', { signal: controller.signal }),
      {
        params: Promise.resolve({
          houseId: '01941f29-7c00-7000-8000-000000000201',
          nightId: '01941f29-7c00-7000-8000-000000000901',
        }),
      },
    );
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
