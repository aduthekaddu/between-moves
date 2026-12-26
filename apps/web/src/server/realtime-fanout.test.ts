import { describe, expect, it, vi } from 'vitest';
import { RealtimeNightFanout } from './realtime-fanout';

const envelope = {
  id: '01941f29-7c00-7000-8000-000000000501',
  channel: 'n'.repeat(22),
  name: 'game.move-accepted',
  sequence: '2',
  data: { aggregateId: '01941f29-7c00-7000-8000-000000000801', san: 'e5' },
  occurredAt: '2026-09-04T14:00:00.000Z',
};

describe('Realtime Night fan-out', () => {
  it('[BM-038] delivers once per event ID to Night subscribers', () => {
    const fanout = new RealtimeNightFanout();
    const nightId = '01941f29-7c00-7000-8000-000000000901';
    const listener = vi.fn();
    const unsubscribe = fanout.subscribe(nightId, listener);

    expect(fanout.publish(nightId, envelope)).toBe('published');
    expect(fanout.publish(nightId, envelope)).toBe('duplicate');
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith(envelope);

    unsubscribe();
    expect(
      fanout.publish(nightId, { ...envelope, id: '01941f29-7c00-7000-8000-000000000502' }),
    ).toBe('published');
    expect(listener).toHaveBeenCalledOnce();
  });

  it('[BM-043] delivers Game updates to Game subscribers without a Night', () => {
    const fanout = new RealtimeNightFanout();
    const listener = vi.fn();
    const unsubscribe = fanout.subscribeGame(envelope.channel, listener);
    expect(fanout.publish(null, envelope)).toBe('published');
    expect(listener).toHaveBeenCalledWith(envelope);
    unsubscribe();
    fanout.publish(null, { ...envelope, id: '01941f29-7c00-7000-8000-000000000503' });
    expect(listener).toHaveBeenCalledOnce();
  });

  it('[BM-028] delivers draw offer changes to Game subscribers but not chat to them', () => {
    const fanout = new RealtimeNightFanout();
    const listener = vi.fn();
    fanout.subscribeGame(envelope.channel, listener);
    const offered = {
      ...envelope,
      id: '01941f29-7c00-7000-8000-000000000504',
      name: 'game.draw-offer-changed',
      data: { aggregateId: envelope.data.aggregateId, change: 'offered' },
    };

    fanout.publish(null, offered);
    fanout.publish(null, {
      ...envelope,
      id: '01941f29-7c00-7000-8000-000000000505',
      name: 'night.chat-posted',
    });
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith(offered);
  });

  it('removes failed listeners and delivers the same event to the rest of both channels', () => {
    const fanout = new RealtimeNightFanout();
    const disconnected = vi.fn(() => {
      throw new TypeError('Stream closed');
    });
    const rail = vi.fn();
    const game = vi.fn();
    fanout.subscribe('night', disconnected);
    fanout.subscribe('night', rail);
    fanout.subscribeGame(envelope.channel, disconnected);
    fanout.subscribeGame(envelope.channel, game);
    expect(fanout.publish('night', envelope)).toBe('published');
    expect(fanout.publish('night', envelope)).toBe('duplicate');
    const next = { ...envelope, id: 'next' };
    fanout.publish('night', next);
    expect(disconnected).toHaveBeenCalledTimes(2);
    expect(rail.mock.calls).toEqual([[envelope], [next]]);
    expect(game.mock.calls).toEqual([[envelope], [next]]);
  });

  it('deduplicates recent events and forgets old IDs after 10,000 deliveries', () => {
    const fanout = new RealtimeNightFanout();
    fanout.publish('night', envelope);
    for (let i = 1; i <= 10_000; i++) {
      fanout.publish('night', { ...envelope, id: String(i) });
    }
    expect(fanout.publish('night', { ...envelope, id: '10000' })).toBe('duplicate');
    expect(fanout.publish('night', { ...envelope, id: '1' })).toBe('duplicate');
    expect(fanout.publish('night', envelope)).toBe('published');
  });
});
