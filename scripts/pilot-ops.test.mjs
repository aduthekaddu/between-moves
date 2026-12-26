import assert from 'node:assert/strict';
import { createReadStream, renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, relative } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { Chess } from '../packages/adapters/node_modules/chess.js/dist/esm/chess.js';
import {
  countLogSignals,
  evaluateAlerts,
  queryDatabase,
  runAlerts,
  signalNames,
  validateAlertConfig,
} from './pilot-alerts.mjs';
import { renderDashboard, runDashboard, summarizeLogs } from './pilot-dashboard.mjs';
import { runDrill, validateConfig, verifyReplay } from './restore-drill.mjs';

test('restore drill refuses non-staging and a pre-existing naming pattern', () => {
  const env = {
    APP_ENV: 'staging',
    RESTORE_DB_NAME: 'bm_restore_pilot',
    BACKUP_FILE: '/tmp/backup.dump',
    RESTORE_RECORD_PATH: '/tmp/record.json',
    RTO_TARGET_SECONDS: '900',
    PGHOST: 'db.staging.test',
    PGUSER: 'drill',
    PGSSLMODE: 'require',
  };
  assert.equal(validateConfig(env).rto, 900);
  assert.throws(() => validateConfig({ ...env, APP_ENV: 'production' }), /APP_ENV/);
  assert.throws(() => validateConfig({ ...env, RESTORE_DB_NAME: 'app' }), /RESTORE_DB_NAME/);
  assert.throws(() => validateConfig({ ...env, PGHOST: 'localhost' }), /staging database host/);
  assert.equal(validateConfig({ ...env, APP_ENV: 'local', PGHOST: '127.0.0.1' }).rto, 900);
  assert.throws(() => validateConfig({ ...env, APP_ENV: 'local' }), /Local rehearsal/);
  assert.throws(() => validateConfig({ ...env, PGHOST: '::1' }), /staging database host/);
  assert.equal(validateConfig({ ...env, APP_ENV: 'local', PGHOST: '::1' }).rto, 900);
  assert.throws(
    () => validateConfig({ ...env, PGHOST: '::ffff:127.0.0.1' }),
    /staging database host/,
  );
  assert.equal(validateConfig({ ...env, APP_ENV: 'local', PGHOST: '::ffff:127.0.0.1' }).rto, 900);
  assert.throws(() => validateConfig({ ...env, PGHOST: '127.0.0.2' }), /staging database host/);
  assert.equal(validateConfig({ ...env, APP_ENV: 'local', PGHOST: '127.0.0.2' }).rto, 900);
  assert.equal(validateConfig({ ...env, PGHOST: '::ffff:192.0.2.1' }).rto, 900);
  assert.throws(() => validateConfig({ ...env, APP_ENV: 'local', PGHOST: '[::1]' }), /bracketed/);
  assert.throws(() => validateConfig({ ...env, PGHOST: 'db.staging.test/other' }), /bare host/);
});

test('replay checks each canonical move and final snapshot', () => {
  const chess = new Chess();
  const initial_fen = chess.fen();
  chess.move('e4');
  const fen_after = chess.fen();
  const game = {
    id: 'game',
    initial_fen,
    current_fen: fen_after,
    moves: [{ ply: 1, uci: 'e2e4', san: 'e4', fen_after }],
  };
  assert.equal(verifyReplay([game], Chess), 1);
  assert.throws(() => verifyReplay([{ ...game, current_fen: initial_fen }], Chess), /snapshot/);
  assert.throws(
    () => verifyReplay([{ ...game, moves: [{ ...game.moves[0], san: 'd4' }] }], Chess),
    /replay/,
  );
});

test('restore orchestration records a passing RTO and migration round trip', async (t) => {
  const directory = await mkdtemp('/tmp/bm052-restore-test-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const backup = join(directory, 'backup.dump');
  const recordPath = join(directory, 'record.json');
  await writeFile(backup, 'test fixture');
  const env = {
    APP_ENV: 'staging',
    RESTORE_DB_NAME: 'bm_restore_test',
    BACKUP_FILE: backup,
    RESTORE_RECORD_PATH: recordPath,
    RTO_TARGET_SECONDS: '60',
    PGHOST: 'db.staging.test',
    PGUSER: 'drill',
    PGSSLMODE: 'require',
  };
  const commands = [];
  const record = await runDrill(env, async (binary, args) => {
    commands.push([binary, ...args]);
    if (binary === 'psql' && args.includes('postgres')) return '';
    if (binary === 'psql' && args.at(-1).includes('move_sequence_gaps')) {
      return JSON.stringify({
        move_sequence_gaps: 0,
        standings_mismatches: 0,
        missing_scored_standings: 0,
        cross_house_rows: 0,
      });
    }
    if (binary === 'psql') return '[]';
    return '';
  });
  assert.equal(record.status, 'passed');
  assert.equal(record.within_rto, true);
  assert.equal(JSON.parse(await readFile(recordPath, 'utf8')).status, 'passed');
  assert.throws(() => validateConfig(env), /already exists/);
  assert.deepEqual(
    commands.filter(([binary]) => binary === 'pnpm').map((parts) => parts.at(-1)),
    ['up', 'down', 'up'],
  );
});

async function drillFixture(t, rto) {
  const directory = await mkdtemp('/tmp/bm052-restore-test-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const backup = join(directory, 'backup.dump');
  await writeFile(backup, 'test fixture');
  return {
    APP_ENV: 'staging',
    RESTORE_DB_NAME: 'bm_restore_test',
    BACKUP_FILE: backup,
    RESTORE_RECORD_PATH: join(directory, 'record.json'),
    RTO_TARGET_SECONDS: String(rto),
    PGHOST: 'db.staging.test',
    PGUSER: 'drill',
    PGSSLMODE: 'require',
  };
}

function drillRunner(integrity, delayMs = 0) {
  return async (binary, args) => {
    if (binary === 'pg_restore' && delayMs > 0) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
    }
    if (binary === 'psql' && args.includes('postgres')) return '';
    if (binary === 'psql' && args.at(-1).includes('move_sequence_gaps')) {
      return JSON.stringify(integrity);
    }
    if (binary === 'psql') return '[]';
    return '';
  };
}

const cleanIntegrity = {
  move_sequence_gaps: 0,
  standings_mismatches: 0,
  missing_scored_standings: 0,
  cross_house_rows: 0,
};

test('restore tools and migrations use the supplied database connection and root certificate', async (t) => {
  const fixture = await drillFixture(t, 60);
  const directory = dirname(fixture.BACKUP_FILE);
  try {
    const certFile = join(directory, 'pilot & test.crt');
    await writeFile(certFile, 'synthetic-ca');
    const relativeCert = relative(process.cwd(), certFile);
    const env = {
      ...fixture,
      PGHOST: '2001:db8::42',
      PGPORT: '55432',
      PGUSER: 'drill%20user',
      PGPASSWORD: 'p@ss%20:w/ord#1',
      PGSSLROOTCERT: relativeCert,
    };
    const { Client } = createRequire(new URL('../packages/db/package.json', import.meta.url))('pg');
    const runner = drillRunner(cleanIntegrity);
    const calls = [];
    await runDrill(env, async (binary, args, options) => {
      calls.push({ binary, connection: options?.env });
      return runner(binary, args);
    });
    for (const { binary, connection } of calls) {
      assert.equal(connection?.PGHOST, env.PGHOST, binary);
      assert.equal(connection.PGSSLROOTCERT, certFile, binary);
      if (binary === 'pnpm') {
        const url = new URL(connection.DATABASE_URL);
        assert.equal(url.host, '[2001:db8::42]:55432');
        assert.equal(url.pathname, '/bm_restore_test');
        assert.equal(url.searchParams.get('sslmode'), 'require');
        assert.equal(url.searchParams.get('sslrootcert'), certFile);
        const client = new Client({ connectionString: connection.DATABASE_URL });
        assert.equal(client.host, '2001:db8::42');
        assert.equal(client.port, 55432);
        assert.equal(client.user, env.PGUSER);
        assert.equal(client.password, env.PGPASSWORD);
        assert.equal(client.database, 'bm_restore_test');
        assert.equal(client.ssl?.ca, 'synthetic-ca');
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('restore drill fails and explains a clean restore that exceeds the RTO', async (t) => {
  const env = await drillFixture(t, 1);
  await assert.rejects(runDrill(env, drillRunner(cleanIntegrity, 1_100)), /Restore drill failed/);
  const record = JSON.parse(await readFile(env.RESTORE_RECORD_PATH, 'utf8'));
  assert.equal(record.status, 'failed');
  assert.equal(record.within_rto, false);
  assert.ok(record.rto_seconds > 1);
  assert.match(record.error, /over the 1s RTO target/);
});

test('restore drill records an integrity failure without an RTO message', async (t) => {
  const env = await drillFixture(t, 60);
  await assert.rejects(
    runDrill(env, drillRunner({ ...cleanIntegrity, cross_house_rows: 1 })),
    /Restore drill failed/,
  );
  const record = JSON.parse(await readFile(env.RESTORE_RECORD_PATH, 'utf8'));
  assert.equal(record.status, 'failed');
  assert.equal(record.within_rto, false);
  assert.equal(record.error, 'Restore integrity checks failed');
});

test('all four alerts fire from a recent signal and route as test-fires', async () => {
  assert.deepEqual(
    evaluateAlerts({
      outbox_age_seconds: 300,
      failed_move_writes: 1,
      cross_house_authz: 1,
      db_saturation: 0.8,
    }),
    signalNames,
  );
  assert.deepEqual(
    evaluateAlerts({
      outbox_age_seconds: 299,
      failed_move_writes: 0,
      cross_house_authz: 0,
      db_saturation: 0.79,
    }),
    [],
  );
  const payloads = [];
  for (const signal of signalNames) {
    await runAlerts({
      env: { ALERT_WEBHOOK_URL: 'https://alerts.example.test/pilot' },
      testFire: signal,
      now: Date.parse('2026-09-28T12:00:00Z'),
      send: async (_url, options) => {
        payloads.push(JSON.parse(options.body));
        return { ok: true };
      },
    });
  }
  assert.deepEqual(
    payloads.map((payload) => payload.signal),
    signalNames,
  );
  assert.ok(payloads.every((payload) => payload.test_fire && payload.status === 'firing'));
  assert.throws(
    () => validateAlertConfig({ ALERT_WEBHOOK_URL: 'http://remote.test' }, 'stale_outbox'),
    /HTTPS/,
  );
});

test('normal alert poll combines database and central logs and rejects route failure', async () => {
  const env = {
    ALERT_WEBHOOK_URL: 'https://alerts.example.test/pilot',
    PILOT_LOG_FILE: '/tmp/pilot.jsonl',
    PGHOST: 'db.staging.test',
    PGUSER: 'reader',
    PGDATABASE: 'app',
    PGSSLMODE: 'require',
  };
  const sent = [];
  const dependencies = {
    env,
    now: Date.parse('2026-09-28T12:00:00Z'),
    query: async () => ({ outbox_age_seconds: 300, db_saturation: 0.8 }),
    logs: async () => ({ failed_move_writes: 1, cross_house_authz: 1 }),
  };
  const result = await runAlerts({
    ...dependencies,
    send: async (_url, options) => {
      sent.push(JSON.parse(options.body));
      return { ok: true };
    },
  });
  assert.deepEqual(result.firing, signalNames);
  assert.deepEqual(
    sent.map(({ value }) => value),
    [300, 1, 1, 0.8],
  );
  assert.ok(sent.every(({ test_fire }) => test_fire === false));
  const attempts = [];
  await assert.rejects(
    runAlerts({
      ...dependencies,
      send: async (_url, options) => {
        const { signal } = JSON.parse(options.body);
        attempts.push(signal);
        if (signal === 'stale_outbox') return { ok: false, status: 500 };
        if (signal === 'failed_move_writes') throw new TypeError(env.ALERT_WEBHOOK_URL);
        if (signal === 'cross_house_authz') {
          throw new DOMException(env.ALERT_WEBHOOK_URL, 'TimeoutError');
        }
        return { ok: true };
      },
    }),
    {
      message: [
        'Alert route rejected stale_outbox: HTTP 500',
        'Alert request failed for failed_move_writes: fetch failed',
        'Alert request failed for cross_house_authz: timeout',
      ].join('\n'),
    },
  );
  assert.deepEqual(attempts, signalNames);
});

async function withDirectory(run) {
  const directory = await mkdtemp('/tmp/bm052-pilot-test-');
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('central log scan counts only recent, structured failure signals', async () => {
  const lines = [
    null,
    { ts: '2026-09-28T11:59:00Z', event: 'game.move-write-failed', outcome: 'error' },
    {
      ts: '2026-09-28T11:59:00Z',
      event: 'house.authorization-denied',
      data: { cross_house: true },
    },
    { ts: '2026-09-28T11:50:00Z', event: 'game.move-write-failed', outcome: 'error' },
    {
      ts: '2026-09-28T11:59:00Z',
      event: 'house.authorization-denied',
      data: { cross_house: false },
    },
  ]
    .map(JSON.stringify)
    .join('\n');
  await withDirectory(async (directory) => {
    const path = join(directory, 'central.jsonl');
    await writeFile(path, `${lines}\n`);
    const counts = await countLogSignals(path, Date.parse('2026-09-28T11:55:00Z'));
    assert.deepEqual(counts, { failed_move_writes: 1, cross_house_authz: 1 });
  });
});

const failedWrite = (at) =>
  JSON.stringify({
    ts: new Date(at).toISOString(),
    event: 'game.move-write-failed',
    outcome: 'error',
    data: { padding: 'x'.repeat(1_000) },
  });

test('central log scan starts near the window and still counts all of it', async () => {
  const since = Date.parse('2026-09-28T11:55:00Z');
  const hour = 3_600_000;
  const old = Array.from({ length: 9_000 }, (_, index) => failedWrite(since - 9 * hour + index));
  // One instance ships its lines a little late, so an entry in the window sits before older ones.
  const recent = [
    failedWrite(since),
    ...old.slice(0, 50).map((_, index) => failedWrite(since - 60_000 + index)),
  ];
  const last = Array.from({ length: 2_500 }, (_, index) => failedWrite(since + index));
  await withDirectory(async (directory) => {
    const path = join(directory, 'central.jsonl');
    await writeFile(path, `${[...old, ...recent, ...last].join('\n')}\n`);
    let read = 0;
    const counts = await countLogSignals(path, since, (file, options) => {
      const stream = file.createReadStream(options);
      stream.on('data', (chunk) => (read += chunk.length));
      return stream;
    });
    assert.equal(counts.failed_move_writes, 2_501);
    assert.ok(read < 6_000_000, `read ${read} bytes of a 12 MB log`);
  });
});

test('one delayed line does not hide the failures before it', async () => {
  const since = Date.parse('2026-09-28T11:55:00Z');
  const line = failedWrite(since).length + 1;
  // The last 1 MiB block starts inside this list; every line it could start with is delayed.
  const inWindow = Array.from({ length: 1_500 }, (_, index) => failedWrite(since + index));
  const delayed = Array.from({ length: 3 }, () => failedWrite(since - 3_600_000));
  const newest = Array.from({ length: Math.floor((1024 * 1024) / line) - 1 }, (_, index) =>
    failedWrite(since + 10_000 + index),
  );
  await withDirectory(async (directory) => {
    const path = join(directory, 'central.jsonl');
    await writeFile(path, `${[...inWindow, ...delayed, ...newest].join('\n')}\n`);
    const counts = await countLogSignals(path, since);
    assert.equal(counts.failed_move_writes, inWindow.length + newest.length);
  });
});

test('a log replaced during a poll is read to its end', async () => {
  const since = Date.parse('2026-09-28T11:55:00Z');
  const old = Array.from({ length: 3_000 }, (_, index) =>
    failedWrite(since - 9 * 3_600_000 + index),
  );
  await withDirectory(async (directory) => {
    const path = join(directory, 'central.jsonl');
    await writeFile(path, `${[...old, failedWrite(since + 1)].join('\n')}\n`);
    const counts = await countLogSignals(path, since, (file, options) => {
      renameSync(path, `${path}.1`);
      writeFileSync(path, `${failedWrite(since + 2)}\n`);
      return typeof file === 'string'
        ? createReadStream(file, options)
        : file.createReadStream(options);
    });
    // The next poll reads the new file, and its window still covers the line written there.
    assert.equal(counts.failed_move_writes, 1);
  });
});

async function withPsql(script, run) {
  const path = process.env.PATH;
  await withDirectory(async (directory) => {
    await writeFile(join(directory, 'psql'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    process.env.PATH = `${directory}${delimiter}${path}`;
    try {
      await run();
    } finally {
      process.env.PATH = path;
    }
  });
}

test('a failed psql query says why', async () => {
  await withPsql('echo "psql: error: SSL connection is required" >&2\nexit 2', () =>
    assert.rejects(queryDatabase(), {
      message: 'Pilot database signal query failed: psql: error: SSL connection is required',
    }),
  );
});

test('a psql that something else kills is not reported as a timeout', async () => {
  await withPsql('echo "psql: out of memory" >&2\nkill -9 $$', () =>
    assert.rejects(queryDatabase(), {
      message: 'Pilot database signal query failed: stopped by SIGKILL: psql: out of memory',
    }),
  );
});

test('dashboard renders six aggregate views without log identities', async () => {
  const lines = [
    null,
    {
      ts: '2026-09-28T11:59:00Z',
      event: 'game.move-accepted',
      duration_ms: 42,
      actor_id: 'private-member-id',
    },
    {
      ts: '2026-09-28T11:59:00Z',
      event: 'delivery.outbox-dispatch-complete',
      data: {
        outbox_retry_total: 0,
        email_send_total: { success: 0, failure: 0 },
        realtime_publish_delay_ms: [],
      },
    },
    {
      ts: '2026-09-28T11:58:00Z',
      event: 'delivery.outbox-dispatch-complete',
      data: {
        outbox_retry_total: 7,
        email_send_total: { success: 2, failure: 1 },
        realtime_publish_delay_ms: [12, 99],
      },
    },
    {
      ts: '2026-09-28T11:57:00Z',
      event: 'delivery.outbox-dispatch-complete',
      data: {
        outbox_retry_total: 1,
        email_send_total: { success: 1, failure: 0 },
        realtime_publish_delay_ms: [20],
      },
    },
  ]
    .map(JSON.stringify)
    .join('\n');
  const logs = await summarizeLogs('unused', Date.parse('2026-09-28T11:55:00Z'), () =>
    Readable.from([`${lines}\n`]),
  );
  assert.deepEqual(logs.delivery, { retries: 8, emails_sent: 3, email_failures: 1 });
  assert.deepEqual(logs.publish_delays, [12, 99, 20]);
  const input = {
    timestamp: '2026-09-28T12:00:00.000Z',
    signals: { outbox_age_seconds: 10, db_saturation: 0.2 },
    logs,
    products: [{ metric: 'houses_with_a_move_28d', value: 1, sample: 2 }],
  };
  const html = renderDashboard(input);
  for (const title of ['Move', 'Delivery', 'Realtime', 'Security', 'Infrastructure', 'Product']) {
    assert.ok(html.includes(`<h2>${title}</h2>`));
  }
  assert.ok(!html.includes('private-member-id'));
  const shown = (label) => html.match(new RegExp(`<dt>${label}</dt><dd>([^<]*)</dd>`))?.[1];
  assert.equal(shown('Worker retries in 28 days'), '8');
  assert.equal(shown('Email failure rate in 28 days'), '0.25');
  assert.equal(shown('p95 publish delay in 28 days \\(ms\\)'), '99');
  const quiet = await summarizeLogs('unused', 0, () => Readable.from(['']));
  const quietHtml = renderDashboard({ ...input, logs: quiet });
  assert.match(quietHtml, /<dt>Worker retries in 28 days<\/dt><dd>n\/a<\/dd>/);
  assert.match(quietHtml, /<dt>Email failure rate in 28 days<\/dt><dd>n\/a<\/dd>/);
  await withDirectory(async (directory) => {
    const output = join(directory, 'pilot.html');
    await runDashboard({
      env: {
        PILOT_LOG_FILE: join(directory, 'central.jsonl'),
        PILOT_DASHBOARD_PATH: output,
        PGHOST: 'db.staging.test',
        PGUSER: 'read',
        PGDATABASE: 'app',
        PGSSLMODE: 'require',
      },
      now: Date.parse(input.timestamp),
      query: async () => input.signals,
      readLogs: async () => logs,
      readProducts: async () => input.products,
    });
    assert.equal(await readFile(output, 'utf8'), html);
  });
});
