import {
  AesGcmMagicLinkDeliveryCodec,
  AesGcmInvitationEmailDeliveryCodec,
  generateUuidV7,
  HmacRealtimeChannelResolver,
  HttpRealtimePublisher,
  IdempotentLoggingConsumer,
  ResendMagicLinkEmailSender,
  ResendInvitationEmailSender,
  ResendNudgeEmailSender,
  SystemClock,
} from '@between-moves/adapters';
import {
  createAnalysisRequestConsumer,
  createClosingBookConsumer,
  createLiveGameAttendanceConsumer,
  createMagicLinkEmailConsumer,
  createEmailDeliveryConsumer,
  createInvitationEmailConsumer,
  createNudgeDispatcher,
  createNudgeEmailConsumer,
  createOutboxDispatcher,
  createOutboxRouter,
  createRealtimePublishConsumer,
  createSeasonScoringConsumer,
  dispatchAnalysisJob,
  MAGIC_LINK_EMAIL_TOPIC,
  REALTIME_PUBLISH_TOPIC_SET,
  repairClosingBooks,
  type DispatchSummary,
  type NudgeDispatchSummary,
} from '@between-moves/application';
import {
  createDatabase,
  PgAnalysisJobRepository,
  PgClosingBookRepository,
  PgInvitationEmailDeliveryGate,
  PgNightAttendanceRepository,
  PgNudgeDeliveryGate,
  PgNudgeRepository,
  PgOutboxRepository,
  PgSeasonScoringRepository,
} from '@between-moves/db';
import {
  GAME_ANALYSIS_REQUESTED_TOPIC,
  GAME_COMPLETED_TOPIC,
  INVITATION_EMAIL_TOPIC,
  NIGHT_ATTENDANCE_QUALIFIED_TOPIC,
  NUDGE_DUE_TOPIC,
  PUZZLE_PUBLISHED_SCORING_TOPIC,
  SEASON_CLOSING_TOPIC,
  type OutboxConsumer,
} from '@between-moves/domain';
import {
  createDeliveryMetricStubs,
  createAnalysisMetricStubs,
  createClosingBookEventRecorder,
  createNightAttendanceEventRecorder,
  createRealtimeMetricStubs,
  createSeasonScoringEventRecorder,
  createStructuredLogger,
} from '@between-moves/observability';
import { createAnalysisJobSubmitter } from './modules/stories/analysis';

function requiredEnvironment(key: string): string {
  const value = process.env[key];
  if (!value) throw new Error(`Missing required configuration key: ${key}`);
  return value;
}

/** [BM-006/008] Trigger.dev composition root; no application/domain policy lives here. */
export async function runOutboxDispatcher(): Promise<DispatchSummary> {
  const clock = new SystemClock();
  const logger = createStructuredLogger({ clock, sink: (line) => console.log(line) });
  const metrics = createDeliveryMetricStubs();
  const realtimeMetrics = createRealtimeMetricStubs();
  const database = createDatabase(requiredEnvironment('DATABASE_URL'));

  try {
    const fallback = new IdempotentLoggingConsumer(logger);
    const analysisJobs = new PgAnalysisJobRepository(database.pool);
    const secret = requiredEnvironment('BETTER_AUTH_SECRET');
    const apiKey = requiredEnvironment('RESEND_API_KEY');
    const from = requiredEnvironment('RESEND_FROM_EMAIL');
    const magicLink = createMagicLinkEmailConsumer({
      codec: new AesGcmMagicLinkDeliveryCodec(secret),
      sender: new ResendMagicLinkEmailSender({
        apiKey,
        from,
        metrics,
      }),
    });
    const invitation = createInvitationEmailConsumer({
      codec: new AesGcmInvitationEmailDeliveryCodec(secret),
      invitations: new PgInvitationEmailDeliveryGate(database.pool),
      sender: new ResendInvitationEmailSender({
        apiKey,
        from,
        metrics,
      }),
    });
    const nudge = createNudgeEmailConsumer({
      clock,
      gate: new PgNudgeDeliveryGate(database.pool),
      sender: new ResendNudgeEmailSender({
        apiKey,
        from,
        metrics,
        appOrigin: process.env.APP_ORIGIN || undefined,
      }),
      metrics,
    });
    const email = createEmailDeliveryConsumer({ clock, magicLink, invitation, nudge });
    const scoring = createSeasonScoringConsumer({
      scoring: new PgSeasonScoringRepository(database.pool),
      ids: { generate: () => generateUuidV7() },
      events: createSeasonScoringEventRecorder({ logger }),
      clock,
    });
    const closingBooks = new PgClosingBookRepository(database.pool);
    const closingBook = createClosingBookConsumer({
      books: closingBooks,
      ids: { generate: () => generateUuidV7() },
      clock,
      events: createClosingBookEventRecorder({ logger }),
    });
    const nightAttendance = new PgNightAttendanceRepository(database.pool);
    // [BM-033] a completed live Game counts as attendance for both players on its Night
    const liveGameAttendance = createLiveGameAttendanceConsumer({
      games: nightAttendance,
      attendance: nightAttendance,
      ids: { generate: () => generateUuidV7() },
      events: createNightAttendanceEventRecorder({ logger, requestId: 'worker' }),
    });
    const appOrigin = process.env.APP_ORIGIN;
    const realtimeServerKey = process.env.REALTIME_SERVER_KEY;
    const realtime =
      appOrigin !== undefined &&
      appOrigin.length > 0 &&
      realtimeServerKey !== undefined &&
      realtimeServerKey.length > 0
        ? createRealtimePublishConsumer({
            clock,
            publisher: new HttpRealtimePublisher({
              url: new URL('/api/internal/realtime/publish', appOrigin).toString(),
              serverKey: realtimeServerKey,
            }),
            channels: new HmacRealtimeChannelResolver(realtimeServerKey),
            metrics: realtimeMetrics,
          })
        : null;
    const analysis = createAnalysisRequestConsumer({
      jobs: analysisJobs,
      clock,
      settings: () => ({
        enabled: process.env.ANALYSIS_ENABLED !== 'false',
        engineVersion: process.env.ANALYSIS_ENGINE_VERSION || 'v1',
      }),
    });
    const realtimeConsumers = realtime === null ? [] : [realtime];
    const routes = new Map<string, readonly OutboxConsumer[]>([
      [MAGIC_LINK_EMAIL_TOPIC, [email]],
      [INVITATION_EMAIL_TOPIC, [email]],
      [NUDGE_DUE_TOPIC, [email]],
      [SEASON_CLOSING_TOPIC, [closingBook]],
      [GAME_ANALYSIS_REQUESTED_TOPIC, [analysis]],
      [GAME_COMPLETED_TOPIC, [liveGameAttendance, scoring, ...realtimeConsumers]],
      [NIGHT_ATTENDANCE_QUALIFIED_TOPIC, [scoring]],
      [PUZZLE_PUBLISHED_SCORING_TOPIC, [scoring]],
    ]);
    if (realtime !== null) {
      for (const topic of REALTIME_PUBLISH_TOPIC_SET) {
        if (topic !== GAME_COMPLETED_TOPIC) routes.set(topic, [realtime]);
      }
    }
    const consumer = createOutboxRouter(routes, fallback);
    const dispatcher = createOutboxDispatcher({
      clock,
      repository: new PgOutboxRepository(database.pool),
      consumer,
      metrics,
    });
    const summary = await dispatcher.dispatchAvailable();
    // [BM-048] Bind books for Seasons whose closing was acknowledged by an older worker.
    const repairedClosingBooks = await repairClosingBooks({
      books: closingBooks,
      consumer: closingBook,
    });
    logger.log({
      level: 'info',
      requestId: 'worker',
      actorId: 'anonymous',
      houseId: null,
      gameId: null,
      commandId: null,
      event: 'delivery.outbox-dispatch-complete',
      outcome: 'success',
      durationMs: 0,
      data: {
        ...summary,
        ...metrics.snapshot(),
        ...realtimeMetrics.snapshot(),
        closing_books_repaired: repairedClosingBooks,
      },
    });
    return summary;
  } finally {
    await database.close();
  }
}

/** [BM-044] Independent lease poller; engine health cannot delay Game completion. */
export async function runAnalysisWorker(): Promise<'disabled' | 'idle' | 'submitted' | 'retried'> {
  if (process.env.ANALYSIS_ENABLED === 'false') return 'disabled';
  const database = createDatabase(requiredEnvironment('DATABASE_URL'));
  const clock = new SystemClock();
  const metrics = createAnalysisMetricStubs();
  const logger = createStructuredLogger({ clock, sink: (line) => console.log(line) });
  const startedAt = clock.now();
  try {
    const outcome = await dispatchAnalysisJob({
      jobs: new PgAnalysisJobRepository(database.pool),
      submit: createAnalysisJobSubmitter({
        engineUrl: new URL(requiredEnvironment('ANALYSIS_WORKER_URL')),
        callbackUrl: new URL('/api/internal/analysis/callback', requiredEnvironment('APP_ORIGIN')),
        secret: requiredEnvironment('ANALYSIS_WORKER_SECRET'),
        fetch,
      }),
      now: () => clock.now(),
      metrics,
    });
    logger.log({
      level: 'info',
      requestId: 'worker',
      actorId: 'anonymous',
      houseId: null,
      gameId: null,
      commandId: null,
      event: 'analysis.job-dispatch',
      outcome: outcome === 'retried' ? 'error' : 'success',
      durationMs: Math.max(0, clock.now().getTime() - startedAt.getTime()),
      data: {
        result: outcome,
        analysis_job_failure_total: metrics.snapshot().analysis_job_failure_total,
      },
    });
    return outcome;
  } finally {
    await database.close();
  }
}

/** [BM-029] Scheduled, bounded Nudge scan composed only at the worker edge. */
export async function runNudgeDispatcher(): Promise<NudgeDispatchSummary> {
  const clock = new SystemClock();
  const logger = createStructuredLogger({ clock, sink: (line) => console.log(line) });
  const metrics = createDeliveryMetricStubs();
  const database = createDatabase(requiredEnvironment('DATABASE_URL'));

  try {
    const summary = await createNudgeDispatcher({
      clock,
      generateId: () => generateUuidV7(clock.now().getTime()),
      repository: new PgNudgeRepository(database.pool),
      metrics,
    }).dispatch();
    logger.log({
      level: 'info',
      requestId: 'worker',
      actorId: 'anonymous',
      houseId: null,
      gameId: null,
      commandId: null,
      event: 'delivery.nudge-dispatch-complete',
      outcome: 'success',
      durationMs: 0,
      data: { ...summary, ...metrics.snapshot() },
    });
    return summary;
  } finally {
    await database.close();
  }
}
