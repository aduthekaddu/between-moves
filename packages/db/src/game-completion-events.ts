import {
  GAME_ANALYSIS_REQUESTED_TOPIC,
  type FinishedGameReason,
  type FinishedGameResult,
} from '@between-moves/domain';
import { enqueueOutboxEvent, type OutboxTransaction } from './enqueue-outbox-event';

export interface CompletionEventInput {
  readonly gameId: string;
  readonly completedEventId: string;
  readonly analysisEventId: string;
  readonly result: FinishedGameResult;
  readonly resultReason: FinishedGameReason;
  readonly completedAt: Date;
  readonly firstSequence: bigint;
}

/** Completion, scoring, and optional analysis signals share the state transaction. */
export async function enqueueGameCompletionEvents(
  houseId: string,
  input: CompletionEventInput,
  transaction: OutboxTransaction,
): Promise<void> {
  const payload = {
    result: input.result,
    resultReason: input.resultReason,
    completedAt: input.completedAt.toISOString(),
  };
  await enqueueOutboxEvent(
    {
      id: input.completedEventId,
      topic: 'game.completed',
      aggregateId: input.gameId,
      sequence: input.firstSequence,
      houseId,
      payload,
      availableAt: input.completedAt,
      occurredAt: input.completedAt,
    },
    transaction,
  );
  await enqueueOutboxEvent(
    {
      id: input.analysisEventId,
      topic: GAME_ANALYSIS_REQUESTED_TOPIC,
      aggregateId: input.gameId,
      sequence: input.firstSequence + 1n,
      houseId,
      payload,
      availableAt: input.completedAt,
      occurredAt: input.completedAt,
    },
    transaction,
  );
}
