# Deploy Between Moves

This guide is the single reference for configuring, deploying, migrating, and rolling back Between Moves (`apps/web` on Vercel and `apps/worker` on Trigger.dev against a TLS PostgreSQL database).

Pilot launch sign-off is tracked separately in [pilot-go-no-go.md](pilot-go-no-go.md) and rehearsed with [pilot-runbook.md](pilot-runbook.md). Local checks never satisfy staging or production launch gates.

## Local vs staging vs production

| Concern           | Local (`APP_ENV=local`)                                                | Staging (`APP_ENV=staging`)                                              | Production (`APP_ENV=production`)                                            |
| ----------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| PostgreSQL        | Disposable TLS container via `pnpm db:test:up` (or own TLS PostgreSQL) | Dedicated staging Neon database (`sslmode=require`)                      | Dedicated production Neon database (`sslmode=require`), least-privilege role |
| Rate limits       | In-memory (`InMemoryRateLimiter`)                                      | Dedicated Upstash Redis (`UpstashRateLimiter`)                           | Dedicated Upstash Redis (`UpstashRateLimiter`)                               |
| Night presence    | In-memory (`EphemeralNightPresenceStore`)                              | Dedicated Upstash Redis (`UpstashNightPresenceStore`)                    | Dedicated Upstash Redis (`UpstashNightPresenceStore`)                        |
| Auth cookies      | Non-`Secure` allowed on `http://localhost:3000`                        | `Secure`, `HttpOnly`, `SameSite=Lax`                                     | `Secure`, `HttpOnly`, `SameSite=Lax`                                         |
| Worker schedules  | Optional (`pnpm trigger:dev` in `apps/worker`)                         | Trigger.dev Staging (`pnpm trigger:deploy --env staging`)                | Trigger.dev Production (`pnpm trigger:deploy`)                               |
| Migrations `down` | Allowed (`pnpm db:migrate:down`)                                       | Allowed on isolated copies (`pnpm pilot:restore-drill`)                  | Blocked by `packages/db/src/migrate-cli.ts` (forward-only)                   |
| What it proves    | Startup validation, migrations, unit/integration/E2E suites, local UI  | Hosted secrets, Upstash, Resend delivery, alerts, restore RTO, soak gate | Live service health (`/healthz`, worker schedules, webhook ingestion)        |

## Environment variables

### Web app (`apps/web`, Vercel)

`apps/web/src/instrumentation.ts` runs `startApplication` -> `loadConfig` (`apps/web/src/config/index.ts`) at boot and exits with code `1` if any required key is missing or invalid. Copy from `apps/web/.env.example`.

| Variable                   | Required | Validation / notes                                                                                                           |
| -------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`             | Yes      | `postgres://` or `postgresql://` URL with `sslmode=require`. Use the least-privilege runtime role, not a superuser.          |
| `BETTER_AUTH_SECRET`       | Yes      | Trimmed string, at least 32 characters. Must match `apps/worker` (used to seal/unseal magic-link and invite payloads).       |
| `APP_ORIGIN`               | Yes      | Valid URL (for example `https://your-site.example`). Enforced on `Origin` checks, auth cookies, and callbacks.               |
| `RESEND_API_KEY`           | Yes      | Non-empty string (validated at web boot even though `apps/worker` performs outbound sends).                                  |
| `RESEND_WEBHOOK_SECRET`    | Yes      | Non-empty `whsec_...` signing secret from the Resend webhook configuration.                                                  |
| `REALTIME_APP_ID`          | Yes      | Non-empty string.                                                                                                            |
| `REALTIME_SERVER_KEY`      | Yes      | Non-empty string. Must match `apps/worker` and must differ from `REALTIME_PUBLIC_KEY`.                                       |
| `REALTIME_PUBLIC_KEY`      | Yes      | Non-empty string. Must differ from `REALTIME_SERVER_KEY`.                                                                    |
| `ANALYSIS_WORKER_URL`      | Yes      | Valid URL (validated at web boot even while analysis is disabled in the worker).                                             |
| `ANALYSIS_WORKER_SECRET`   | Yes      | Non-empty string. Must match `apps/worker` and any deployed analysis engine.                                                 |
| `UPSTASH_REDIS_REST_URL`   | Yes      | Valid URL. Used for rate limiting and Night presence outside `APP_ENV=local`.                                                |
| `UPSTASH_REDIS_REST_TOKEN` | Yes      | Non-empty string. Used with `UPSTASH_REDIS_REST_URL` outside `APP_ENV=local`.                                                |
| `APP_ENV`                  | No       | `local`, `preview`, `staging`, or `production`. If unset, falls back to `VERCEL_ENV` (`preview`/`production`), else `local`. |
| `BUILD_ID`                 | No       | Non-empty build identifier reported by `/healthz`. Falls back to `VERCEL_GIT_COMMIT_SHA`, else `local`.                      |

Note: `apps/web/.env.example` also lists `ANALYSIS_ENABLED` and `ANALYSIS_ENGINE_VERSION` with a worker-only comment. `apps/web/src/config/index.ts` does not read those two variables.

### Worker (`apps/worker`, Trigger.dev)

Set `TRIGGER_PROJECT_ID` in the shell that runs `trigger:dev` or `trigger:deploy`. Copy the remaining keys from `apps/worker/.env.example` into the matching Trigger.dev environment (Staging or Production).

| Variable                  | Required                           | Validation / notes                                                                                                                                                                           |
| ------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRIGGER_PROJECT_ID`      | Deploy shell only                  | Must start with `proj_` (`apps/worker/trigger.config.ts`). Copy from Trigger.dev Project Settings, not the URL slug.                                                                         |
| `DATABASE_URL`            | Yes                                | Same PostgreSQL database as `apps/web`, with `sslmode=require`.                                                                                                                              |
| `BETTER_AUTH_SECRET`      | Yes (outbox)                       | Same value as Vercel; unseals magic-link and invitation outbox payloads.                                                                                                                     |
| `RESEND_API_KEY`          | Yes (outbox)                       | Resend API key for outbound magic links, invitations, and nudges.                                                                                                                            |
| `RESEND_FROM_EMAIL`       | Yes (outbox)                       | Sender address on a domain verified in Resend.                                                                                                                                               |
| `APP_ORIGIN`              | Recommended; required for analysis | Deployed web origin (same as Vercel). Needed for realtime publish, nudge deep links, and analysis callback URLs.                                                                             |
| `REALTIME_SERVER_KEY`     | Recommended                        | Same value as Vercel. If either `APP_ORIGIN` or `REALTIME_SERVER_KEY` is unset, realtime publish is skipped, and the worker logs a `delivery.realtime-publish-skipped` error for each event. |
| `ANALYSIS_ENABLED`        | Set `false` until engine exists    | `runAnalysisWorker` in `apps/worker/src/composition.ts` returns `disabled` only when this is the exact string `false`. Unset leaves analysis enabled.                                        |
| `ANALYSIS_WORKER_URL`     | When analysis is enabled           | Engine endpoint URL that accepts signed job `POST` requests.                                                                                                                                 |
| `ANALYSIS_WORKER_SECRET`  | When analysis is enabled           | Shared HMAC secret; must match `apps/web` and the engine.                                                                                                                                    |
| `ANALYSIS_ENGINE_VERSION` | No                                 | Defaults to `v1` in `apps/worker/src/composition.ts` when unset.                                                                                                                             |

## Deployment and migration order

Follow this order for initial bring-up and for any release that includes new SQL migrations.

### 1. Provision database and roles

- Provision a TLS-enabled PostgreSQL database (Neon in hosted environments; CI tests against PostgreSQL 16.10).
- Maintain two roles: a schema-owner role for running migrations (`pnpm db:migrate`), and a least-privilege runtime role for `apps/web` and `apps/worker` (`CONNECT`, `USAGE` on `public`, `SELECT/INSERT/UPDATE/DELETE` on tables, and no `CREATE` on `public` — the same grant shape `scripts/test-database.sh` creates for `between_moves_app`).

Each role uses its own kind of Neon address:

- **Runtime role: the pooled address** (host name with `-pooler`). Neon's pooler refuses a connection that sends `statement_timeout` or `idle_in_transaction_session_timeout` while it opens (`08P01 unsupported startup parameter`), so the web app and the worker do not send them. Set the limits once on the role, with the role's real name. New connections pick them up.

  ```sql
  alter role between_moves_app set statement_timeout = '30s';
  alter role between_moves_app set idle_in_transaction_session_timeout = '60s';
  ```

- **Schema-owner role: the direct address** (host name without `-pooler`). The migration CLI holds a session lock, which the pooler does not support, and it sends its own limits: five minutes per statement, including the wait for the migration lock, and 60 seconds idle in a transaction.

The client also stops waiting by itself: after 35 seconds for a web or worker query, and after 305 seconds for a migration file, which it sends as one query.

### 2. Apply SQL migrations first

Migration `0029_account_provider_unique` requires a unique `(provider_id, account_id)` pair for every account. If duplicates exist, the migration stops without changing any accounts. Resolve ambiguous links with the account holders before retrying.

Run migrations before deploying application or worker code that expects the new schema. `pnpm db:migrate` acquires PostgreSQL advisory lock `724004`, checks `between_moves_migrations`, and applies each pending numbered directory in `packages/db/migrations/` inside its own transaction (`packages/db/src/migrations.ts`).

```bash
DATABASE_URL="<direct-schema-owner-postgres-url-with-sslmode=require>" pnpm db:migrate
```

Verify the JSON log output `{"event":"db.migration-up","changed":[...]}` lists the expected migrations.

### 3. Deploy the web app (`apps/web`) to Vercel

Set the Vercel project's **Root Directory** to `apps/web`. Include files outside that directory so the build can use the workspace lockfile and shared packages.

`apps/web/vercel.json` selects the Next.js preset. Leave the install command, build command and output directory at their defaults. To check the build locally, run `pnpm install --frozen-lockfile` at the repository root, then run `pnpm build` inside `apps/web`. Next.js writes its output to `.next` in that directory.

After deployment, verify readiness against the deployed origin:

```bash
curl -fsS https://<your-web-origin>/healthz
```

Confirm HTTP `200`, `"status":"ok"`, the expected `build.environment` and `build.id`, and `"database":{"status":"reachable"}`.

### 4. Deploy the Trigger.dev worker (`apps/worker`)

Sign-in magic links, invitations, nudges, season scoring, and Closing Books wait in PostgreSQL `outbox_events` until the worker runs against that same database.

From `apps/worker`, authenticate and deploy with CLI version `4.9.10` (matching `@trigger.dev/sdk` in `apps/worker/package.json`):

```bash
cd apps/worker
pnpm dlx trigger.dev@4.9.10 login
TRIGGER_PROJECT_ID="proj_<id>" pnpm trigger:deploy
```

For Staging (which must use its own database, Redis, and secrets):

```bash
cd apps/worker
TRIGGER_PROJECT_ID="proj_<id>" pnpm trigger:deploy --env staging
```

`apps/worker/trigger.config.ts` discovers tasks under `apps/worker/src/trigger`. Confirm these tasks appear in the Trigger.dev dashboard:

- `outbox-dispatcher-schedule` — runs every minute (`* * * * *`), polling up to 12 times with 5 seconds between polls (`concurrencyLimit: 1`).
- `outbox-dispatcher` — event-triggered task sharing the same concurrency-1 queue.
- `nudge-dispatcher-schedule` — runs every 15 minutes (`*/15 * * * *`, `concurrencyLimit: 1`, `maxAttempts: 3`).
- `analysis-worker-schedule` — runs every minute (`* * * * *`), polling up to 12 times with 5 seconds between polls. With `ANALYSIS_ENABLED=false`, the worker exits before opening a database pool.

The outbox and analysis schedules each reuse one database pool per run. They start work only in the first 60 seconds of the 120-second run limit. This leaves time for the last request and cleanup.

`pnpm trigger:dev` attaches to Trigger.dev's Development environment only while the local process stays running.

### 5. Register the Resend webhook

In Resend, register `https://<your-web-origin>/api/webhooks/resend` (for example `https://between-moves-web.vercel.app/api/webhooks/resend` as illustrated in `apps/worker/.env.example`) and subscribe to at least:

- `email.sent`
- `email.delivered`
- `email.bounced`
- `email.failed`

Copy the webhook signing secret (`whsec_...`) into `RESEND_WEBHOOK_SECRET` on Vercel and redeploy or reload the web environment if needed. That secret is separate from `RESEND_API_KEY`.

## Rollback

### Application and worker rollback

- **Web app:** promote the previous healthy deployment in Vercel and re-check `GET /healthz`.
- **Worker:** redeploy the previous commit from `apps/worker` with `pnpm trigger:deploy` (or `--env staging`).
- Keep schema migrations additive and backward-compatible with the prior release whenever possible so app rollbacks do not require reverting the database.

### Database rollback

- **Production is forward-only.** `packages/db/src/migrate-cli.ts` explicitly throws `Production migrations are forward-only` if `APP_ENV=production` or `VERCEL_ENV=production`. Never run `db:migrate:down` against production. To undo a production schema problem, ship a reviewed forward corrective migration (`up.sql`), or restore from a verified backup if data recovery is required.
- On an isolated copy, set `APP_ENV=local` or `APP_ENV=staging` explicitly. The command reverses only the latest migration in `between_moves_migrations`.

  ```bash
  APP_ENV=local DATABASE_URL="<isolated-copy-url>" pnpm db:migrate:down
  ```

Rehearse backup restore and down/up of the latest migration on an isolated staging copy via `pnpm pilot:restore-drill` (see [pilot-runbook.md](pilot-runbook.md)).

## Analysis engine contract

When `ANALYSIS_ENABLED` is not `false`, `createAnalysisRequestConsumer` creates `analysis_jobs` rows from `game.analysis-requested` events, and `dispatchAnalysisJob` in `packages/application/src/stories/analysis.ts` leases one job at a time:

1. **Worker -> Engine (`POST` to `ANALYSIS_WORKER_URL`):** `createAnalysisJobSubmitter` in `apps/worker/src/modules/stories/analysis.ts` posts JSON containing `jobId`, `gameId`, `engineVersion`, `leaseToken`, and `callbackUrl` (`<APP_ORIGIN>/api/internal/analysis/callback`). Header `x-analysis-signature` is the hex-encoded SHA-256 HMAC of the exact request body using `ANALYSIS_WORKER_SECRET` (`signAnalysisCallback` in `packages/adapters/src/analysis-signature.ts`). The engine must answer with HTTP `202`.
2. **Engine -> Web (`POST /api/internal/analysis/callback`):** `handleAnalysisCallback` in `apps/web/src/server/analysis-callback-handler.ts` enforces a 64 KiB body cap, checks `x-analysis-signature`, and validates the payload:
   - Completed body: `{ jobId, leaseToken, status: "completed", result: { swings: [...] } }`, where each swing has positive integer `ply`, integer `centipawnsBefore` and `centipawnsAfter` (`-100000`..`100000`), and non-empty `bestLine` of 1..32 UCI moves from the position before `ply`.
   - Failed body: `{ jobId, leaseToken, status: "failed" }`.
   - Returns HTTP `204` on processed/duplicate callbacks and HTTP `409` on a stale lease.
3. **Candidates and retries:** `generatePuzzleCandidates` in `apps/web/src/modules/stories/candidates.ts` stores a `puzzle_candidates` row whenever `|centipawnsAfter - centipawnsBefore| >= PUZZLE_SWING_THRESHOLD_CP` (`200`). The stored puzzle position is the board state before that ply, taken from the game's recorded moves. Retries cap at `3` (`maxAttempts`), after which `fail` in `packages/db/src/pg-analysis-job-repository.ts` marks the job `failed`. Engine failures never alter completed games.

When `ANALYSIS_ENABLED=false`, `createAnalysisRequestConsumer` acknowledges `game.analysis-requested` outbox events without creating `analysis_jobs` rows, and `runAnalysisWorker` exits immediately with `disabled`.

## Operational caveats and unresolved owner decisions

- **Process-local realtime fanout:** `RealtimeNightFanout` (`apps/web/src/server/realtime-fanout.ts`) holds SSE subscribers in memory per Next.js instance. Under multi-instance Vercel execution, a worker publish to `/api/internal/realtime/publish` may land on a different instance than an open SSE stream. The Night rail stream covers that itself: every 2 seconds it reads its own Night's events from `outbox_events` and sends what the fan-out did not, so delivery no longer depends on which instance took the publish. Each open rail stream costs one indexed query every 2 seconds, and none once it closes. The live board stream has no such read; its 3-second Game poll is what covers a missed push there, so that poll cannot be lengthened yet. Decide whether hosted multi-instance fanout (for example via a managed pub/sub broker) is worth it before scaling beyond small pilot groups.
- **Unresolved production policies:** this repository does not define the production backup/PITR retention policy, whether production migrations run from CI or an operator workstation, or approved RTO/RPO targets. Record those decisions before production launch.
