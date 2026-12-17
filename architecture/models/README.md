# Formal models

TLA+ models of concurrency, retry, and network-reordering behavior checked by TLC (`tooling/formal-check.mjs`). Run all models from the repository root:

```bash
pnpm formal:check
```

## Models in this directory

| Folder          | Specification                            | What it verifies                                                                                      | Skill / guide                                                                                      |
| --------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `board/`        | `BoardState.tla`                         | Client Game board reducer (`board-machine.ts`) under unordered HTTP responses, retries, and Undo.     | [`.claude/skills/verify-board-state/SKILL.md`](../../.claude/skills/verify-board-state/SKILL.md)   |
| `nudge-outbox/` | `NudgeOutbox.tla`, `NudgeOutboxLive.tla` | Nudge delivery gate invariants (2 workers) and liveness properties (1 worker) across crashes/retries. | [`.claude/skills/verify-nudge-outbox/SKILL.md`](../../.claude/skills/verify-nudge-outbox/SKILL.md) |

## Folder and config rules

Put each model in its own subfolder (such as `board/` or `nudge-outbox/`). `tooling/formal-check.mjs` checks each folder independently and enforces strict hygiene so a renamed or stray file cannot silently skip verification:

- Every file under `architecture/models/` must be a `.tla`, a `.cfg`, or a `README.md`. Any other file (such as `Name.cfg.disabled`) fails the run.
- For each `<Name>.tla`:
  - `<Name>.cfg` must pass all invariants and properties. A failure prints a counterexample trace.
  - `<Name>.bug-<slug>.cfg` replays a historical bug and **must fail** with an invariant or property violation. A bug config that passes, or fails due to a parse/config/deadlock error, fails the run.
- Orphan `.tla` files without `<Name>.cfg`, orphan bug configs, and unknown config names fail the run.
- `pnpm formal:check` accepts only `--models <dir>` as an optional argument.

## Related checks

- `pnpm formal:selftest` — verifies `tooling/formal-check.mjs` against `tooling/formal-fixtures/` (proving the runner catches failures).
- `pnpm formal:board-conformance` — verifies TLC's state graph for `BoardState.tla` matches the hash in `board-conformance.json` checked by `board-machine.conformance.test.ts`.

See [Check a formal model](../../CONTRIBUTING.md#check-a-formal-model) in `CONTRIBUTING.md` for Java/Docker prerequisites and cache settings (`FORMAL_CACHE_DIR`).
