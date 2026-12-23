---
name: verify-between-moves
description: Verify the Between Moves web app in local Chromium after changes to House invitations, correspondence games, Season closing, or Closing Book publication and access.
---

# Verify Between Moves

## Launch

Run from the repository root in an idle checkout. Run one instance at a time. Next.js shares build output, and the database scripts replace `.test-database`.

Use Node from `.node-version`, Corepack's pinned pnpm, local Docker, and OpenSSL. Follow the [install steps](../../../README.md) through `pnpm install`. Install Chromium with `pnpm -C apps/web exec playwright install chromium` or set `CHROMIUM_PATH` to a local executable. The runner refuses web environment files that Next.js would load. Keep production credentials out of the shell.

```bash
.agents/skills/verify-between-moves/run.sh
```

The [runner](run.sh) ignores inherited database URLs. It starts a fresh TLS PostgreSQL container with `pnpm db:test:up`. The [Playwright config](playwright.config.mts) uses the [web project's setup](../../../apps/web/playwright.config.ts) to build and start Next.js on loopback, migrate the database, and run one worker. Use free ports via `TEST_DATABASE_PORT` and `E2E_PORT` if the defaults in [Contributing](../../../CONTRIBUTING.md) are busy.

## Doctor

Require the `doctor` project to pass before driving the app. It runs [the health check](../../../apps/web/e2e/healthz.spec.ts) against this run's server. While the server runs, recheck it if a page fails to load.

```bash
curl --noproxy '*' -fsS "http://127.0.0.1:${E2E_PORT:-3100}/healthz"
```

Require HTTP 200, `between-moves`, `e2e-build`, `local`, and database status `reachable`. Stop on a mismatch. Require the browser and database assertions below before reporting a pass.

## Drive

Read the [feature map](features/README.md). The default [journey](house.spec.mts) follows one invitee in a separate browser session through checkmate and publication. It requests a close before scoring, processes the game score, retries the close, and publishes the book locally. It skips external mail, analysis, and realtime delivery. To run the existing focused specs separately, wait for teardown.

```bash
.agents/skills/verify-between-moves/run.sh checks
```

## Evidence

Keep the private directory printed as `Evidence`. Check `run.log`, the exit status, and the screenshots under `results` after teardown. Report each action, its visible result, and its stored effect. Separate the two runs. Name failures, skips, and untested entry points. Keep sign-in URLs, cookies, and invitation links out of reports and Git.

## Cleanup

Playwright stops its own server. The runner removes its container and anonymous volume, then runs `pnpm db:test:down` on exit. Verify the named container and `.test-database` are gone and the proof remains. After an interruption, confirm ownership before removing anything. Never reset a shared database or kill processes by name.
