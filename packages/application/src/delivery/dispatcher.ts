import {
  OUTBOX_MAX_ATTEMPTS,
  PermanentOutboxError,
  RetriableOutboxError,
  type ClaimedOutboxEvent,
  type DeliveryPorts,
  type OutboxConsumer,
  type OutboxMetrics,
  type OutboxRepository,
} from '@between-moves/domain';

const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_LEASE_MS = 45_000;
const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 300_000;

export interface OutboxDispatcherOptions extends DeliveryPorts {
  readonly batchSize?: number;
  readonly canStart?: () => boolean;
  readonly leaseDurationMs?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly maxAttempts?: number;
}

export interface DispatchSummary {
  readonly claimed: number;
  readonly sent: number;
  readonly retried: number;
  readonly failed: number;
}

export interface OutboxDispatcher {
  dispatchBatch(): Promise<DispatchSummary>;
  dispatchAvailable(maxBatches?: number): Promise<DispatchSummary>;
}

interface DispatcherConfig {
  readonly repository: OutboxRepository;
  readonly consumer: OutboxConsumer;
  readonly metrics: OutboxMetrics;
  readonly clock: DeliveryPorts['clock'];
  readonly batchSize: number;
  readonly leaseDurationMs: number;
  readonly retryBaseDelayMs: number;
  readonly retryMaxDelayMs: number;
  readonly maxAttempts: number;
}

function add(left: DispatchSummary, right: DispatchSummary): DispatchSummary {
  return {
    claimed: left.claimed + right.claimed,
    sent: left.sent + right.sent,
    retried: left.retried + right.retried,
    failed: left.failed + right.failed,
  };
}

function retryAt(event: ClaimedOutboxEvent, now: Date, config: DispatcherConfig): Date {
  const exponential = config.retryBaseDelayMs * 2 ** Math.max(0, event.attempts - 1);
  return new Date(now.getTime() + Math.min(exponential, config.retryMaxDelayMs));
}

function retainedError(error: unknown): string {
  if (error instanceof PermanentOutboxError || error instanceof RetriableOutboxError) {
    const message = error.message.trim();
    return (message.length > 0 ? message : error.name).slice(0, 2_000);
  }
  if (error instanceof Error) return error.name.trim() || 'Error';
  return 'UnknownError';
}

async function recordOutboxAge(config: DispatcherConfig, now: Date): Promise<void> {
  const oldest = await config.repository.oldestUnsentCreatedAt();
  const age = oldest ? Math.max(0, (now.getTime() - oldest.getTime()) / 1_000) : 0;
  config.metrics.setOutboxAgeSeconds(age);
}

async function dispatchOne(
  event: ClaimedOutboxEvent,
  config: DispatcherConfig,
): Promise<DispatchSummary> {
  try {
    await config.consumer.consume(event);
  } catch (error) {
    const now = config.clock.now();
    const failure = retainedError(error);
    if (error instanceof PermanentOutboxError || event.attempts >= config.maxAttempts) {
      const failed = await config.repository.markFailed(event, now, failure);
      return { claimed: 1, sent: 0, retried: 0, failed: Number(failed) };
    }
    const retried = await config.repository.releaseForRetry(
      event,
      retryAt(event, now, config),
      failure,
    );
    if (retried) config.metrics.incrementOutboxRetry();
    return { claimed: 1, sent: 0, retried: Number(retried), failed: 0 };
  }
  // The delivery is done, so an error here is no delivery failure: it surfaces, and the lease ends.
  const sent = await config.repository.markSent(event, config.clock.now());
  return { claimed: 1, sent: Number(sent), retried: 0, failed: 0 };
}

/** DR-DELIV-01/03 orchestrates at-least-once delivery without concrete I/O. */
export function createOutboxDispatcher(options: OutboxDispatcherOptions): OutboxDispatcher {
  const config: DispatcherConfig = {
    repository: options.repository,
    consumer: options.consumer,
    metrics: options.metrics,
    clock: options.clock,
    batchSize: options.batchSize ?? DEFAULT_BATCH_SIZE,
    leaseDurationMs: options.leaseDurationMs ?? DEFAULT_LEASE_MS,
    retryBaseDelayMs: options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_MS,
    retryMaxDelayMs: options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_MS,
    maxAttempts: options.maxAttempts ?? OUTBOX_MAX_ATTEMPTS,
  };

  const canStart = options.canStart ?? (() => true);

  async function dispatchBatch(): Promise<DispatchSummary> {
    await recordOutboxAge(config, config.clock.now());
    let summary: DispatchSummary = { claimed: 0, sent: 0, retried: 0, failed: 0 };
    while (summary.claimed < config.batchSize && canStart()) {
      const now = config.clock.now();
      const [event] = await config.repository.claimBatch({
        now,
        leaseUntil: new Date(now.getTime() + config.leaseDurationMs),
        limit: 1,
        maxAttempts: config.maxAttempts,
      });
      if (!event) break;
      summary = add(summary, await dispatchOne(event, config));
    }
    return summary;
  }

  async function dispatchAvailable(maxBatches = 20): Promise<DispatchSummary> {
    let total: DispatchSummary = { claimed: 0, sent: 0, retried: 0, failed: 0 };
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const current = await dispatchBatch();
      total = add(total, current);
      if (current.claimed < config.batchSize || !canStart()) break;
    }
    return total;
  }

  return { dispatchBatch, dispatchAvailable };
}
