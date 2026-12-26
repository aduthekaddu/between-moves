import { PermanentOutboxError, type ClaimedOutboxEvent } from '@between-moves/domain';
import { describe, expect, it, vi } from 'vitest';
import { createAnalysisRequestConsumer, dispatchAnalysisJob } from '..';

const now = new Date('2026-09-27T12:00:00Z');
const request = {
  id: 'event-1',
  aggregateId: 'game-1',
  houseId: 'house-1',
  topic: 'game.analysis-requested',
  sequence: 2n,
  payload: {},
  occurredAt: now,
  availableAt: now,
  attempts: 1,
} satisfies ClaimedOutboxEvent;

describe('analysis requests', () => {
  it('enqueues through the application consumer and acknowledges duplicate requests', async () => {
    const enqueue = vi.fn().mockResolvedValueOnce('enqueued').mockResolvedValueOnce('duplicate');
    const consumer = createAnalysisRequestConsumer({
      jobs: { enqueue },
      clock: { now: () => now },
      settings: () => ({ enabled: true, engineVersion: 'v2' }),
    });

    await expect(consumer.consume(request)).resolves.toBe('processed');
    await expect(consumer.consume(request)).resolves.toBe('duplicate');
    expect(enqueue.mock.calls).toEqual(
      Array.from({ length: 2 }, () => [
        {
          eventId: request.id,
          gameId: request.aggregateId,
          houseId: request.houseId,
          engineVersion: 'v2',
          now,
        },
      ]),
    );
  });

  it('acknowledges disabled requests and rejects enabled requests missing a House', async () => {
    const enqueue = vi.fn();
    let enabled = false;
    const consumer = createAnalysisRequestConsumer({
      jobs: { enqueue },
      clock: { now: () => now },
      settings: () => ({ enabled, engineVersion: 'v2' }),
    });
    const missingHouse = { ...request, houseId: null };

    await expect(consumer.consume(missingHouse)).resolves.toBe('processed');
    enabled = true;
    await expect(consumer.consume(missingHouse)).rejects.toThrow(
      new PermanentOutboxError('Analysis event is missing its House'),
    );
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('analysis job dispatch', () => {
  const job = { id: 'job-1', gameId: 'game-1', engineVersion: 'v2', leaseToken: 'lease-1' };

  it('expires exhausted jobs, then submits one lease for two minutes with a three-attempt limit', async () => {
    const expire = vi.fn().mockResolvedValue(2);
    const claim = vi.fn().mockResolvedValue(job);
    const fail = vi.fn();
    const submit = vi.fn().mockResolvedValue(undefined);
    const incrementFailure = vi.fn();

    await expect(
      dispatchAnalysisJob({
        jobs: { expire, claim, fail },
        submit,
        now: () => now,
        metrics: { incrementFailure },
      }),
    ).resolves.toBe('submitted');
    expect(expire).toHaveBeenCalledWith(now, 3);
    expect(claim).toHaveBeenCalledWith(now, new Date('2026-09-27T12:02:00Z'), 3);
    expect(expire).toHaveBeenCalledBefore(claim);
    expect(claim).toHaveBeenCalledBefore(submit);
    expect(incrementFailure).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenCalledExactlyOnceWith(job);
    expect(fail).not.toHaveBeenCalled();
  });

  it('records a failed submission against the claimed token and the retry-time clock', async () => {
    const retryTime = new Date('2026-09-27T12:00:09Z');
    const fail = vi.fn().mockResolvedValue('stale');
    const incrementFailure = vi.fn();

    await expect(
      dispatchAnalysisJob({
        jobs: { expire: async () => 0, claim: async () => job, fail },
        submit: vi.fn().mockRejectedValue(new TypeError('private engine details')),
        now: vi.fn().mockReturnValueOnce(now).mockReturnValueOnce(retryTime),
        metrics: { incrementFailure },
      }),
    ).resolves.toBe('retried');
    expect(fail).toHaveBeenCalledExactlyOnceWith(job.id, job.leaseToken, retryTime, 3, 'TypeError');
    expect(incrementFailure).toHaveBeenCalledOnce();
  });
});
