# Contributing

This guide takes you from a clean checkout to a verified pull request. Follow the install steps in [README.md](README.md) first, and read [ARCHITECTURE.md](ARCHITECTURE.md) before changing package boundaries, state transitions, or worker flows.

All commands below run from the repository root unless a step names a specific package.

## Clean checkout to first pull request

1. **Match the pinned toolchain.** Put Node 24 (`.node-version`) first on `PATH` and run pnpm 11.24.0 through Corepack (`corepack enable`). If you use `mise`, run commands via `mise exec -- pnpm ...`. A standalone pnpm binary can check its own bundled Node and fail with `ERR_PNPM_UNSUPPORTED_ENGINE`. Every workspace `package.json` declares `"engines": { "node": ">=24 <25" }`, and `pnpm-workspace.yaml` sets `engineStrict: true`.
2. **Install dependencies and verify your baseline.**

   ```bash
   pnpm install
   pnpm db:test:up
   pnpm check
   ```

3. **Create a focused branch.** Make small changes that keep code, schema migrations, tests, and docs in sync in the same commit.
4. **Run the checks for every surface you touched.** Use the matrix below. `pnpm check` covers formatting, lint, typecheck, unit/tooling tests, and PostgreSQL integration tests, but it does **not** run `pnpm build`, `pnpm test:e2e`, `pnpm traceability:check`, or the TLA+ formal checks.
5. **Show what you verified in the pull request.** Follow [How to report verification](#how-to-report-verification) so reviewers can see exact proof and any checks that did not run.

## Which checks to run

| What changed                                                 | Required local commands                                                                                                               |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Documentation (`.md`) only                                   | `pnpm format:check && pnpm test:docs`                                                                                                 |
| TypeScript in `apps/` or `packages/`                         | `pnpm db:test:up && pnpm check && pnpm build`                                                                                         |
| Any web page, layout, component, or CSS in `apps/web`        | `pnpm db:test:up && pnpm check && pnpm build && pnpm test:e2e`                                                                        |
| SQL migrations in `packages/db/migrations/`                  | `pnpm db:test:up && pnpm check && pnpm build` (verify both `up.sql` and `down.sql`)                                                   |
| Any House write route or use case                            | Register the path in `tooling/house-write-paths.mjs` and run `pnpm check` (`pnpm test:isolation-coverage` enforces it)                |
| A BM-051 security criterion or mapped test                   | `pnpm traceability:generate && pnpm traceability:check`                                                                               |
| Any file under `architecture/models/`                        | `pnpm formal:selftest && pnpm formal:check`                                                                                           |
| `BoardState.tla` or `board-machine.ts` / `board-store.ts`    | `pnpm formal:check && pnpm formal:board-conformance` plus `pnpm --filter @between-moves/web exec vitest run board-machine move-entry` |
| Nudge scheduling or delivery (`dueNudgesAt`, gate, consumer) | Follow [`.claude/skills/verify-nudge-outbox/SKILL.md`](.claude/skills/verify-nudge-outbox/SKILL.md) and run `pnpm formal:check`       |
| Pilot scripts or `ops/product-metrics.sql`                   | `pnpm test:pilot-ops` (included in `pnpm test`)                                                                                       |
| IANA time zone tables                                        | `pnpm time-zones:generate /usr/share/zoneinfo/tzdata.zi` and `pnpm check`                                                             |

### Formatting and linting

- Run `pnpm format` whenever `pnpm format:check` fails. CI fails on any unformatted file. `.prettierignore` excludes generated `tooling/traceability-matrix.md` and `architecture/stack.html`.
- `pnpm lint` runs three checks: `pnpm lint:boundaries` (workspace import allow-list across `apps/worker` and `packages/*`), `pnpm lint:css` (`tooling/css-guards.mjs`), and `turbo run lint` (including `apps/web/eslint.config.mjs`).
- `pnpm lint:css` rejects changes to the base rules in `apps/web/src/app/globals.css`, field `font-size` rules under `1rem` (or `font`/`all` shorthands on `input`, `select`, `textarea`), overrides of `--target-size`, and nested CSS it cannot parse. Actual rendered target sizes, free touch squares, and overlap at 320 px and 360 px are verified by `apps/web/e2e/phone-touch.spec.ts` during `pnpm test:e2e`.
- `apps/web/eslint.config.mjs` also enforces `react/no-danger`, bans raw `as Fen` casts outside `board-model.ts` (use `parseFen` or `requireFen`), bans `useState`/`useRef`/`useReducer` in `move-entry.tsx` (state belongs in `board-machine.ts`), and requires `loading="lazy"` on `<img>` elements in `not-found.tsx`.

### Documentation claims check

`pnpm test` (and `pnpm check`) runs `pnpm test:docs` (`tooling/doc-claims.test.mjs`). It inspects every `.md` file in the repository except `CHANGELOG.md` and generated `tooling/traceability-matrix.md`, and fails when a doc:

- names a backticked repo path (under `apps`, `packages`, `ops`, `tooling`, `scripts`, `architecture`, or `.github`), a bare filename with a tracked extension, or a relative Markdown link that does not exist;
- cites a `pnpm` script that no `package.json` defines;
- names a `@between-moves/*` package that does not exist;
- claims `` `symbol` in `path` `` when `symbol` is absent from `path`; or
- disagrees with `package.json` dependencies or `eslint.config.mjs` in the marked package diagram or import allow-list bullets.

Keep the `<!-- doc-claims: package-diagram -->` marker, `flowchart TD` header, `id["dir"]` node labels, and `a --> b` edges in [ARCHITECTURE.md](ARCHITECTURE.md). Update docs in the same commit as the code they describe.

## How to report verification

Include a short verification section in your pull request description that separates what you ran from what you did not run:

- **Commands run:** list each exact command (for example `pnpm check`, `pnpm build`, `pnpm test:e2e`, `pnpm formal:check`) and whether it passed.
- **Scope covered:** state which behavior, routes, migrations, or docs were exercised and whether synthetic or disposable local data was used.
- **Not run or external:** state any check you could not run locally (for example, `pnpm formal:check` without Java/Docker, or staging/production checks) and why. Never present local test results as staging or production proof.

## CI jobs in `.github/workflows/ci.yml`

Pull requests and pushes to `main` run seven GitHub-hosted jobs (see [ADR-0001](architecture/decisions/0001-ci-fixed-github-hosted-runners.md) and [ADR-0002](architecture/decisions/0002-semgrep-pinned-install.md)):

| Job                    | Runner          | What it runs                                                                                                                      |
| ---------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `dependency-security`  | `ubuntu-latest` | `pnpm audit --audit-level high`                                                                                                   |
| `secret-security`      | `ubuntu-latest` | `gitleaks` full-history secret scan                                                                                               |
| `sast-security`        | `ubuntu-latest` | Pinned `semgrep==1.136.0` (`p/owasp-top-ten`, `--severity ERROR --error`)                                                         |
| `traceability`         | `ubuntu-latest` | `pnpm traceability:check` (runs without a database)                                                                               |
| `formal-models`        | `ubuntu-latest` | `pnpm formal:selftest`, `pnpm formal:check`, `pnpm formal:board-conformance` (Temurin Java 21)                                    |
| `quality`              | `ubuntu-latest` | `pnpm install --frozen-lockfile`, key-pattern grep, `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` |
| `database-integration` | `ubuntu-24.04`  | After `quality`: `pnpm db:test:up`, `pnpm test:integration`, Playwright Chromium install, `pnpm test:e2e`, `pnpm db:test:down`    |

`tooling/toolchain-pins.test.mjs` (part of `pnpm test`) ensures CI reads Node from `.node-version` and pnpm from `packageManager` without duplicate pins, and that every workspace package pins the same `engines.node` range.

## Run tests that need PostgreSQL

`pnpm db:test:up` runs `scripts/test-database.sh`, the same script CI executes. It recreates the Docker container `between-moves-test-db` on `127.0.0.1:55432` (`postgres:16.10-bookworm`), enables TLS with a generated self-signed certificate, creates the least-privilege role `between_moves_app`, and writes `TEST_DATABASE_URL` and `TEST_RUNTIME_DATABASE_URL` to `.test-database/env`. Override the container or port with `TEST_DATABASE_CONTAINER` or `TEST_DATABASE_PORT`. Remove the container and `.test-database/env` with `pnpm db:test:down`.

Test runners read `TEST_DATABASE_URL` from the environment first, falling back to `.test-database/env`.

`packages/db` and `apps/web` split Vitest into `unit` and `integration` projects:

- **`pnpm test`** runs tooling tests (`test:boundaries`, `test:css-guards`, `test:migrations-only`, `test:database-guards`, `test:isolation-coverage`, `test:toolchain`, `test:docs`, `test:pilot-ops`) and each package's `unit` project. It needs no PostgreSQL, so Turbo may cache it. `pnpm test` fails if a `*.integration.test.ts(x)` file is added to a package without an `integration` project. To add one to another package, spread `databaseTestProjects` from `@between-moves/db/test-database/vitest` into its Vitest config and copy the `test` and `test:integration` scripts from `packages/db/package.json`.
- **`pnpm test:integration`** runs `*.integration.test.ts(x)` uncached. It checks PostgreSQL reachability once up front and fails if the database is missing, any test skips, or zero tests run. `packages/db/src/season-closing.integration.test.ts` rolls every migration down and up before each test.
- **`pnpm test:coverage`** runs the tooling checks and unit suites with coverage enabled.
- **`pnpm test:e2e`** checks the test database in `apps/web/playwright.config.ts`, applies all pending migrations, builds and starts its own Next.js server on `127.0.0.1:3100` using the `between_moves_app` runtime role, and fails if any test skips. It refuses to run if `DATABASE_URL` points to a database other than the test database (`unset DATABASE_URL` before running). Use `E2E_PORT=3180 pnpm test:e2e` to pick another port. Concurrent runs need separate checkouts and test databases.

Never add a per-file skip guard for a missing database. Read the URL with `requireTestDatabaseUrl` from `@between-moves/db/test-database`. ESLint rejects direct reads of `TEST_DATABASE_URL` and `TEST_RUNTIME_DATABASE_URL` outside `packages/db/src/test-database/`.

## Change the database

Reviewed SQL migrations in `packages/db/migrations/NNNN_name/` are the only copy of the database schema. No ORM schema exists, and `pnpm test:migrations-only` (`tooling/migrations-only-schema.test.mjs`) fails if Drizzle dependencies, config files, table declarations, or `db:generate` scripts are introduced.

To change the schema:

1. Create the next numbered directory under `packages/db/migrations/` (matching `NNNN_name`) with hand-written `up.sql` and `down.sql`.
2. Update the `pg` queries and row parsers in `packages/db/src/` that touch changed columns.
3. Verify forward and reverse application locally against a non-production database:

   ```bash
   TEST_URL="$(grep '^TEST_DATABASE_URL=' .test-database/env | cut -d= -f2-)"
   DATABASE_URL="$TEST_URL" pnpm db:migrate
   APP_ENV=local DATABASE_URL="$TEST_URL" pnpm db:migrate:down
   DATABASE_URL="$TEST_URL" pnpm db:migrate
   ```

`pnpm db:migrate:down` reverses only the latest applied migration on an isolated copy. Set `APP_ENV=local` or `APP_ENV=staging`. The CLI refuses to reverse a migration if `VERCEL_ENV=production`, even if `APP_ENV` says otherwise.

## Security traceability (BM-051)

Criteria live in `tooling/traceability-criteria.json` and map to Vitest tests under `apps/web/src`, `node:test` files under `tooling`, and Playwright specs under `apps/web/e2e`. When you change a criterion or mapped test:

```bash
pnpm traceability:generate
pnpm traceability:check
```

Leave generated `tooling/traceability-matrix.md` exactly as the command writes it. Map only tests that run without `TEST_DATABASE_URL`, because the CI `traceability` job runs without a database.

## Check a formal model

Concurrency and retry specifications are TLA+ modules under `architecture/models/`. Run TLC against all pass and bug-replay configs:

```bash
pnpm formal:check
```

`tooling/formal-check.mjs` downloads a pinned `tla2tools.jar` into `~/.cache/between-moves/` on first use (override with `FORMAL_CACHE_DIR`). It requires Java 17+ on `PATH` or Docker (which runs a pinned Java 21 image) and runs on one TLC worker for deterministic counterexamples.

See [architecture/models/README.md](architecture/models/README.md) for folder rules, `<Name>.cfg` vs `<Name>.bug-<slug>.cfg` conventions, and `pnpm formal:selftest`.

### The board model

`architecture/models/board/BoardState.tla` models the client reducer in `apps/web/src/app/h/[houseId]/games/[gameId]/board-machine.ts`. Two checks keep the state graphs identical at the bounds in `board-conformance.json`:

- `pnpm formal:board-conformance` hashes the TLC state graph (requires Java or Docker).
- `board-machine.conformance.test.ts` walks the reducer through every model-allowed event sequence and hashes its graph (`pnpm check` runs it).

After an intended change to the board state machine, update the model and reducer together, run `node tooling/board-conformance.mjs --write`, and confirm all checks in [`.claude/skills/verify-board-state/SKILL.md`](.claude/skills/verify-board-state/SKILL.md) pass.

## Update the time zone list

Houses store IANA time zone identifiers in canonical IANA casing. `validateCreateHouseCommand` looks names up case-insensitively in `packages/domain/src/houses/iana-time-zones.ts` and requires `Intl` to accept them. On Node 24, `Intl` rewrites names such as `Asia/Kolkata` to `Asia/Calcutta` and `Europe/Kyiv` to `Europe/Kiev`, so the canonical list and legacy-name map (`packages/domain/src/houses/current-time-zone-names.ts`, used by `currentTimeZoneName` in `@between-moves/domain/time-zones`) are generated from tzdata.

When tzdata adds or renames a zone, regenerate both files using the Node version from `.node-version`:

```bash
pnpm time-zones:generate /usr/share/zoneinfo/tzdata.zi
```

## Deploying and operating

Deployment, environment variables, rollback rules, and Trigger.dev commands (`trigger:dev` and `trigger:deploy` in `apps/worker`) live in [ops/deploy.md](ops/deploy.md). Staging pilot verification lives in [ops/pilot-runbook.md](ops/pilot-runbook.md).

## Open governance decisions

This repository does not yet include a top-level `LICENSE`, security disclosure policy, code of conduct, or GitHub issue/PR templates. Confirm licensing and contribution terms with the repository owner before opening external contributions or redistributing the code.
