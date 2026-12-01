Doc ID: between-moves/adr-0001

# 0001. CI in this public repo uses fixed GitHub-hosted labels, and no job reads the CI_RUNNER variable

Status: Accepted

Date: 2026-11-30

## Context

The Global decision "Run private repos' CI on romper with runner-up KVM places, switched by the CI_RUNNER variable" (in the Notion Decisions database) says every job reads `vars.CI_RUNNER`. That decision covers private repositories only. Its own Context says it does not cover public repositories. between-moves is public. PR #68 removed `CI_RUNNER` from every job because of that, then PR #76 put it back on `database-integration` alone, so the workflow and the Global decision disagreed.

## Decision

In between-moves, `database-integration` uses `runs-on: ubuntu-24.04` and every other job uses `ubuntu-latest`. No job reads the `CI_RUNNER` variable.

- Public pull-request code must not be routed to a self-hosted runner.
- The database job needs 24.04 for its pinned Playwright browser, and a literal label keeps that requirement visible.

This is a between-moves exception to the Global decision. It does not supersede, change or deprecate that record, which stays Accepted and still governs private repos. Status and Scope cannot say "superseded for one repo", so this record carries the exception and links to the Global one. The Global record was not edited.

The coordinator agent chose this on 2026-11-30 under the owner's full-autonomy grant while the owner was away. The owner did not personally choose. The owner can overturn it by saying so.

## Alternatives rejected

Keep `vars.CI_RUNNER || 'ubuntu-24.04'` on the database job. A repository variable could send public PR code to a self-hosted runner. The variable is unset today, so removing it changes nothing at present.

## Consequences

- Moving a job to another runner later needs a workflow edit. Review it for public-PR isolation and browser compatibility.
- If the repo goes private, the Global decision needs another look for this repo.

## Evidence

- PR #68 decision commit: https://github.com/aduthekaddu/between-moves/commit/0ddd4284ccf284c93f72abe35bfd1ce97d91b911
- `.github/workflows/ci.yml` (`runs-on` lines). The repo is public. The `CI_RUNNER` variable list is empty (coordinator's check).
- Second opinion, Codex (GPT 6.2 Astra, xhigh): agreed, for the same two reasons, and asked that the exception be recorded.
- Precedent in the same Notion database, for orbit: "Run CI on GitHub-hosted runners with a fixed label".
