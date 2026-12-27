# Architecture

Between Moves is a pnpm workspace with two runtime apps (`apps/web` and `apps/worker`) and six internal packages under `packages/`. PostgreSQL is the single source of truth for application state, sessions, and durable background work.

## System map

Members use the Next.js web app (`apps/web`, deployed on Vercel). Scheduled jobs run in Trigger.dev (`apps/worker`). Both processes share one TLS PostgreSQL database (Neon in hosted environments) and coordinate asynchronous work through the `outbox_events` table. In non-local environments (`APP_ENV` other than `local`), `apps/web` also uses Upstash Redis for shared rate limiting and ephemeral Night presence.

```mermaid
flowchart LR
  browser["Browser"]
  web["apps/web (Next.js / Vercel)"]
  db[("PostgreSQL (Neon, TLS)")]
  redis[("Upstash Redis (non-local)")]
  worker["apps/worker (Trigger.dev)"]
  resend["Resend (email)"]
  engine["Analysis engine (optional)"]

  browser -- "HTTPS + SSE" --> web
  web -- "SQL (pg)" --> db
  web -- "Rate limits & presence" --> redis
  worker -- "Outbox, nudges, leases" --> db
  worker -- "Signed publish" --> web
  worker -- "Email API" --> resend
  resend -- "Signed webhook" --> web
  worker -- "Signed job POST" --> engine
  engine -- "Signed callback" --> web
```

The rendered stack diagram for the four core hosted services (Vercel, Neon, Trigger.dev, and Resend) is in [architecture/stack.png](architecture/stack.png) (dark variant: [architecture/stack-dark.png](architecture/stack-dark.png); source: [architecture/stack.html](architecture/stack.html)). Those static images omit Upstash Redis and the optional external analysis engine shown above.

## Package boundaries

The workspace splits business rules, use-case orchestration, wire contracts, PostgreSQL repositories, external adapters, and structured observability into separate packages.

### Declared workspace dependencies

Each arrow below is an `@between-moves/*` dependency in a package's `package.json`. `pnpm test:docs` checks this diagram against every `package.json` in the workspace.

<!-- doc-claims: package-diagram -->

```mermaid
flowchart TD
  web["apps/web"]
  worker["apps/worker"]
  application["packages/application"]
  adapters["packages/adapters"]
  db["packages/db"]
  domain["packages/domain"]
  contracts["packages/contracts"]
  observability["packages/observability"]

  web --> application
  web --> adapters
  web --> db
  web --> domain
  web --> contracts
  web --> observability
  worker --> application
  worker --> adapters
  worker --> db
  worker --> domain
  worker --> observability
  application --> domain
  adapters --> domain
  adapters --> observability
  db --> domain
```

`packages/contracts`, `packages/domain`, and `packages/observability` depend on no workspace package. `apps/web` is the only workspace package that declares a dependency on `contracts`.

### ESLint import allow-list

`eslint.config.mjs` enforces the architectural allow-list across `apps/worker` and every package under `packages/` (plus `no-cross-package-relative-imports`). Where the allow-list is wider than `package.json`, add the workspace dependency before importing it.

- `domain` may import `@between-moves/contracts` only with `import type`.
- `application` may import `domain` and `contracts`. Its `package.json` depends on `domain` only.
- `db` and `adapters` may import `domain`, `contracts`, and `observability`.
- `contracts` imports no workspace package.
- `observability` imports no workspace package.
- `apps/worker` may import `application`, `domain`, `db`, `adapters`, `contracts`, and `observability`.

`apps/web/eslint.config.mjs` layers Next.js rules, `react/no-danger`, strict `Fen` parsing (`parseFen` / `requireFen`), `board-machine.ts` state isolation in `move-entry.tsx`, and `loading="lazy"` enforcement on `not-found.tsx` images.

| Package / app            | Role                                                                                                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web`               | Next.js App Router pages, HTTP route handlers, composition roots (`src/modules`, `src/server`), config (`src/config/index.ts`), and CSP `src/proxy.ts`.                       |
| `apps/worker`            | Trigger.dev composition root (`src/composition.ts`) and scheduled tasks (`src/trigger/`). Holds no domain policy.                                                             |
| `packages/domain`        | Pure entities, state transitions, validation rules, port interfaces, and deterministic composers (no database or network I/O).                                                |
| `packages/application`   | Use cases and outbox consumers that authorize actions, coordinate ports, and observe transitions.                                                                             |
| `packages/db`            | Hand-written SQL migrations (`migrations/`), `pg` repositories, row parsers, delivery gates, and test-database harness.                                                       |
| `packages/adapters`      | External/runtime adapters: `chess.js` rules (`chess-js-rules-adapter.ts`), Resend client/webhook, AES-GCM delivery codecs, HMAC signing, Upstash Redis, UUIDv7, system clock. |
| `packages/contracts`     | Shared Zod wire schemas and constants (Zod is its only runtime dependency).                                                                                                   |
| `packages/observability` | Structured JSON logger and per-domain metric stubs and event recorders.                                                                                                       |

## Data ownership and persistence invariants

Reviewed SQL files in `packages/db/migrations/` are the only schema definition. No ORM exists (`tooling/migrations-only-schema.test.mjs`). Repositories query with `pg` and validate every returned row at the boundary.

| Domain area       | Tables                                                                                                        | Owner / key invariants                                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Foundation        | `between_moves_migrations`, `house_reference_records`                                                         | Migration runner (`packages/db/src/migrations.ts`) with PostgreSQL advisory lock `724004`; `is_uuid_v7` SQL check.                                                                                                        |
| Identity & auth   | `users`, `sessions`, `accounts`, `verification`                                                               | Better Auth (`apps/web/src/server/auth-options.ts`) + `PgAccountDataRightsRepository`. Deleted accounts are irreversible tombstones (`users_deletion_irreversible` trigger).                                              |
| Houses & invites  | `houses`, `memberships`, `membership_audit`, `invitations`                                                    | `PgHouseCreationRepository`, `PgMembershipAdminRepository`, `PgInvitationRepository`. Pending invitation emails hold a row lock during send ([ADR-0003](architecture/decisions/0003-invitation-row-lock-during-send.md)). |
| Seasons & scoring | `seasons`, `season_charters`, `season_score_ledger`, `season_final_standings`                                 | `PgSeasonRepository`, `PgSeasonScoringRepository`. Unique index `seasons_one_active_or_closing_per_house`; `season_final_standings_immutable` trigger freezes final tables.                                               |
| Nights & chat     | `house_nights`, `night_audit`, `night_rsvps`, `night_attendance`, `night_attendance_events`, `house_messages` | `PgNightRepository`, `PgNightLifecycleRepository`, `PgNightAttendanceRepository`, `PgHouseChatRepository`. Ephemeral Night presence lives in Upstash Redis (or in-memory in `local`), never in PostgreSQL.                |
| Games             | `games`, `open_seats`, `moves`, `game_lifecycle_commands`, `game_reactions`, `game_notes`                     | `PgGameSeatRepository`, `PgSubmitMoveRepository`, `PgGameCompletionRepository`. Moves carry `client_command_id` and `accepted_version` for idempotent submission and optimistic sync.                                     |
| Stories & puzzles | `analysis_jobs`, `puzzle_candidates`, `house_puzzles`, `closing_books`                                        | `PgAnalysisJobRepository`, `PgPuzzleCandidateRepository`, `PgHousePuzzleRepository`, `PgClosingBookRepository`. `closing_books_publication_only` trigger makes published books immutable.                                 |
| Durable delivery  | `outbox_events`, `nudge_deliveries`, `email_delivery_events`                                                  | `PgOutboxRepository`, `PgNudgeRepository`, `EmailDeliveryEventRepository`. State writes and outbox inserts share one `PoolClient` transaction.                                                                            |

### House isolation

Every House-scoped write passes through `createAuthorizeHouseAction` and locks/scopes rows by `house_id`. Non-members receive neutral `404` responses so private Houses do not disclose their existence. `tooling/house-write-isolation-coverage.test.mjs` requires every House write route and application export to be accounted for in `tooling/house-write-paths.mjs`.

## Synchronous and asynchronous paths

### Synchronous HTTP path (`apps/web`)

1. `apps/web/src/proxy.ts` attaches a per-request CSP nonce, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, and `Strict-Transport-Security`.
2. Next.js pages and route handlers under `apps/web/src/app/` delegate to composition modules in `apps/web/src/modules/` or `apps/web/src/server/`.
3. Command handlers verify `Origin` against `APP_ORIGIN`, validate route params and JSON bodies with Zod, apply rate limits (`UpstashRateLimiter` in hosted environments, `InMemoryRateLimiter` when `APP_ENV=local`), and resolve the Better Auth session (`requireViewer`).
4. Application use cases in `packages/application` authorize the House action, apply pure domain logic in `packages/domain`, and call `packages/db` repositories.
5. When a command emits an asynchronous event, the repository writes both the state change and the `outbox_events` row (`enqueueOutboxEvent`) inside the same PostgreSQL transaction.

### Asynchronous worker path (`apps/worker`)

`apps/worker/src/composition.ts` wires three Trigger.dev schedules declared under `apps/worker/src/trigger/` (each with `concurrencyLimit: 1`):

Each minute, the outbox and analysis schedules open one database pool per invocation and poll up to 12 times with 5 seconds between polls. They start new work only in the first 60 seconds. The remaining time lets the last attempt finish and the pool close within the 120-second limit.

- **`outbox-dispatcher-schedule`** (`* * * * *`) and event-triggered **`outbox-dispatcher`** call `runOutboxDispatcher`. Each poll handles up to 20 batches of 50 events. `createOutboxDispatcher` claims one event at a time with `PgOutboxRepository.claimBatch` (`FOR UPDATE SKIP LOCKED`). Each 45-second lease allows for a 30-second email request. PostgreSQL checks the event ID, attempt and lease timestamp before recording success, retry or failure. When recording a success fails, the error ends the run and the event waits for its lease to end, because its delivery did not fail. Exponential backoff starts at the time of failure and ranges from 1 to 300 seconds. `OUTBOX_MAX_ATTEMPTS` caps delivery at 8 attempts. A `PermanentOutboxError` fails the event on the first attempt: a malformed payload, or a 4xx from Resend other than 408, 409 and 429. A 409 that names `invalid_idempotent_request` counts as delivered, because Resend already sent an email for that event. A sealed payload that the worker's key does not open is retried, because the web app can change the secret first. `createOutboxRouter` routes each topic to its consumers.
  - `identity.magic-link-email.requested`, `house.invitation-email.requested`, and `nudge.due` -> email consumers -> Resend (magic links and invitations are unsealed with AES-256-GCM using `BETTER_AUTH_SECRET`).
  - `season.closing` -> `createClosingBookConsumer`. When time remains after dispatch, `repairClosingBooks` also replays up to 10 already-acknowledged `season.closing` events that lack a published book.
  - `game.analysis-requested` -> `createAnalysisRequestConsumer` (creates an `analysis_jobs` row when `ANALYSIS_ENABLED !== 'false'`; otherwise acknowledges without writing a job).
  - `game.completed` -> `createLiveGameAttendanceConsumer`, `createSeasonScoringConsumer`, and `createRealtimePublishConsumer`.
  - `night.attendance-qualified` and `puzzle.published` -> `createSeasonScoringConsumer`.
  - Realtime topics (`REALTIME_PUBLISH_TOPIC_SET`: game, night lifecycle, and chat topics) -> `createRealtimePublishConsumer` -> signed `POST` to `/api/internal/realtime/publish` with a 10-second timeout. When `APP_ORIGIN` or `REALTIME_SERVER_KEY` is unset, the worker skips these events and logs a `delivery.realtime-publish-skipped` error for each one.
- **`nudge-dispatcher-schedule`** (`*/15 * * * *`, max 3 Trigger.dev retries): calls `runNudgeDispatcher`, which queries `dueNudgesAt` (`packages/db/src/due-nudges.ts`) and inserts natural-keyed rows into `nudge_deliveries` plus `nudge.due` outbox events.
- **`analysis-worker-schedule`** (`* * * * *`): returns `'disabled'` immediately when `ANALYSIS_ENABLED === 'false'`; otherwise each poll leases one job in `dispatchAnalysisJob` and posts a signed request to `ANALYSIS_WORKER_URL`.

### Internal callbacks, webhooks, and realtime fanout

- **Realtime fanout (`/api/internal/realtime/publish`):** `handleRealtimePublish` (`apps/web/src/server/realtime-publish-handler.ts`) verifies `x-realtime-signature` with `REALTIME_SERVER_KEY` and publishes into `RealtimeNightFanout` (`apps/web/src/server/realtime-fanout.ts`), which feeds SSE endpoints (`/api/houses/[houseId]/nights/[nightId]/rail/live` and `/api/houses/[houseId]/games/[gameId]/live`). `RealtimeNightFanout` is **process-local** to each Next.js instance, so a publish can land on an instance that holds none of a page's streams.
  - The **Night rail** stream closes that gap itself. Every 2 seconds, next to its presence read, it reads its own Night's events from `outbox_events` (`readNightRailEvents`, `packages/db/src/night-rail-events.ts`) and sends what the fan-out did not. One module holds the rule for which events belong to a Night, in both directions: `nightOfRealtimeEvent` for the publish seam and `readNightRailEvents` for the stream. Both paths go through one per-stream feed (`apps/web/src/server/night-rail-event-feed.ts`), which builds the envelope with the publisher's own `realtimePublishEnvelope` and hands each event id to the page once. Rows become visible in commit order, not in `created_at` order, so each read reaches 10 seconds back behind its cursor.
  - The **live board** still reads its Game every 3 seconds next to its stream. That poll is what covers a missed cross-instance push there, and it cannot be lengthened until the Game stream reads the database the same way.
- **Analysis callback (`/api/internal/analysis/callback`):** `handleAnalysisCallback` (`apps/web/src/server/analysis-callback-handler.ts`) verifies `x-analysis-signature`, enforces a 64 KiB body limit and lease token, updates `analysis_jobs`, and writes `puzzle_candidates` for swings of at least `200` centipawns (`PUZZLE_SWING_THRESHOLD_CP`). See [ops/deploy.md](ops/deploy.md) for the wire contract.
- **Resend webhook (`/api/webhooks/resend`):** verifies `RESEND_WEBHOOK_SECRET` and appends idempotent provider delivery records to `email_delivery_events`.

### Nudge delivery gate

A Nudge email is sent only through `PgNudgeDeliveryGate` (`packages/db/src/pg-nudge-delivery-gate.ts`). `dueNudgesAt` in `packages/db/src/due-nudges.ts` is the sole definition of whether a correspondence turn is still due (`advance` before `move_due_at`, `overdue` from `move_due_at` onward). `NudgeEmailSender` accepts only a branded `VerifiedNudgeDelivery` issued by the gate. The gate holds no row lock across the Resend HTTP call, so a reply or game end during that network gap can still let one email through for the turn that just closed. A Nudge that is no longer due settles with no email (`skipped`).

`architecture/models/nudge-outbox/NudgeOutbox.tla` verifies this rule across retries, lease loss, crashes, and timeouts (`pnpm formal:check`; see [`.claude/skills/verify-nudge-outbox/SKILL.md`](.claude/skills/verify-nudge-outbox/SKILL.md)). The chart below shows a one-worker, one-turn projection of the model (hiding self-loops such as claims, ticks, and lease expiry):

```mermaid
---
title: "Nudge delivery"
---
stateDiagram-v2
  s0: No Nudge queued
  s1: Queued, no email yet
  s2: Still due at the gate
  s3: Email sent, row not settled
  s4: No email, row settled
  s5: Email sent, row settled
  s6: No email, row failed
  s7: Email sent, row failed
  [*] --> s0
  s0 --> s1: the dispatcher queues the Nudge
  s1 --> s2: the gate finds it still due
  s2 --> s1: the worker stops or Resend fails first
  s2 --> s3: Resend accepts the email
  s1 --> s4: the gate found it no longer due, and the row settles
  s3 --> s5: the outbox marks it sent
  s1 --> s6: the retry window or the attempts run out
  s3 --> s7: the retry window or the attempts run out
```

## End-to-end flow: closing a Season and binding its Closing Book

Closing a Season exercises the full synchronous command path, transactional outbox, worker composition, repeatable-read snapshotting, immutability triggers, and authenticated read-back.

```mermaid
sequenceDiagram
  autonumber
  actor Owner as Owner / Steward (Browser)
  participant Web as apps/web (Next.js)
  participant App as packages/application
  participant DB as PostgreSQL
  participant Worker as apps/worker (Trigger.dev)

  Owner->>Web: Click "Close and finalize standings"<br/>POST /api/houses/{h}/seasons/{s}/close
  Web->>Web: resolveSeasonBoundary (Origin, UUID, Better Auth)
  Web->>App: closeSeason() -> authorize close_season
  App->>DB: Tx 1 beginClosing(): lock House & Season,<br/>check pending scores, snapshot season_final_standings,<br/>set state='closing', insert outbox season.closing
  App->>DB: Tx 2 finalize(): lock House & Season,<br/>set state='closed' & closed_at
  App-->>Web: SeasonCloseResult (frozen standings)
  Web-->>Owner: 200 JSON (private, no-store) + router.refresh()

  Note over Owner,Web: Opening /h/{h}/closing-book now shows "Being bound."

  Worker->>DB: PgOutboxRepository.claimBatch() (SKIP LOCKED)
  Worker->>App: createClosingBookConsumer.consume(season.closing)
  App->>DB: readSource() in REPEATABLE READ READ ONLY<br/>(standings, games, swings, puzzles, nights, attendance <= closingAt)
  App->>App: composeClosingBook() (pure domain)
  App->>DB: saveGenerated() -> closing_books (state='generated')
  App->>DB: publish() -> closing_books (state='published')
  Worker->>DB: markSent(event.id)

  Owner->>Web: GET /h/{h}/closing-book
  Web->>App: readClosingBook() -> authorize view_house_content
  App->>DB: PgClosingBookRepository.readLatest()
  DB-->>Web: Published book + withFormerMembers() masking
  Web->>Web: Log bm.closing_book.viewed
  Web-->>Owner: Rendered ClosingBookView booklet
```

Step by step in the code:

1. **UI confirmation (`apps/web/src/app/h/[houseId]/season/close-season-panel.tsx`):** On `/h/[houseId]/season`, `CloseSeasonPanel` shows an inline confirmation for an `active` Season (or a direct **Finish closing** retry button for a stranded `closing` Season) and sends `POST /api/houses/{houseId}/seasons/{seasonId}/close`.
2. **HTTP boundary and composition (`apps/web/src/app/api/houses/[houseId]/seasons/[seasonId]/close/route.ts` and `apps/web/src/modules/seasons/close.ts`):** `createCloseSeasonHandler` calls `resolveSeasonBoundary` (`apps/web/src/server/season-command-boundary.ts`) to verify `Origin === APP_ORIGIN`, UUID params, and a valid Better Auth session (`requireViewer`), then wires `PgSeasonRepository` and `closeSeason`.
3. **Authorization and two-transaction close (`packages/application/src/seasons/season-lifecycle.ts` and `packages/db/src/pg-season-repository.ts`):** `closeSeason` checks `close_season` (Owner or Steward only) and runs two separate transactions:
   - **`beginClosing`:** locks the active House and Season, then calls `snapshotAndEnqueueClosing` in `packages/db/src/pg-season-closing.ts`. If any scoring event for this Season through `closingAt` remains unsent, this transaction rolls back. The endpoint returns HTTP 409 and the host can retry after scoring finishes. Otherwise it totals `season_score_ledger` rows created at or before `closingAt` (including active Members with zero points), ranks ties via `rankFinalStandings`, inserts into `season_final_standings` (guarded by `season_final_standings_immutable` in `packages/db/migrations/0024_season_closing/up.sql`), moves `seasons.state` to `closing` while incrementing `outbox_sequence`, and inserts `season.closing` into `outbox_events` on the **same `PoolClient`**. Replays on a `closing` or `closed` Season return the frozen snapshot without re-enqueuing.
   - **`finalize`:** moves `seasons.state` from `closing` to `closed` and sets `closed_at` without waiting for Closing Book generation. If `finalize` fails after `beginClosing` committed, retrying the close endpoint resumes cleanly from `closing`.
4. **Immediate browser response:** The handler logs `season.closed`, responds with HTTP `200` and `Cache-Control: private, no-store`, and `CloseSeasonPanel` calls `router.refresh()`. Until the worker publishes the book, `/h/[houseId]/closing-book` renders `"Being bound."` (`ClosingBookView`).
5. **Worker generation and publication (`apps/worker/src/trigger/outbox-dispatcher.ts`, `apps/worker/src/composition.ts`, `packages/application/src/stories/closing-book.ts`, `packages/db/src/pg-closing-book-repository.ts`):** `outbox-dispatcher-schedule` leases `season.closing` and routes it to `createClosingBookConsumer`:
   - `PgClosingBookRepository.readSource` runs inside a single `REPEATABLE READ READ ONLY` transaction to snapshot frozen standings, completed games, analyzed swings (`puzzle_candidates` joined with `moves`), published `house_puzzles`, started `house_nights`, and `night_attendance`, all cut off at `closingAt`.
   - `composeClosingBook` (`packages/domain/src/stories/closing-book.ts`) deterministically builds totals, per-member participation, up to 5 non-zero Season awards, top 3 memorable swings (`CLOSING_BOOK_SWING_LIMIT`, max one per game), scoresheet, and puzzles.
   - `saveGenerated` inserts one row per Season (`state = 'generated'`, `ON CONFLICT DO NOTHING`), then `publish` flips `state` to `'published'` and sets `published_at` (the only update allowed by `closing_books_publication_only` in `packages/db/migrations/0025_closing_books/up.sql`).
   - `createOutboxDispatcher` sets `outbox_events.sent_at`. `repairClosingBooks` runs when time remains after dispatch as a safety net for acknowledged `season.closing` events with no published book.
6. **Read-back in the browser (`apps/web/src/app/h/[houseId]/closing-book/page.tsx`, `apps/web/src/modules/stories/closingBook.ts`, `apps/web/src/app/h/[houseId]/closing-book/closing-book-view.tsx`):** `ClosingBookPage` validates `houseId` and calls `readHouseClosingBook` -> `readClosingBook` -> `PgClosingBookRepository.readLatest`. Non-members receive `notFound()` (neutral `404`). For active Members, `withFormerMembers` masks any deleted account as `Former member` at read time without mutating the immutable JSONB payload, `bm.closing_book.viewed` is logged (recording `actor_role` so pilot renewal queries can exclude the Owner), and `ClosingBookView` renders the cover, awards, participation roll, swings, games, puzzles, colophon, and next-Season prompt.

## Where to make common changes

| Goal                                      | Primary files to change                                                                                                                                                              | Required verification / guard                                                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Add a House write command                 | `packages/domain`, `packages/application`, `packages/db`, `apps/web/src/modules` or `server`, `apps/web/src/app/api/houses/...`, `tooling/house-write-paths.mjs`                     | `pnpm test:isolation-coverage` (in `pnpm test`) and `pnpm check`.                                                                      |
| Change database schema                    | New `packages/db/migrations/NNNN_name/up.sql` and `down.sql`, plus `packages/db/src/` queries & row parsers                                                                          | Hand-written SQL only (`pnpm test:migrations-only`); test `up` -> `down` -> `up`.                                                      |
| Add an outbox topic and worker consumer   | Topic constant in `packages/domain`, `enqueueOutboxEvent` on same DB client, consumer in `packages/application`, route in `apps/worker/src/composition.ts`                           | Integration test + worker dispatch test; update `ARCHITECTURE.md` if async topology changes.                                           |
| Change Season, Night, Game, or Seat rules | `packages/domain/src/{seasons,nights,games}`, `packages/application`, `packages/db`                                                                                                  | Read [architecture/lifecycles.md](architecture/lifecycles.md) first; update diagrams if states move.                                   |
| Change the Game board client state        | `apps/web/src/app/h/[houseId]/games/[gameId]/board-machine.ts`, `board-store.ts`, `move-entry.tsx`, `architecture/models/board/BoardState.tla`                                       | Follow [`.claude/skills/verify-board-state/SKILL.md`](.claude/skills/verify-board-state/SKILL.md) and `pnpm formal:board-conformance`. |
| Change Nudge scheduling or delivery       | `packages/db/src/due-nudges.ts`, `pg-nudge-delivery-gate.ts`, `packages/application/src/delivery/nudges.ts`                                                                          | Follow [`.claude/skills/verify-nudge-outbox/SKILL.md`](.claude/skills/verify-nudge-outbox/SKILL.md) and `pnpm formal:check`.           |
| Add a web page or modify CSS              | `apps/web/src/app/...`                                                                                                                                                               | `pnpm lint:css` (`globals.css` base rules & 1rem field floor) and `pnpm test:e2e` (touch & preload).                                   |
| Add or change an environment variable     | `apps/web/src/config/index.ts`, `apps/web/.env.example`, `apps/worker/src/composition.ts`, `apps/worker/.env.example`, `apps/web/e2e/environment.ts`, [ops/deploy.md](ops/deploy.md) | `pnpm check` and update [ops/deploy.md](ops/deploy.md) in the same commit.                                                             |

## Deeper architecture docs

- [architecture/lifecycles.md](architecture/lifecycles.md) — Season, Night, Game, Open seat, Game board client reducer, and Account data-rights state machines.
- [architecture/models/README.md](architecture/models/README.md) — TLA+ formal models (`board/` and `nudge-outbox/`) and how TLC verifies them.
- [architecture/decisions/README.md](architecture/decisions/README.md) — Architectural decision records (`0001` through `0003`).
- [ops/deploy.md](ops/deploy.md) — Runtime environment variables, deployment order, rollback rules, and the external analysis engine contract.
