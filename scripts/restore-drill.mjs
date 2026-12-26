#!/usr/bin/env node
/** [BM-052] Restore into a fresh, isolated staging database and record the result. */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { access, mkdir, open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { isIPv6 } from 'node:net';
import { fileURLToPath } from 'node:url';

const requireAdapter = createRequire(new URL('../packages/adapters/package.json', import.meta.url));

function isLoopbackHost(hostname) {
  const normalized = hostname.replace(/\.$/, '');
  return (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(hostname) ||
    hostname === '[::1]' ||
    /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(hostname)
  );
}

export function validateConfig(env) {
  if (env.APP_ENV !== 'staging' && env.APP_ENV !== 'local') {
    throw new Error('APP_ENV must be staging or local');
  }
  if (!/^bm_restore_[a-z0-9_]{1,40}$/.test(env.RESTORE_DB_NAME ?? '')) {
    throw new Error('RESTORE_DB_NAME must be a fresh bm_restore_ database');
  }
  if (!env.BACKUP_FILE) throw new Error('BACKUP_FILE is required');
  if (!env.RESTORE_RECORD_PATH) throw new Error('RESTORE_RECORD_PATH is required');
  if (existsSync(resolve(env.RESTORE_RECORD_PATH))) {
    throw new Error('RESTORE_RECORD_PATH already exists');
  }
  const rto = Number(env.RTO_TARGET_SECONDS);
  if (!Number.isInteger(rto) || rto <= 0) throw new Error('RTO_TARGET_SECONDS must be positive');
  if (!env.PGHOST || !env.PGUSER) throw new Error('PGHOST and PGUSER are required');
  if (env.PGHOST.startsWith('[')) throw new Error('PGHOST must not be bracketed');
  const host = isIPv6(env.PGHOST) ? `[${env.PGHOST}]` : env.PGHOST;
  const databaseUrl = new URL(`postgresql://${host}/${env.RESTORE_DB_NAME}`);
  if (
    databaseUrl.pathname !== `/${env.RESTORE_DB_NAME}` ||
    databaseUrl.port !== '' ||
    databaseUrl.search !== '' ||
    databaseUrl.hash !== '' ||
    databaseUrl.username !== '' ||
    databaseUrl.password !== ''
  ) {
    throw new Error('PGHOST must be a bare host name or IP address');
  }
  const localHost = isLoopbackHost(databaseUrl.hostname);
  if (env.APP_ENV === 'staging' && localHost) {
    throw new Error('Use the explicit staging database host, not localhost');
  }
  if (env.APP_ENV === 'local' && !localHost) {
    throw new Error('Local rehearsal requires localhost');
  }
  if (env.PGSSLMODE !== 'require') throw new Error('PGSSLMODE must be require');
  return {
    database: env.RESTORE_DB_NAME,
    databaseUrl,
    backup: resolve(env.BACKUP_FILE),
    record: resolve(env.RESTORE_RECORD_PATH),
    rootCert: env.PGSSLROOTCERT ? resolve(env.PGSSLROOTCERT) : undefined,
    rto,
  };
}

function command(binary, args, options = {}) {
  return new Promise((resolveCommand, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let output = '';
    let errorOutput = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      errorOutput += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolveCommand(output.trim());
      else reject(new Error(`${binary} failed (exit ${code}): ${errorOutput.slice(0, 500)}`));
    });
  });
}

export function verifyReplay(games, Chess) {
  let replayedMoves = 0;
  for (const game of games) {
    const chess = new Chess(game.initial_fen);
    for (const move of game.moves) {
      const actual = chess.move({
        from: move.uci.slice(0, 2),
        to: move.uci.slice(2, 4),
        ...(move.uci.length === 5 ? { promotion: move.uci[4] } : {}),
      });
      if (!actual || actual.san !== move.san || chess.fen() !== move.fen_after) {
        throw new Error(`Move replay failed for game ${game.id} at ply ${move.ply}`);
      }
      replayedMoves += 1;
    }
    if (chess.fen() !== game.current_fen) {
      throw new Error(`Game snapshot differs from replay for ${game.id}`);
    }
  }
  return replayedMoves;
}

const replaySql = `select coalesce(json_agg(games), '[]'::json)::text from (
  select g.id, g.initial_fen, g.current_fen,
    coalesce((select json_agg(json_build_object('ply', m.ply, 'uci', m.uci,
      'san', m.san, 'fen_after', m.fen_after) order by m.ply)
      from moves m where m.game_id = g.id), '[]'::json) as moves
  from games g order by g.id
) games`;

const integritySql = readFileSync(new URL('./restore-integrity.sql', import.meta.url), 'utf8');

export async function runDrill(env = process.env, run = command) {
  const config = validateConfig(env);
  await mkdir(dirname(config.record), { recursive: true });
  // Reserve the evidence path before touching the staging database. A second drill
  // cannot claim it midway through this run and hide the original outcome.
  const recordFile = await open(config.record, 'wx', 0o600);
  const startedAt = new Date();
  const started = performance.now();
  const record = {
    event: 'pilot.restore-drill',
    environment: env.APP_ENV,
    started_at: startedAt.toISOString(),
    database: config.database,
    rto_target_seconds: config.rto,
    status: 'failed',
  };
  try {
    await access(config.backup);
    const pgEnv = config.rootCert ? { ...env, PGSSLROOTCERT: config.rootCert } : env;
    const runPg = (binary, args) => run(binary, args, { env: pgEnv });
    await runPg('pg_restore', ['--list', config.backup]);
    const existing = await runPg('psql', [
      '-X',
      '-A',
      '-t',
      '-v',
      'ON_ERROR_STOP=1',
      '-d',
      'postgres',
      '-c',
      `select 1 from pg_database where datname = '${config.database}'`,
    ]);
    if (existing === '1') throw new Error('Restore database already exists');
    await runPg('createdb', ['--maintenance-db=postgres', config.database]);
    await runPg('pg_restore', [
      '--exit-on-error',
      '--single-transaction',
      '--no-owner',
      '--no-acl',
      '--dbname',
      config.database,
      config.backup,
    ]);
    // Rehearse the latest reversible migration on the restored copy only.
    const { databaseUrl } = config;
    const migrationTool = new URL('../packages/db/src/migrate-cli.ts', import.meta.url);
    databaseUrl.username = encodeURIComponent(env.PGUSER);
    if (env.PGPASSWORD) databaseUrl.password = encodeURIComponent(env.PGPASSWORD);
    if (env.PGPORT) databaseUrl.port = env.PGPORT;
    if (isIPv6(env.PGHOST)) databaseUrl.searchParams.set('host', env.PGHOST);
    databaseUrl.searchParams.set('sslmode', 'require');
    if (config.rootCert) databaseUrl.searchParams.set('sslrootcert', config.rootCert);
    const drillEnv = { ...pgEnv, DATABASE_URL: databaseUrl.toString() };
    // An older backup can end at 0028, whose reversal requires an issuer on every account.
    for (const direction of ['up', 'down', 'up']) {
      await run(
        'pnpm',
        ['--filter', '@between-moves/db', 'exec', 'tsx', fileURLToPath(migrationTool), direction],
        { env: drillEnv },
      );
    }
    const integrity = JSON.parse(
      await runPg('psql', [
        '-X',
        '-A',
        '-t',
        '-v',
        'ON_ERROR_STOP=1',
        '-d',
        config.database,
        '-c',
        integritySql,
      ]),
    );
    if (Object.values(integrity).some((count) => Number(count) !== 0)) {
      throw new Error('Restore integrity checks failed');
    }
    const { Chess } = requireAdapter('chess.js');
    const games = JSON.parse(
      await runPg('psql', [
        '-X',
        '-A',
        '-t',
        '-v',
        'ON_ERROR_STOP=1',
        '-d',
        config.database,
        '-c',
        replaySql,
      ]),
    );
    record.integrity = {
      ...integrity,
      replayed_moves: verifyReplay(games, Chess),
      games_checked: games.length,
    };
    record.status = 'passed';
  } catch (error) {
    record.error = error instanceof Error ? error.message : String(error);
  } finally {
    record.finished_at = new Date().toISOString();
    record.rto_seconds = Math.ceil((performance.now() - started) / 1000);
    record.within_rto = record.status === 'passed' && record.rto_seconds <= config.rto;
    if (record.status === 'passed' && !record.within_rto) {
      record.error = `Restore took ${record.rto_seconds}s, over the ${config.rto}s RTO target`;
    }
    if (!record.within_rto) record.status = 'failed';
    try {
      await recordFile.writeFile(`${JSON.stringify(record, null, 2)}\n`);
    } finally {
      await recordFile.close();
    }
  }
  if (record.status !== 'passed') throw new Error(`Restore drill failed; see ${config.record}`);
  return record;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runDrill()
    .then((record) => console.log(JSON.stringify(record)))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
