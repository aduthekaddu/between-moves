#!/usr/bin/env node
/** [BM-052] One poll of the four pilot alarms. Run every minute with central JSONL logs. */
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const signalsSql = fileURLToPath(new URL('../ops/alert-signals.sql', import.meta.url));
const LOG_BLOCK_BYTES = 1024 * 1024;
/** Instances ship their lines at slightly different times, so read this much before the window. */
const LOG_ORDER_SLACK_MS = 5 * 60_000;

export const signalNames = Object.freeze([
  'stale_outbox',
  'failed_move_writes',
  'cross_house_authz',
  'db_saturation',
]);

export function evaluateAlerts(input) {
  const alerts = [];
  if (input.outbox_age_seconds >= 300) alerts.push('stale_outbox');
  if (input.failed_move_writes > 0) alerts.push('failed_move_writes');
  if (input.cross_house_authz > 0) alerts.push('cross_house_authz');
  if (input.db_saturation >= 0.8) alerts.push('db_saturation');
  return alerts;
}

function entryTime(line) {
  try {
    return Date.parse(JSON.parse(line).ts);
  } catch {
    return Number.NaN;
  }
}

/** Walk back from the end of the log to a block that starts before `since`. */
async function logOffset(path, since) {
  const file = await openFile(path);
  try {
    let { size: offset } = await file.stat();
    const block = Buffer.alloc(LOG_BLOCK_BYTES);
    while (offset > 0) {
      offset = Math.max(0, offset - LOG_BLOCK_BYTES);
      const { bytesRead } = await file.read(block, 0, LOG_BLOCK_BYTES, offset);
      const first = block
        .toString('utf8', 0, bytesRead)
        .split('\n')
        .map(entryTime)
        .find(Number.isFinite);
      if (first !== undefined && first < since - LOG_ORDER_SLACK_MS) break;
    }
    return offset;
  } finally {
    await file.close();
  }
}

export async function countLogSignals(path, since, open = createReadStream) {
  const counts = { failed_move_writes: 0, cross_house_authz: 0 };
  const start = await logOffset(path, since);
  const lines = createInterface({ input: open(path, { start }), crlfDelay: Infinity });
  for await (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const timestamp = Date.parse(entry.ts);
    if (!Number.isFinite(timestamp) || timestamp < since) continue;
    if (entry.event === 'game.move-write-failed' && entry.outcome === 'error') {
      counts.failed_move_writes += 1;
    }
    if (entry.event === 'house.authorization-denied' && entry.data?.cross_house === true) {
      counts.cross_house_authz += 1;
    }
  }
  return counts;
}

/** Run one SQL file with the PG* settings. A failure names the reason psql gave. */
export function runPsqlFile(file, label) {
  return new Promise((resolveOutput, reject) => {
    const child = spawn(
      'psql',
      ['-X', '-A', '-t', '-F', '|', '-v', 'ON_ERROR_STOP=1', '-f', file],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 },
    );
    let output = '';
    let problem = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      problem = (problem + chunk).slice(0, 1_000);
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolveOutput(output.trim());
      else {
        const reason = signal === null ? problem.trim() : 'no answer within 10 seconds';
        reject(new Error(`${label} failed: ${reason}`));
      }
    });
  });
}

export async function queryDatabase() {
  const output = await runPsqlFile(signalsSql, 'Pilot database signal query');
  try {
    return JSON.parse(output);
  } catch {
    throw new Error('Pilot database signal output is invalid');
  }
}

export function validateAlertConfig(env, testFire) {
  if (!env.ALERT_WEBHOOK_URL) throw new Error('ALERT_WEBHOOK_URL is required');
  const url = new URL(env.ALERT_WEBHOOK_URL);
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))
  ) {
    throw new Error('ALERT_WEBHOOK_URL must use HTTPS');
  }
  if (testFire !== undefined && !signalNames.includes(testFire)) {
    throw new Error(`Unknown test-fire signal: ${testFire}`);
  }
  if (testFire === undefined) {
    if (!env.PILOT_LOG_FILE) throw new Error('PILOT_LOG_FILE is required');
    if (!env.PGHOST || !env.PGUSER || !env.PGDATABASE || env.PGSSLMODE !== 'require') {
      throw new Error('PGHOST, PGUSER, PGDATABASE and PGSSLMODE=require are required');
    }
  }
  return url;
}

export async function runAlerts({
  env = process.env,
  testFire,
  now = Date.now(),
  query = queryDatabase,
  logs = countLogSignals,
  send = fetch,
} = {}) {
  const url = validateAlertConfig(env, testFire);
  const signals =
    testFire === undefined
      ? { ...(await query()), ...(await logs(resolve(env.PILOT_LOG_FILE), now - 5 * 60_000)) }
      : null;
  const firing = testFire === undefined ? evaluateAlerts(signals) : [testFire];
  const failures = [];
  for (const signal of firing) {
    const options = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        event: 'pilot.alert',
        signal,
        status: 'firing',
        test_fire: testFire !== undefined,
        observed_at: new Date(now).toISOString(),
        ...(signals
          ? {
              value:
                signals[
                  {
                    stale_outbox: 'outbox_age_seconds',
                    failed_move_writes: 'failed_move_writes',
                    cross_house_authz: 'cross_house_authz',
                    db_saturation: 'db_saturation',
                  }[signal]
                ],
            }
          : {}),
      }),
    };
    try {
      const response = await send(url, options);
      if (!response.ok) failures.push(`Alert route rejected ${signal}: HTTP ${response.status}`);
    } catch (error) {
      let detail = '';
      if (error instanceof DOMException && error.name === 'TimeoutError') detail = ': timeout';
      else if (error instanceof TypeError) detail = ': fetch failed';
      failures.push(`Alert request failed for ${signal}${detail}`);
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
  return { event: 'pilot.alert-poll', firing, signals, test_fire: testFire ?? null };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const testFire = process.argv.find((arg) => arg.startsWith('--test-fire='))?.slice(12);
  runAlerts({ testFire })
    .then((result) => console.log(JSON.stringify(result)))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
