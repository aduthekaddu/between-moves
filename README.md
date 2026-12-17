# Between Moves

Between Moves is a private chess house for a small group of people who already know one another. It is built for friend groups, small clubs, and families who want one private table without public feeds, matchmaking queues, or strangers.

## What you can do

- **Join by invitation, sign in without passwords.** Accounts use email magic links through Better Auth. Houses are private and return not-found responses to non-members.
- **Play correspondence games between gatherings.** Open a seat or send a direct challenge, submit moves with a five-second undo window, set per-move deadlines from the Season Charter, and queue advance and overdue nudge reminders.
- **Host weekly live Between Moves Nights.** Run four scheduled Nights per Season with live clocks, a multi-board rail, real-time updates, ephemeral presence, attendance tracking, and one House chat.
- **Run four-week Seasons with one scoring table.** Owners and Stewards draft and publish a Charter with a fixed points recipe (1 for a completed game, +2 for a win, +1 for a draw, 1 for qualified Night attendance, 1 for a published House Puzzle, capped at 8 games, 4 Nights, and 2 puzzles).
- **Turn finished games into House stories.** Leave post-game reactions and notes, review engine-detected evaluation swings as House Puzzles (when an analysis engine is configured), and close each Season to freeze standings and bind a permanent Closing Book.
- **Manage Houses and personal data.** Owners and Stewards invite or remove members, assign roles, assign Night hosts, and transfer ownership. Any signed-in member can export their data (`GET /api/account/export`) or irreversibly delete their account (`POST /api/account/delete`) after transferring any active House they own.

## Documentation map

| Audience             | Start here                                                                                                                            | What it covers                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| First-time local run | This README                                                                                                                           | Shortest verified local quickstart from a clean checkout.                                                        |
| Contributors         | [CONTRIBUTING.md](CONTRIBUTING.md)                                                                                                    | Clean-checkout workflow, verification matrix, CI jobs, database migrations, formal models, and PR proof rules.   |
| Engineers            | [ARCHITECTURE.md](ARCHITECTURE.md)                                                                                                    | Runtime system map, package boundaries, data ownership, sync and async paths, and a full Season-closing trace.   |
| Domain reference     | [architecture/lifecycles.md](architecture/lifecycles.md)                                                                              | Verified state machines for Season, Night, Game, Open seat, Game board client state, and Account data rights.    |
| Formal models & ADRs | [architecture/models/README.md](architecture/models/README.md) & [architecture/decisions/README.md](architecture/decisions/README.md) | TLA+ concurrency specs, board conformance checks, and architectural decision records.                            |
| Operators & deploys  | [ops/deploy.md](ops/deploy.md)                                                                                                        | Environment variables, Vercel + Neon + Trigger.dev + Resend deployment, migration order, rollback, and analysis. |
| Pilot operators      | [ops/pilot-runbook.md](ops/pilot-runbook.md) & [ops/pilot-go-no-go.md](ops/pilot-go-no-go.md)                                         | Staging dashboards, alert polling, restore drills, 28-day product metrics, and the pilot launch gate.            |

## Requirements

| Tool                  | Version / detail                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Node.js               | 24 (`.node-version`; `mise.toml` configures `mise` if you use it). pnpm fails outside `engines.node` (`>=24 <25`). |
| pnpm                  | 11.24.0 (`packageManager` in `package.json`). Activate it through Corepack, not a standalone binary.               |
| Docker & `openssl`    | Starts a disposable TLS PostgreSQL 16.10 container (`pnpm db:test:up`) for the quickstart and database tests.      |
| PostgreSQL (optional) | Bring your own PostgreSQL 16+ instance instead of Docker; `DATABASE_URL` must include `sslmode=require`.           |
| Trigger.dev CLI       | 4.5.6, needed only when running or deploying `apps/worker` (see [ops/deploy.md](ops/deploy.md)).                   |

## Local quickstart

This path starts the web app against a clean local TLS PostgreSQL container from the repository root.

1. Activate the pinned pnpm and install workspace dependencies.

   ```bash
   corepack enable
   pnpm install
   ```

2. Start the local TLS PostgreSQL container. This creates `.test-database/env` with `TEST_DATABASE_URL` (schema owner, for migrations) and `TEST_RUNTIME_DATABASE_URL` (least-privilege runtime role `between_moves_app`, for the web app).

   ```bash
   pnpm db:test:up
   ```

3. Apply all reviewed SQL migrations using the schema-owner URL. `pnpm db:migrate` reads `DATABASE_URL` from the shell, not from `apps/web/.env.local`. (Do not `source .test-database/env` directly in bash/zsh, because the query string contains an unquoted `&`.)

   ```bash
   DATABASE_URL="$(grep '^TEST_DATABASE_URL=' .test-database/env | cut -d= -f2-)" pnpm db:migrate
   ```

4. Create `apps/web/.env.local` from `apps/web/.env.example` and configure the local runtime database URL and auth secret.

   ```bash
   cp apps/web/.env.example apps/web/.env.local
   ```

   Edit `apps/web/.env.local`:
   - Set `DATABASE_URL` to the `TEST_RUNTIME_DATABASE_URL` value from `.test-database/env` (or any PostgreSQL URL with `sslmode=require`).
   - Set `BETTER_AUTH_SECRET` to a random string of at least 32 characters.
   - Keep `APP_ORIGIN=http://localhost:3000`, `APP_ENV=local`, and distinct `REALTIME_PUBLIC_KEY` and `REALTIME_SERVER_KEY` values.

   With `APP_ENV=local`, `apps/web` uses an in-memory rate limiter and process-local Night presence instead of calling Upstash Redis, and allows non-HTTPS cookies on `http://localhost:3000`. Placeholder values for Resend, Upstash, Realtime, and Analysis pass startup validation in local mode. See [ops/deploy.md](ops/deploy.md) for every variable and validation rule.

5. Start the web app.

   ```bash
   pnpm dev
   ```

6. Verify the server is healthy.

   - Open `http://localhost:3000` to view the landing page.
   - Check `http://localhost:3000/healthz` and confirm it returns HTTP `200` with `"status":"ok"` and `"database":{"status":"reachable"}`.

`apps/web/src/instrumentation.ts` runs `startApplication` on boot and exits with status `1` if any required environment variable is missing or invalid, including a `DATABASE_URL` without `sslmode=require`.

### Notes on local limits

- **Outbound email and worker jobs:** Magic-link sign-in, invitations, and nudges write events into PostgreSQL `outbox_events`. Without `apps/worker` and a verified Resend domain, no email leaves your machine. To exercise full authenticated journeys locally without external services, run the integration and end-to-end test suites described in [CONTRIBUTING.md](CONTRIBUTING.md).
- **Disposable test database:** `pnpm check`, `pnpm test:integration`, and `pnpm test:e2e` reuse and reset the `between-moves-test-db` container started by `pnpm db:test:up`. Point `apps/web/.env.local` at a separate TLS PostgreSQL database if you want persistent local data.
- **Cleanup:** Stop and remove the local container and `.test-database/env` with `pnpm db:test:down`.

## Project status and governance

This repository is marked `"private": true` in `package.json` and currently has no top-level `LICENSE` file (only font licenses under `apps/web/src/fonts/`), no security reporting policy, and no code of conduct. Open-source licensing and security disclosure rules remain an open owner decision.
