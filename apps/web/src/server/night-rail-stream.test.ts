import { expect, it, vi } from 'vitest';
import { GET } from '../app/api/houses/[houseId]/nights/[nightId]/rail/live/route';
import type { NightRailEventFeed } from './night-rail-event-feed';
import { nightRailStream } from './night-rail-stream';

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

it("reads this Night's events as the stream opens and stops reading once it closes", async () => {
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

function openStream(signal: AbortSignal, events: NightRailEventFeed): ReadableStream<Uint8Array> {
  return nightRailStream(
    signal,
    {
      houseId: '01941f29-7c00-7000-8000-000000000201',
      nightId: '01941f29-7c00-7000-8000-000000000901',
      presence: [],
    },
    {
      fanout: { subscribe: () => () => undefined },
      presenceStore: {
        read: async () => ({ members: [] }),
        enter: async () => ({ members: [] }),
        leave: async () => ({ members: [] }),
        readPublic: async () => ({ members: [] }),
      },
      events,
      metrics: { setPresenceCount: () => undefined },
    },
  );
}

it('keeps the stream open when a read fails and reads again on the next beat', async () => {
  vi.useFakeTimers();
  const read = vi
    .fn<NightRailEventFeed['read']>()
    .mockRejectedValueOnce(new Error('The database is unreachable.'))
    .mockResolvedValue([]);
  const escaped: unknown[] = [];
  const onEscape = (reason: unknown) => escaped.push(reason);
  process.on('unhandledRejection', onEscape);
  try {
    const reader = openStream(new AbortController().signal, {
      claim: () => true,
      read,
    }).getReader();
    await reader.read();
    await vi.advanceTimersByTimeAsync(2_000);
    await new Promise(process.nextTick);

    expect(read).toHaveBeenCalledTimes(2);
    // A rejection that escapes the read would reach the runtime, not just this stream.
    expect(escaped).toEqual([]);
    await expect(Promise.race([reader.read(), Promise.resolve('still open')])).resolves.toBe(
      'still open',
    );
    await reader.cancel();
  } finally {
    process.off('unhandledRejection', onEscape);
    vi.useRealTimers();
  }
});

it('starts no second read while one is still in flight', async () => {
  vi.useFakeTimers();
  let release = () => undefined as void;
  const read = vi.fn<NightRailEventFeed['read']>(
    () => new Promise((resolve) => (release = () => resolve([]))),
  );
  try {
    const reader = openStream(new AbortController().signal, {
      claim: () => true,
      read,
    }).getReader();
    await reader.read();
    await vi.advanceTimersByTimeAsync(6_000);

    expect(read).toHaveBeenCalledOnce();

    release();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(read).toHaveBeenCalledTimes(2);
    await reader.cancel();
  } finally {
    vi.useRealTimers();
  }
});
