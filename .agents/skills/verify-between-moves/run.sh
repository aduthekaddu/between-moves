#!/usr/bin/env bash
set -euo pipefail
umask 077
skill=$(cd "$(dirname "$0")" && pwd)
cd "$skill/../../.."

case "${1-}" in
  ''|journey) project=journey ;;
  checks) project=checks ;;
  *) echo 'Usage: run.sh [journey|checks]' >&2; exit 2 ;;
esac

# db:test:up replaces its settings and the named container. Claim a fresh pair.
unset DATABASE_URL TEST_DATABASE_URL TEST_RUNTIME_DATABASE_URL
export NEXT_TELEMETRY_DISABLED=1 TURBO_TELEMETRY_DISABLED=1
for file in apps/web/.env{,.local,.production,.production.local}; do
  [[ ! -e "$file" ]] || { echo "Next.js would load $file. Use an isolated checkout." >&2; exit 1; }
done
host=${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}')}
[[ "$host" == unix://* ]] || { echo 'Use a local Docker socket.' >&2; exit 1; }
unset DOCKER_CONTEXT
export DOCKER_HOST="$host"
id=$(openssl rand -hex 12)
export TEST_DATABASE_CONTAINER="bm-verify-$id"
existing=$(docker ps -aq --filter "name=^/$TEST_DATABASE_CONTAINER$")
[[ -z "$existing" ]] || exit 1
mkdir .test-database || { echo 'Use a checkout with no test database.' >&2; exit 1; }

cleanup() {
  if docker container inspect "$TEST_DATABASE_CONTAINER" >/dev/null 2>&1; then
    docker rm -fv "$TEST_DATABASE_CONTAINER" >/dev/null
  fi
  pnpm db:test:down || scripts/test-database.sh down
  test ! -e .test-database
}
trap cleanup EXIT
proof=$(mktemp -d "${TMPDIR:-/tmp}/verify-between-moves.XXXXXXXX")
echo "Evidence: $proof"
pnpm db:test:up
pnpm -C apps/web test:e2e --config "$skill/playwright.config.mts" \
  --project "$project" --output "$proof/results" 2>&1 | tee "$proof/run.log"
