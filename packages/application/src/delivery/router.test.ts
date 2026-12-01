import type { ClaimedOutboxEvent, OutboxConsumer } from '@between-moves/domain';
import { expect, it, vi } from 'vitest';
import { createOutboxRouter } from './router';

const time = new Date('2026-09-27T12:00:00Z');
const event = {
  id: 'event-1',
  aggregateId: 'game-1',
  houseId: 'house-1',
  topic: 'game.completed',
  sequence: 1n,
  payload: {},
  occurredAt: time,
  availableAt: time,
  attempts: 1,
} satisfies ClaimedOutboxEvent;

it('runs every consumer in order and reports processed if any consumer processed the event', async () => {
  const attendance = vi.fn<OutboxConsumer['consume']>().mockResolvedValue('duplicate');
  const scoring = vi
    .fn<OutboxConsumer['consume']>()
    .mockResolvedValueOnce('processed')
    .mockResolvedValue('duplicate');
  const realtime = vi.fn<OutboxConsumer['consume']>().mockResolvedValue('duplicate');
  const fallback = vi.fn<OutboxConsumer['consume']>().mockResolvedValue('processed');
  const router = createOutboxRouter(
    new Map([
      [event.topic, [{ consume: attendance }, { consume: scoring }, { consume: realtime }]],
    ]),
    { consume: fallback },
  );

  await expect(router.consume(event)).resolves.toBe('processed');
  expect(attendance).toHaveBeenCalledBefore(scoring);
  expect(scoring).toHaveBeenCalledBefore(realtime);
  await expect(router.consume(event)).resolves.toBe('duplicate');
  expect(realtime).toHaveBeenCalledTimes(2);
  expect(fallback).not.toHaveBeenCalled();
});

it('stops on a failed consumer and uses the fallback for unmapped topics', async () => {
  const error = new TypeError('synthetic failure');
  const scoring = vi.fn<OutboxConsumer['consume']>().mockRejectedValue(error);
  const realtime = vi.fn<OutboxConsumer['consume']>();
  const fallback = vi.fn<OutboxConsumer['consume']>().mockResolvedValue('processed');
  const router = createOutboxRouter(
    new Map([[event.topic, [{ consume: scoring }, { consume: realtime }]]]),
    { consume: fallback },
  );

  await expect(router.consume(event)).rejects.toBe(error);
  expect(realtime).not.toHaveBeenCalled();
  expect(fallback).not.toHaveBeenCalled();
  const unknown = { ...event, topic: '__proto__' };
  await expect(router.consume(unknown)).resolves.toBe('processed');
  expect(fallback).toHaveBeenCalledExactlyOnceWith(unknown);
});
