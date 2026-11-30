import {
  NUDGE_DUE_TOPIC,
  PermanentOutboxError,
  type ClaimedOutboxEvent,
} from '@between-moves/domain';
import { FakeClock } from '@between-moves/domain/testing';
import { expect, it, vi } from 'vitest';
import { createNudgeEmailConsumer } from './nudge-email';

const { retryWindowMs } = vi.hoisted(() => ({ retryWindowMs: 60 * 60 * 1_000 }));
vi.mock('./email', () => ({ EMAIL_PROVIDER_RETRY_WINDOW_MS: retryWindowMs }));

it('stops retrying Nudges at the email provider cutoff', async () => {
  const occurredAt = new Date('2026-09-15T12:00:00.000Z');
  const event: ClaimedOutboxEvent = {
    id: '01941f29-7c00-7000-8000-000000000301',
    topic: NUDGE_DUE_TOPIC,
    aggregateId: '01941f29-7c00-7000-8000-000000000302',
    sequence: 1n,
    houseId: '01941f29-7c00-7000-8000-000000000303',
    payload: { stage: 'overdue' },
    attempts: 2,
    availableAt: occurredAt,
    occurredAt,
  };
  const clock = new FakeClock(occurredAt);
  const gate = { pass: vi.fn(async () => null) };
  const consumer = createNudgeEmailConsumer({
    clock,
    gate,
    sender: { sendNudge: vi.fn() },
    metrics: { incrementNudgeEnqueue: vi.fn(), incrementNudgeSend: vi.fn() },
  });

  clock.advance(retryWindowMs - 1);
  await expect(consumer.consume(event)).resolves.toBe('processed');

  clock.advance(1);
  await expect(consumer.consume(event)).rejects.toBeInstanceOf(PermanentOutboxError);
  expect(gate.pass).toHaveBeenCalledOnce();
});
