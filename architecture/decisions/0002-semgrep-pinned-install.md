Doc ID: between-moves/adr-0002

# 0002. Semgrep stays a pinned pip install with the ERROR gate

Status: Accepted

Date: 2026-11-30

## Context

Issue #52 asked whether the `sast-security` job should move to Semgrep's official container.

Today the job in `.github/workflows/ci.yml` installs a pinned Semgrep with pip. It runs `semgrep scan --config p/owasp-top-ten --severity ERROR --error`. A finding at ERROR severity fails the job.

Nothing is broken. The acceptance criterion in `tooling/traceability-criteria.json` names the outcome (an ERROR finding fails the job). It does not name how Semgrep is installed.

## Decision

Keep the pinned pip install and the ERROR gate. Do not switch to the container.

The coordinator agent decided this under the owner's full-autonomy grant, while the owner was away. The owner did not choose it personally. A second opinion from Codex agreed. Codex added that changing the packaging alone adds migration work and fixes no reported failure.

## Alternatives rejected

The official container. A swap could change what gets scanned. It fixes nothing that is broken today.

## Consequences

- pip resolves Semgrep's own dependencies at install time, so they can drift.
- Whether a failed scan blocks merging is a branch-protection question. This decision does not settle it.

## When to revisit

Revisit if pip dependency drift breaks the job. Then consider a container pinned by digest. Before you switch, check that an ERROR finding still fails the job.
