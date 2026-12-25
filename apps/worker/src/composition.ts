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
  type Database,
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
  type StructuredLogger,
} from '@between-moves/observability';
import { wait } from '@trigger.dev/sdk/v3';
import { createAnalysisJobSubmitter } from './modules/stories/analysis';

function requiredEnvironment(key: string): string {
  const value = process.env[key];
  if (!value) throw new Error(`Missing required configuration key: ${key}`);
  return value;
}

/**
 * A realtime event repeats committed data. Skipping one leaves an open page out of date until its
 * next read and loses nothing. Holding them would send a late burst once the settings return.
 */
function createSkippedRealtimeConsumer(
  logger: StructuredLogger,
  settings: Readonly<Record<string, string | undefined>>,
): OutboxConsumer {
  const missing = Object.keys(settings).filter((key) => !settings[key]);
  return {
    async consume(event) {
      logger.log({
        level: 'error',
        requestId: event.id,
        actorId: 'anonymous',
        houseId: event.houseId,
        gameId: null,
        commandId: null,
        event: 'delivery.realtime-publish-skipped',
        outcome: 'error',
        durationMs: 0,
        data: { event_id: event.id, topic: event.topic, missing },
      });
      return 'processed';
    },
  };
}

type PollMode = 'once' | 'scheduled';
const POLL_INTERVAL_SECONDS = 5;
const POLL_WINDOW_SECONDS = 60;

async function runPolls<T>(
  mode: PollMode,
  dispatch: (database: Database, canStart: () => boolean) => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + POLL_WINDOW_SECONDS * 1_000;
  const canStart = () => Date.now() < deadline;
  const database = createDatabase(requiredEnvironment('DATABASE_URL'));
  try {
    let result = await dispatch(database, canStart);
    if (mode === 'once') return result;
    const polls = POLL_WINDOW_SECONDS / POLL_INTERVAL_SECONDS;
    for (let poll = 1; poll < polls; poll += 1) {
      if (Date.now() + POLL_INTERVAL_SECONDS * 1_000 >= deadline) break;
      await wait.for({ seconds: POLL_INTERVAL_SECONDS });
      if (!canStart()) break;
      result = await dispatch(database, canStart);
    }
    return result;
  } finally {
    await database.close();
  }
}

export async function runOutboxDispatcher(mode: PollMode = 'once'): Promise<DispatchSummary> {
  return runPolls(mode, async (database, canStart) => {
    const clock = new SystemClock();
    const startedAt = clock.now();
    const logger = createStructuredLogger({ clock, sink: (line) => console.log(line) });
    const metrics = createDeliveryMetricStubs();
    const realtimeMetrics = createRealtimeMetricStubs();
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
        : createSkippedRealtimeConsumer(logger, {
            APP_ORIGIN: appOrigin,
            REALTIME_SERVER_KEY: realtimeServerKey,
          });
    const analysis = createAnalysisRequestConsumer({
      jobs: analysisJobs,
      clock,
      settings: () => ({
        enabled: process.env.ANALYSIS_ENABLED !== 'false',
        engineVersion: process.env.ANALYSIS_ENGINE_VERSION || 'v1',
      }),
    });
    const routes = new Map<string, readonly OutboxConsumer[]>([
      [MAGIC_LINK_EMAIL_TOPIC, [email]],
      [INVITATION_EMAIL_TOPIC, [email]],
      [NUDGE_DUE_TOPIC, [email]],
      [SEASON_CLOSING_TOPIC, [closingBook]],
      [GAME_ANALYSIS_REQUESTED_TOPIC, [analysis]],
      [GAME_COMPLETED_TOPIC, [liveGameAttendance, scoring, realtime]],
      [NIGHT_ATTENDANCE_QUALIFIED_TOPIC, [scoring]],
      [PUZZLE_PUBLISHED_SCORING_TOPIC, [scoring]],
    ]);
    for (const topic of REALTIME_PUBLISH_TOPIC_SET) {
      if (topic !== GAME_COMPLETED_TOPIC) routes.set(topic, [realtime]);
    }
    const consumer = createOutboxRouter(routes, fallback);
    const dispatcher = createOutboxDispatcher({
      clock,
      canStart,
      repository: new PgOutboxRepository(database.pool),
      consumer,
      metrics,
    });
    const summary = await dispatcher.dispatchAvailable();
    // [BM-048] Bind books for Seasons whose closing was acknowledged by an older worker.
    const repairedClosingBooks = await repairClosingBooks({
      books: closingBooks,
      consumer: closingBook,
      canStart,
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
      durationMs: Math.max(0, clock.now().getTime() - startedAt.getTime()),
      data: {
        ...summary,
        ...metrics.snapshot(),
        ...realtimeMetrics.snapshot(),
        closing_books_repaired: repairedClosingBooks,
      },
    });
    return summary;
  });
}

/** Independent lease poller; engine health cannot delay Game completion. */
export async function runAnalysisWorker(): Promise<'disabled' | 'idle' | 'submitted' | 'retried'> {
  if (process.env.ANALYSIS_ENABLED === 'false') return 'disabled';
  return runPolls('scheduled', async (database) => {
    const clock = new SystemClock();
    const metrics = createAnalysisMetricStubs();
    const logger = createStructuredLogger({ clock, sink: (line) => console.log(line) });
    const startedAt = clock.now();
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
  });
}

export async function runNudgeDispatcher(): Promise<NudgeDispatchSummary> {
  const clock = new SystemClock();
  const startedAt = clock.now();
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
      durationMs: Math.max(0, clock.now().getTime() - startedAt.getTime()),
      data: { ...summary, ...metrics.snapshot() },
    });
    return summary;
  } finally {
    await database.close();
  }
}
