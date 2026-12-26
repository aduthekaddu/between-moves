# Pilot operations runbook

Use this runbook to operate and verify a Between Moves staging pilot. Deployment and environment setup live in [deploy.md](deploy.md). Pilot launch sign-off lives in [pilot-go-no-go.md](pilot-go-no-go.md).

## Local proof vs staging requirements

Local commands verify script logic, SQL syntax, and disposable Docker restore mechanics, but **never** satisfy the staging pilot gates:

- **Local proof (development evidence only):** `pnpm test:pilot-ops`, `pnpm pilot:alerts --test-fire=...` against `http://127.0.0.1`, `APP_ENV=local pnpm pilot:restore-drill` against a local Docker container, and local Playwright runs (`pnpm test:e2e`).
- **Staging proof (required for launch sign-off):** central JSONL logs aggregated from every deployed staging web and worker instance, a read-only TLS staging PostgreSQL role, live HTTPS alert receiver acknowledgements for all four signals, an `APP_ENV=staging` restore drill against a non-localhost staging host within the owner-approved RTO, and staging Playwright/soak artifacts.

Note: web process metrics are currently local in-process stubs (`packages/observability`). Compare the signal inventory below against live staging JSONL logs before treating any dashboard as complete.

## Prerequisites and unresolved owner inputs

All operator scripts require PostgreSQL client tools (`psql`, and for restore drills `pg_dump`, `pg_restore`, `createdb`) matching the PostgreSQL server major version (`16` in CI).

Before running a staging exercise, the pilot owner must supply these values (not defined in this repository, because the previously cited external operations document is not tracked here):

1. **Approved `RTO_TARGET_SECONDS`** for backup restore drills.
2. **Alert webhook receiver (`ALERT_WEBHOOK_URL`)** and on-call routing destination.
3. **Central JSONL log aggregation pipeline** (`PILOT_LOG_FILE`) collecting structured logs from every web and worker instance.
4. **Approved staging backup process** producing custom-format dumps (`pg_dump -Fc`).

## 1. Build the six-view pilot dashboard

Collect one central JSONL log stream (`PILOT_LOG_FILE`) from every web and worker instance, and configure a read-only TLS PostgreSQL connection (`PGHOST`, `PGUSER`, `PGDATABASE`, `PGSSLMODE=require`, plus `PGPORT`/`PGPASSWORD` as required by `psql`). Keep `house_id`, `actor_id`, and `command_id` out of dashboard labels and alert payloads. Grant the read-only role `pg_read_all_stats` for an exact `db_saturation`: without it PostgreSQL hides what kind of session another role holds, and the count also includes parallel query workers.

| View           | Automated source in `scripts/pilot-dashboard.mjs`                                                                                  | Additional manual / external check                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Move           | `game.move-accepted` (count & p95 `duration_ms`), `game.move-write-failed` (`outcome: "error"`)                                    | Check `game.move-rejected` in central logs for client/rule rejection spikes |
| Delivery       | Live DB `outbox_age_seconds`; `delivery.outbox-dispatch-complete` fields `outbox_retry_total` and `email_send_total` (28-day sums) | Inspect failed outbox rows if retries climb                                 |
| Realtime       | `realtime.token-issued` (28-day count); `delivery.outbox-dispatch-complete` field `realtime_publish_delay_ms` (28-day p95)         | Check realtime publish failures in worker logs                              |
| Security       | `house.authorization-denied` (`data.cross_house: true`), `rate-limit.store-unavailable`                                            | Expect zero cross-house denials in a clean soak                             |
| Infrastructure | Client DB sessions in every database vs `max_connections` (`db_saturation`); `db.connection-failed`                                | Monitor `GET /healthz` externally for HTTP 200 readiness                    |
| Product        | Five 28-day SQL rows from `ops/product-metrics.sql`                                                                                | Query `bm.closing_book.viewed` in central logs separately (excluding Owner) |

Generate the private aggregate HTML dashboard:

```bash
PILOT_LOG_FILE="/path/to/central.jsonl" \
PILOT_DASHBOARD_PATH="/path/to/private/pilot-dashboard.html" \
PGHOST="<staging-host>" PGUSER="<readonly-user>" PGDATABASE="<db>" PGSSLMODE=require \
pnpm pilot:dashboard
```

Refresh on the staging scheduler and serve the output file only to operators (`scripts/pilot-dashboard.mjs` writes it atomically with mode `0600` and includes no member or house IDs). Values with no log entry behind them render as `n/a`. The worker starts its counters at zero for each dispatch, so the dashboard adds up the lines in the window.

## 2. Poll alerts and test-fire each route

`scripts/pilot-alerts.mjs` polls four signals and posts JSON (`event: "pilot.alert"`) to `ALERT_WEBHOOK_URL`:

| Signal               | Source (window)                                                                 | Threshold       |
| -------------------- | ------------------------------------------------------------------------------- | --------------- |
| `stale_outbox`       | Live DB oldest unsent, unfailed `outbox_events` row                             | `>= 300` s      |
| `failed_move_writes` | `PILOT_LOG_FILE` `game.move-write-failed` (`outcome: "error"`, trailing 5 min)  | `> 0`           |
| `cross_house_authz`  | `PILOT_LOG_FILE` `house.authorization-denied` (`data.cross_house: true`, 5 min) | `> 0`           |
| `db_saturation`      | Client DB sessions in every database / `max_connections`                        | `>= 0.80` (80%) |

Schedule polling once per minute on staging with `ALERT_WEBHOOK_URL` (HTTPS required for non-localhost hosts), `PILOT_LOG_FILE`, and read-only `PGHOST`, `PGUSER`, `PGDATABASE`, and `PGSSLMODE=require`:

```bash
pnpm pilot:alerts
```

The poll attempts each firing signal once, even if a previous request failed. It lists failed signals and exits non-zero after the last attempt. Monitor the runner itself because it also exits non-zero when PostgreSQL or the log file is unavailable. A failed query prints the reason `psql` gave. Configure the receiver to deduplicate repeated `signal` values and route all four signals to the pilot on-call channel.

### Test-fire each route

`--test-fire=<signal>` requires only `ALERT_WEBHOOK_URL` (it does not read PostgreSQL or `PILOT_LOG_FILE`) and sends `"test_fire": true`. `http://127.0.0.1` and `http://localhost` are accepted only for local testing; staging must use HTTPS.

```bash
ALERT_WEBHOOK_URL="https://<staging-receiver>" pnpm pilot:alerts --test-fire=stale_outbox
ALERT_WEBHOOK_URL="https://<staging-receiver>" pnpm pilot:alerts --test-fire=failed_move_writes
ALERT_WEBHOOK_URL="https://<staging-receiver>" pnpm pilot:alerts --test-fire=cross_house_authz
ALERT_WEBHOOK_URL="https://<staging-receiver>" pnpm pilot:alerts --test-fire=db_saturation
```

Save the receiver acknowledgement and destination for each signal in [pilot-go-no-go.md](pilot-go-no-go.md).

## 3. Rehearse backup restore and latest migration

`scripts/restore-drill.mjs` restores a custom-format backup (`pg_dump -Fc`) into a brand-new database, applies any pending migrations, reverses and reapplies the single latest migration (`packages/db/src/migrate-cli.ts` `down` then `up`), checks move sequence continuity, recomputes `season_final_standings` against `season_score_ledger`, checks zero cross-house foreign references, replays every stored UCI move through the pinned `chess.js` library against stored SAN/FEN snapshots, and writes a JSON evidence record (even on failure).

### Staging rehearsal (required for launch gate)

Required environment variables:

- `APP_ENV=staging` (`production` and any value other than `staging` or `local` are rejected)
- `PGHOST` (explicit staging host; `localhost`, `127.0.0.1` and `::1` are rejected when `APP_ENV=staging`), `PGUSER` (must be able to create the isolated database and run migrations), `PGSSLMODE=require` (plus `PGPORT`/`PGPASSWORD` as needed)
- `BACKUP_FILE` (path to custom-format `pg_dump -Fc` backup from the approved backup process)
- `RESTORE_DB_NAME` (must match `bm_restore_[a-z0-9_]{1,40}` and must not already exist)
- `RESTORE_RECORD_PATH` (output JSON path; must not already exist)
- `RTO_TARGET_SECONDS` (positive integer, set to the owner-approved target)

```bash
pnpm pilot:restore-drill
```

Never point `RESTORE_DB_NAME` at the live application database. Keep the restored database long enough for inspection, then drop it under your staging change procedure.

### Local Docker rehearsal (development evidence only)

Create a custom-format backup from the disposable container. Use matching versions of `psql`, `pg_restore` and `createdb`. Set `APP_ENV=local`, `PGSSLMODE=require` and a local `PGHOST` (`127.0.0.1` or `localhost` for `pnpm db:test:up`, or `::1` for an IPv6-enabled container). For the test container from `pnpm db:test:up`, set `PGSSLROOTCERT` to its generated `server.crt` in `.test-database`. Relative paths are resolved before running migrations so the PostgreSQL tools and migrations use the same certificate. The script records `"environment": "local"`. Local runs and trial RTO numbers cannot satisfy the staging launch gate.

## 4. Read the 28-day product metrics

Run the aggregate query (`ops/product-metrics.sql`) with a read-only TLS `PG*` environment (`PGHOST`, `PGUSER`, `PGDATABASE`, `PGSSLMODE=require`; the SQL file header also supports `psql -X -v ON_ERROR_STOP=1 -d "$DATABASE_URL" -f ops/product-metrics.sql`):

```bash
pnpm pilot:metrics
```

It returns five aggregate rows (no House or Member IDs) over the trailing 28 days:

| Metric                                 | Unit / expected range          | Meaning                                                                                                                                     |
| -------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `houses_with_a_move_28d`               | Count (`0..sample_size`)       | Active Houses with at least one move (`sample_size` = active Houses)                                                                        |
| `active_member_rate_28d`               | Rate (`0..1`)                  | Active Members with a move, Night join, or chat message                                                                                     |
| `night_attendance_rate_28d`            | Rate (`0..1`)                  | Active Members who attended an ended Night                                                                                                  |
| `correspondence_move_median_hours_28d` | Hours (`>= 0`)                 | Median interval between consecutive correspondence moves. The first move of a game has no interval, so the wait for an opponent is left out |
| `published_puzzles_28d`                | Count (`value == sample_size`) | House Puzzles published in the trailing 28 days                                                                                             |

Save all five values and their sample sizes. A zero sample size is not evidence of engagement.

Because Closing Book views are not stored in PostgreSQL, compute repeat Closing Book readers separately from the central JSONL log stream by grouping `bm.closing_book.viewed` events by `data.actor_membership_id` and `data.season_id`, excluding `data.actor_role = "owner"`.

## 5. Run the staging soak and decide go or no-go

Against a production build on staging:

1. Run the full core-loop end-to-end suite and the 360 px / 768 px accessibility, keyboard, overflow, navigation budget (< 5 s), and visual baseline suite (`apps/web/e2e/pilot-accessibility.spec.ts`).
2. Confirm zero `house.authorization-denied` (`data.cross_house: true`) events over the clean soak window.
3. Review the six dashboard views, all four alert receiver acknowledgements, the staging restore-drill JSON record, and the product metrics.
4. Record every artifact link, owner, and timestamp in [pilot-go-no-go.md](pilot-go-no-go.md). Launch stays **NO-GO** until a human decision maker signs off after every gate is green.
