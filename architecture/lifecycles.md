# Domain lifecycles

This reference documents the state machines and invariants enforced across `packages/domain`, `packages/db`, and `apps/web`. For the system overview, package boundaries, async outbox, and Nudge delivery statechart, see [ARCHITECTURE.md](../ARCHITECTURE.md).

## Season

`SeasonState` in `packages/domain/src/seasons/index.ts` is `draft`, `active`, `closing`, or `closed`. `transitionSeasonState` permits only the four transitions below. A House has at most one `active` or `closing` Season, enforced by the partial unique index `seasons_one_active_or_closing_per_house` in `packages/db/migrations/0007_seasons/up.sql` and mapped to a conflict error by `packages/db/src/pg-season-repository.ts`.

- `draft` locks the House before it checks for a current Season. A retry with the same key and title returns the current draft. A different request conflicts while a draft, active, or closing Season exists. Replaying a published draft also returns a conflict.
- Older versions allowed competing drafts. A draft that predates the last close stays in the database but cannot appear on the Season page or be published. A new draft starts no earlier than the previous close, even if the web clock runs behind.
- `beginClosing` freezes `season_final_standings` and enqueues `season.closing` in one transaction.
- While a game, attendance, or puzzle score earned by the cutoff remains in the outbox, `beginClosing` returns a conflict. The Season stays active. Retry once the worker has processed the event.
- A Game that finishes after the snapshot still scores in its original Season. Its completion time must fall after the snapshot cutoff, even when the commands share a timestamp. The Closing Book and restore check both use the cutoff.
- `finalize` marks the Season `closed` in a second transaction without waiting for Closing Book generation (documented on `TRANSITIONS` in `packages/domain/src/seasons/index.ts`).
- A following Season is a new row; `transitionSeasonState` throws when called on `closed`. (Note: a direct SQL update could move a `closed` row back to `active` if it also cleared `closed_at` while no other Season was active or closing, because the table check constraint allows that pair of column values.)

```mermaid
---
title: "Season"
---
stateDiagram-v2
  s0: No season yet
  s1: Draft
  s2: Active
  s3: Closing
  s4: Closed
  [*] --> s0
  s0 --> s1: an owner or steward drafts a season
  s1 --> s2: an owner or steward publishes the charter
  s2 --> s3: an owner or steward starts the close
  s3 --> s4: the close finishes
```

### Fixed scoring recipe

Every published Charter stores `FIXED_MVP_POINTS_RECIPE` from `packages/domain/src/seasons/scoring.ts`. Migration `packages/db/migrations/0017_season_scoring/up.sql` enforces the ledger source kinds and point amounts:

- `game_played`: `1` point for completing a game
- `game_win`: `3` points total (`1` for completion + `2` for winning)
- `game_draw`: `2` points total (`1` for completion + `1` for drawing)
- `night_attendance`: `1` point for qualifying attendance at a Night
- `puzzle_published`: `1` point for publishing a House Puzzle

Per-member caps are enforced by `PgSeasonScoringRepository`: up to `8` games (by completion order), `4` Nights (by recorded attendance), and `2` puzzles (by recorded publication).

## Night

`NightState` in `packages/domain/src/nights/night.ts` is `scheduled`, `live`, `ended`, or `cancelled`. Start and end transitions run through `transitionNightLifecycle` in `packages/domain/src/nights/lifecycle.ts`; cancel and reschedule run through `PgNightRepository.change` in `packages/db/src/pg-night-repository.ts`.

- Every Night must fit inside its Season's `starts_at`..`ends_at` window (`nightFitsSeason` in `packages/domain/src/nights/schedule.ts`). `materializeNightSchedule` rejects a Season window that cannot hold four weekly Nights and names the nearest start date that fits; `PgNightRepository.change` rejects out-of-window reschedules.
- Owners, Stewards, and the assigned Night host can press **Start Night** and **End Night** (`canHost` in `apps/web/src/app/h/[houseId]/season/night-schedule.tsx` matches `lockAuthorizedNight` in `packages/db/src/pg-night-lifecycle-repository.ts`).
- Only an Owner or Steward can cancel a Night, and only while it is `scheduled`. Starting or ending a Night and assigning its host require an `active` Season. Ending a Night can award attendance points.
- Changing the Night schedule, answering an RSVP or posting a new chat message requires an active Season. Members can still read the chat history after the Season closes.
- Repeating Start on a `live` Night, End on an `ended` Night, Cancel on a `cancelled` Night, or rescheduling a `scheduled` Night are idempotent self-loops omitted from the chart.

```mermaid
---
title: "Night"
---
stateDiagram-v2
  s0: Scheduled
  s1: Cancelled
  s2: Live
  s3: Ended
  [*] --> s0
  s0 --> s1: you confirm cancellation
  s0 --> s2: you press Start Night
  s2 --> s3: you press End Night
```

## Game

The `games.state` check in `packages/db/migrations/0010_games_schema/up.sql` allows `waiting`, `active`, `completed`, and `cancelled`.

- Accepting an unexpired correspondence seat — or accepting a live seat while its Night is `live` — moves the Game from `waiting` to `active` (`packages/db/src/pg-game-seat-acceptance-repository.ts`).
- Accepting a live seat also writes `game.started` in the same transaction, as event 0 of the Game (the first Move is event 1). An open Night rail reads its boards again when that event arrives.
- Cancelling the open seat moves a `waiting` Game to `cancelled` (`packages/db/src/pg-game-seat-cancellation-repository.ts`).
- Resignation, an agreed draw, a clock flag, or a terminal chess move (`packages/adapters/src/chess-js-rules-adapter.ts` behind `packages/domain/src/games/rules-adapter.ts`) moves an `active` Game to `completed` (`packages/db/src/pg-game-completion-repository.ts`, `packages/db/src/pg-submit-move-repository.ts`).
- A departure ends an `active` Game too. A Member who leaves by choice loses each of their Games in play: the opponent takes the win with reason `resign`, and normal Season points follow. A removal or an account deletion ends each of them `aborted` with reason `abort`, and neither side scores. A running clock decides first: a side already out of time at the departure flags, exactly as it does for a resignation at zero. Every ending writes `game.completed` on the departure's own transaction (`endDepartingMemberGames`).
- The server clock alone decides a flag. A late Move, draw acceptance or resignation records it, and so does a claim from either player (`POST /api/houses/{houseId}/games/{gameId}/flag`). Both players' boards send that claim when the running clock reaches zero (`apps/web/src/app/h/[houseId]/games/[gameId]/live/flag-claim.ts`). A claim that comes too early conflicts. The board then reads the Game and waits for the clock that runs, also in a background tab. If neither player has the board open, the Game stays `active` until one of them opens it.
- Commands on the wrong state are rejected. Repeating a cancel leaves the Game `cancelled`, and repeating a move or completion returns the earlier result. A late seat accept expires the open seat while leaving the Game `waiting`.

```mermaid
---
title: "Game"
---
stateDiagram-v2
  s0: Waiting for a seat
  s1: In play
  s2: Cancelled
  s3: Finished
  [*] --> s0
  s0 --> s1: the other player takes the seat
  s0 --> s2: the seat is called off
  s1 --> s3: the game ends
```

## Open seat

`open_seats.state` in `packages/db/migrations/0010_games_schema/up.sql` allows `open`, `accepted`, `expired`, and `cancelled` (distinct from `games.state`).

- The House, Season, creator, and accepting Member must all be active when a Member takes a seat.
- When a Member leaves, gets removed, or deletes their account, the same transaction cancels their open seats and any open challenges addressed to them, and cancels the paired waiting Games. It also ends every Game they still had in play (`endDepartingMemberGames` in `packages/db/src/pg-membership-departure.ts`), so no opponent is left with a Game that can never move again.
- The seat creator — or the intended member on a direct challenge — can cancel an `open` seat; everyone else is denied. Creators cannot accept their own seat.
- Accepting or cancelling after expiry commits `state = 'expired'` and returns not found; the paired Game row stays `waiting`. `packages/db/src/pg-game-seat-cancellation-repository.ts` rejects cancelling an `expired` seat.
- `packages/db/src/pg-open-seat-read-repository.ts` lists only `open`, unexpired seats.

```mermaid
---
title: "Open seat"
---
stateDiagram-v2
  s0: Open
  s1: Taken
  s2: Called off
  s3: Expired
  [*] --> s0
  s0 --> s1: a member accepts in time
  s0 --> s2: the seat is called off
  s0 --> s3: a member accepts or cancels after it expires
```

## Game board client state

The browser board keeps all client state in one pure reducer: `transition` in `apps/web/src/app/h/[houseId]/games/[gameId]/board-machine.ts`. `board-store.ts` holds that state outside React and executes requested effects (Game reads, Move submissions, the 5-second `UNDO_WINDOW_MS` timer, and sounds). `move-entry.tsx` renders the state and dispatches page events; `apps/web/eslint.config.mjs` forbids `useState`, `useRef`, and `useReducer` inside `move-entry.tsx`.

Key invariants verified against `architecture/models/board/BoardState.tla` (`pnpm formal:board-conformance`):

- **Single displayed position:** pieces, check indicator, last move highlight, status label, and turn dot derive from one position: the reviewed move, else a staged or sending Move on top of the newest snapshot, else the newest snapshot.
- **Ordered reconciliation:** at most one Game read is current at a time. Each response carries its request ID; a late response to an earlier read still applies if it is newer than the current snapshot. A refresh requested while a read is in flight queues one follow-up read once the in-flight read lands.
- **Version vs ply:** `version` increments on non-move mutations such as draw offers or resignations, so `version` is distinct from `ply`.
- **Retry safety:** a timed-out or unreachable Move stays retryable only while the snapshot has not moved past that command's expected ply.

The chart shows correspondence play without network failure (hiding self-loops such as background polls):

```mermaid
---
title: "Game board, correspondence"
---
stateDiagram-v2
  state "Move not played" as s0 {
    s1: Board up to date
    s2: Board waits for a read
  }
  state "Move staged, Undo shows" as s3 {
    s4: Board up to date
    s5: Board waits for a read
    [*] --> s4
  }
  state "Move sending" as s6 {
    s7: Board up to date
    s8: Board waits for a read
  }
  [*] --> s1
  s1 --> s2: you press Refresh board, or a draw or resign settles
  s1 --> s3: you play a Move
  s4 --> s1: you press Undo
  s4 --> s5: you press Refresh board, or a draw or resign settles
  s4 --> s7: you leave the page or five seconds pass
  s2 --> s1: a read of the Game lands
  s5 --> s2: you press Undo
  s5 --> s8: you leave the page or five seconds pass
  s7 --> s8: you press Refresh board, or a draw or resign settles
  s5 --> s4: a read of the Game lands
  s7 --> s1: the server answers the Move
  s8 --> s7: a read of the Game lands
  s6 --> s2: the server answers the Move
```

## Account data rights

Signed-in users manage their personal data from `/account` (`apps/web/src/app/account/page.tsx`):

- **Export:** `GET /api/account/export` returns the member's personal data export.
- **Deletion:** `POST /api/account/delete` requires `{ "confirmation": "delete my account" }` (`ACCOUNT_DELETION_CONFIRMATION` in `packages/contracts/src/account-data-rights.ts`).
- **Active ownership guard:** an Owner of any active House receives HTTP `409` until they transfer ownership (`POST /api/houses/{houseId}/transfer`). Verified by `apps/web/src/server/account-data-rights.integration.test.ts`.
- **Irreversible tombstone (`packages/db/migrations/0026_account_deletion/up.sql`):** deletion scrubs the `users` row to `display_name = 'Former member'`, `email = '<id>@deleted.invalid'`, revokes pending invitations to that email (waiting on any in-flight invitation send per [ADR-0003](decisions/0003-invitation-row-lock-during-send.md)), and blocks restoring the user or attaching new sessions or active memberships via PostgreSQL triggers. Shared House history (games, moves, messages, standings, Closing Books) remains intact and displays `Former member`.
