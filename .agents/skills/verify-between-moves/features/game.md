# Finish a correspondence game

The invitee accepts an open seat and wins as Black.

## Sub-features

- `seat` pairs two members in the active Season.
- `mate` ends the game on the fourth half-move.

## How to get to it (user POV)

Choose **Start a game** on the House home. The opponent finds **Open seats** there. Reopen a board from **Your move** or **Waiting**.

## Driving it with Playwright

Preconditions: Keep the [joined member](join.md) and owner sessions in the same `.agents/skills/verify-between-moves/run.sh` run.

- **Open.** On **Season**, enter **Friday tables**. Start today and schedule the first Night for tomorrow. Choose **Open the Season**. Require **Season active**.
- **Pair.** As Ada, choose **Start a game** in **Around the House**. Choose **White** and **Open the seat**. Reload the member's House and choose **Take the seat**.
- **Play.** Open **Waiting** as Black before the first move. For each turn, follow **Your move** to the same board. Click source and destination by `data-square` for f2-f3, e7-e5, g2-g4, and d8-h4. Wait for **Move accepted** each time.
- **Confirm.** Require **You won by checkmate** and **Game complete**. Request a close with scoring pending, then run the local scoring consumer before retrying. Require three points for the member and one for Ada on **Season**. Check the same result in the [book](book.md).

## Gotchas

An optimistic board still allows Undo. Wait for acceptance. The [seat spec](../../../../apps/web/e2e/game-seat-acceptance.spec.ts) uses HTTP. The [mate test](../../../../apps/web/e2e/move-entry.spec.ts) posts the first three moves before clicking the last one.
