import type { OutboxConsumer, OutboxConsumeResult } from '@between-moves/domain';

export function createOutboxRouter(
  routes: ReadonlyMap<string, readonly OutboxConsumer[]>,
  fallback: OutboxConsumer,
): OutboxConsumer {
  return {
    async consume(event) {
      const consumers = routes.get(event.topic);
      if (!consumers?.length) return fallback.consume(event);

      let outcome: OutboxConsumeResult = 'duplicate';
      for (const consumer of consumers) {
        if ((await consumer.consume(event)) === 'processed') outcome = 'processed';
      }
      return outcome;
    },
  };
}
