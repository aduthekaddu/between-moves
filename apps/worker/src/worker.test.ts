import { AesGcmMagicLinkDeliveryCodec } from '@between-moves/adapters';
import { MAGIC_LINK_EMAIL_TOPIC } from '@between-moves/application';
import * as db from '@between-moves/db';
import type { ClaimedOutboxEvent } from '@between-moves/domain';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import './trigger/analysis-worker';
import './trigger/outbox-dispatcher';
import './trigger/nudge-dispatcher';

const tasks = vi.hoisted(() => new Map<string, () => Promise<unknown>>());
vi.mock('@trigger.dev/sdk/v3', () => {
  function task({ id, run }: { id: string; run: () => Promise<unknown> }) {
    tasks.set(id, run);
  }
  return {
    task,
    schedules: { task },
    wait: {
      for: async ({ seconds }: { seconds: number }) => vi.advanceTimersByTime(seconds * 1000),
    },
  };
});

const secret = 'synthetic-delivery-test'.repeat(2);
const start = Date.parse('2026-08-29T12:00:00Z');
const outbox = db.PgOutboxRepository.prototype;
const analysis = db.PgAnalysisJobRepository.prototype;
const close = vi.fn(async () => undefined);

beforeEach(() => {
  vi.useFakeTimers({ now: start });
  vi.stubEnv('DATABASE_URL', 'postgres://localhost/synthetic?sslmode=require');
  vi.stubEnv('BETTER_AUTH_SECRET', secret);
  vi.stubEnv('RESEND_API_KEY', 'test');
  vi.stubEnv('RESEND_FROM_EMAIL', 'hello@example.test');
  vi.stubEnv('APP_ORIGIN', 'https://app.example.test');
  vi.stubEnv('ANALYSIS_ENABLED', 'true');
  vi.stubEnv('ANALYSIS_WORKER_URL', 'https://engine.example.test');
  vi.stubEnv('ANALYSIS_WORKER_SECRET', secret);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const create = db.createDatabase;
  vi.spyOn(db, 'createDatabase').mockImplementation((url) => {
    const database = create(url);
    vi.spyOn(database, 'close').mockImplementation(async () => {
      await database.pool.end();
      await close();
    });
    return database;
  });
  vi.spyOn(outbox, 'oldestUnsentCreatedAt').mockResolvedValue(null);
  vi.spyOn(outbox, 'claimBatch').mockResolvedValue([]);
  vi.spyOn(db.PgClosingBookRepository.prototype, 'findUnboundClosingEvents').mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  close.mockClear();
});

it('reuses one pool for twelve idle outbox polls and closes it on exit', async () => {
  await tasks.get('outbox-dispatcher-schedule')!();
  expect(outbox.claimBatch).toHaveBeenCalledTimes(12);
  expect(Date.now() - start).toBe(55_000);
  expect(db.createDatabase).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it('closes the same pool when a later poll throws', async () => {
  vi.mocked(outbox.claimBatch)
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error('offline'));
  await expect(tasks.get('outbox-dispatcher-schedule')!()).rejects.toThrow('offline');
  expect(db.createDatabase).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it('records elapsed time for a Nudge scan', async () => {
  vi.spyOn(db.PgNudgeRepository.prototype, 'findDue').mockImplementation(async () => {
    vi.advanceTimersByTime(25);
    return [];
  });
  await tasks.get('nudge-dispatcher-schedule')!();
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"duration_ms":25'));
  expect(close).toHaveBeenCalledOnce();
});

it('skips the pool and waits when analysis is disabled', async () => {
  vi.stubEnv('ANALYSIS_ENABLED', 'false');
  await tasks.get('analysis-worker-schedule')!();
  expect(db.createDatabase).not.toHaveBeenCalled();
  expect(Date.now()).toBe(start);
});

it('stops analysis polls before slow submissions exhaust the run', async () => {
  vi.spyOn(analysis, 'expire').mockResolvedValue(0);
  vi.spyOn(analysis, 'claim').mockResolvedValue({
    id: 'job',
    gameId: 'game',
    engineVersion: 'v1',
    attempts: 1,
    leaseToken: 'lease',
  });
  vi.spyOn(analysis, 'fail').mockResolvedValue('processed');
  vi.stubGlobal('fetch', async () => {
    vi.advanceTimersByTime(10_000);
    throw new DOMException('Timed out', 'TimeoutError');
  });
  await tasks.get('analysis-worker-schedule')!();
  expect(analysis.fail).toHaveBeenCalledTimes(4);
  expect(Date.now() - start).toBeLessThan(120_000);
  expect(db.createDatabase).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it.each(['outbox-dispatcher-schedule', 'outbox-dispatcher'])(
  '%s keeps slow email attempts inside their leases and the invocation budget',
  async (id) => {
    const sealed = await new AesGcmMagicLinkDeliveryCodec(secret).seal({
      email: 'recipient@example.test',
      signInUrl: 'https://app.example.test/login',
    });
    const leases = new Map<string, Date>();
    vi.mocked(outbox.claimBatch).mockImplementation(async ({ limit, leaseUntil }) =>
      Array.from({ length: Math.min(limit, 6 - leases.size) }, () => {
        const eventId = String(leases.size + 1);
        leases.set(eventId, leaseUntil);
        return {
          id: eventId,
          topic: MAGIC_LINK_EMAIL_TOPIC,
          aggregateId: eventId,
          houseId: null,
          attempts: 1,
          sequence: 1n,
          occurredAt: new Date(start),
          availableAt: leaseUntil,
          payload: { sealed },
        };
      }),
    );
    vi.spyOn(outbox, 'releaseForRetry').mockResolvedValue(true);
    const finished = new Map<string, number>();
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      vi.advanceTimersByTime(30_000);
      finished.set(new Headers(init.headers).get('idempotency-key')!, Date.now());
      throw new DOMException('Timed out', 'TimeoutError');
    });
    await tasks.get(id)!();
    expect(finished.size).toBe(2);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"duration_ms":60000'));
    expect(db.PgClosingBookRepository.prototype.findUnboundClosingEvents).not.toHaveBeenCalled();
    expect(outbox.releaseForRetry).toHaveBeenCalledTimes(leases.size);
    expect(Date.now() - start).toBeLessThan(120_000);
    for (const [eventId, lease] of leases) {
      expect(finished.get(eventId)).toBeLessThan(lease.getTime());
    }
    expect(close).toHaveBeenCalledOnce();
  },
);

function claimOnce(event: Pick<ClaimedOutboxEvent, 'topic' | 'payload' | 'houseId'>) {
  vi.mocked(outbox.claimBatch).mockResolvedValueOnce([
    {
      id: 'event',
      aggregateId: 'aggregate',
      attempts: 1,
      sequence: 1n,
      occurredAt: new Date(start),
      availableAt: new Date(start + 45_000),
      ...event,
    },
  ]);
}

it('parks an email on the first attempt when Resend refuses it', async () => {
  const sealed = await new AesGcmMagicLinkDeliveryCodec(secret).seal({
    email: 'recipient@example.test',
    signInUrl: 'https://app.example.test/login',
  });
  claimOnce({ topic: MAGIC_LINK_EMAIL_TOPIC, payload: { sealed }, houseId: null });
  vi.spyOn(outbox, 'markFailed').mockResolvedValue(true);
  vi.spyOn(outbox, 'releaseForRetry').mockResolvedValue(true);
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 422 }));
  await expect(tasks.get('outbox-dispatcher')!()).resolves.toMatchObject({ failed: 1, retried: 0 });
  expect(outbox.markFailed).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'event' }),
    new Date(start),
    'Resend email request failed (422)',
  );
  expect(outbox.releaseForRetry).not.toHaveBeenCalled();
});

it('reports each realtime event it cannot publish without configuration', async () => {
  vi.stubEnv('REALTIME_SERVER_KEY', '');
  claimOnce({ topic: 'game.move-accepted', payload: {}, houseId: 'house' });
  vi.spyOn(outbox, 'markSent').mockResolvedValue(true);
  await tasks.get('outbox-dispatcher')!();
  const lines = vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(line));
  expect(lines).toContainEqual(
    expect.objectContaining({
      level: 'error',
      event: 'delivery.realtime-publish-skipped',
      outcome: 'error',
      data: { event_id: 'event', topic: 'game.move-accepted', missing: ['REALTIME_SERVER_KEY'] },
    }),
  );
  expect(lines).not.toContainEqual(expect.objectContaining({ event: 'delivery.event-consumed' }));
});
