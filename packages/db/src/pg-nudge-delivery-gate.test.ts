import { PermanentOutboxError, type ClaimedOutboxEvent } from '@between-moves/domain';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { PgNudgeDeliveryGate } from './pg-nudge-delivery-gate';

const now = new Date('2026-09-15T12:00:00.000Z');
const event: ClaimedOutboxEvent = {
  id: 'event',
  topic: 'nudge.due',
  aggregateId: 'game',
  sequence: 1n,
  houseId: 'house',
  payload: { recipientMembershipId: 'membership', ply: 7, stage: 'overdue' },
  attempts: 1,
  availableAt: now,
  occurredAt: now,
};

it.each([
  ['no recipient', { ply: 7, stage: 'overdue' }],
  ['a negative ply', { ...event.payload, ply: -1 }],
  ['an unknown stage', { ...event.payload, stage: 'soon' }],
])('[BM-029] parks a Nudge event with %s before any read', async (_case, payload) => {
  const query = vi.fn();
  const gate = new PgNudgeDeliveryGate({ query } as unknown as Pool);

  await expect(gate.pass({ ...event, payload }, now)).rejects.toThrow(
    new PermanentOutboxError('Invalid Nudge outbox event'),
  );
  expect(query).not.toHaveBeenCalled();
});
