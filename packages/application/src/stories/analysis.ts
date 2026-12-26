import { PermanentOutboxError, type Clock, type OutboxConsumer } from '@between-moves/domain';

interface AnalysisRequestDependencies {
  readonly jobs: {
    enqueue(input: {
      eventId: string;
      gameId: string;
      houseId: string;
      engineVersion: string;
      now: Date;
    }): Promise<'enqueued' | 'duplicate'>;
  };
  readonly clock: Clock;
  readonly settings: () => { enabled: boolean; engineVersion: string };
}

export function createAnalysisRequestConsumer(
  dependencies: AnalysisRequestDependencies,
): OutboxConsumer {
  return {
    async consume(event) {
      const { enabled, engineVersion } = dependencies.settings();
      const now = dependencies.clock.now();
      if (!enabled) return 'processed';
      if (event.houseId === null) {
        throw new PermanentOutboxError('Analysis event is missing its House');
      }
      const outcome = await dependencies.jobs.enqueue({
        eventId: event.id,
        gameId: event.aggregateId,
        houseId: event.houseId,
        engineVersion,
        now,
      });
      return outcome === 'enqueued' ? 'processed' : 'duplicate';
    },
  };
}

export interface AnalysisSubmission {
  readonly id: string;
  readonly gameId: string;
  readonly engineVersion: string;
  readonly leaseToken: string;
}

interface AnalysisDispatchDependencies {
  readonly jobs: {
    expire(now: Date, maxAttempts: number): Promise<number>;
    claim(now: Date, leaseUntil: Date, maxAttempts: number): Promise<AnalysisSubmission | null>;
    fail(
      jobId: string,
      leaseToken: string,
      now: Date,
      maxAttempts: number,
      error: string,
    ): Promise<'processed' | 'duplicate' | 'stale'>;
  };
  readonly submit: (job: AnalysisSubmission) => Promise<void>;
  readonly now: () => Date;
  readonly metrics: { incrementFailure(): void };
}

const MAX_ATTEMPTS = 3;
const LEASE_MS = 120_000;

export async function dispatchAnalysisJob(
  dependencies: AnalysisDispatchDependencies,
): Promise<'idle' | 'submitted' | 'retried'> {
  const start = dependencies.now();
  const expired = await dependencies.jobs.expire(start, MAX_ATTEMPTS);
  for (let index = 0; index < expired; index += 1) dependencies.metrics.incrementFailure();
  const job = await dependencies.jobs.claim(
    start,
    new Date(start.getTime() + LEASE_MS),
    MAX_ATTEMPTS,
  );
  if (!job) return 'idle';
  try {
    await dependencies.submit(job);
    return 'submitted';
  } catch (error) {
    dependencies.metrics.incrementFailure();
    await dependencies.jobs.fail(
      job.id,
      job.leaseToken,
      dependencies.now(),
      MAX_ATTEMPTS,
      error instanceof Error ? error.name : 'EngineUnavailable',
    );
    return 'retried';
  }
}
