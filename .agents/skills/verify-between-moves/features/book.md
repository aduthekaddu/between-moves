# Close a Season and read its Closing Book

The owner freezes the standings. A regular member can read the published book, including the game they just finished.

## Sub-features

- `close` limits closing to an owner or steward.
- `publish` turns a pending book into a readable one.
- `read` admits a member and hides the book from another House.

## How to get to it (user POV)

Use **Season** in the navigation bar or **Open the Season table** on the House home. After closing, follow **Read the Closing Book** below the standings. A direct visit to the House's `/closing-book` page also works.

## Driving it with Playwright

Preconditions: Continue after [checkmate](game.md) in `.agents/skills/verify-between-moves/run.sh`. Keep the owner and invitee in separate sessions.

- **Close.** Confirm that the member has no **Close Season** button. As Ada, choose **Close Season**, then **Close and finalize standings**. Expect **Scores are still pending** and an active Season with no frozen rows. Process the queued game score, then use the same confirmation button again. Reload as the invitee and require **Season closed · Final standings**.
- **Publish.** Follow **Read the Closing Book**. Expect **Being bound.** before the [local worker](../../../../apps/web/e2e/support/closing-book-worker.ts) processes `season.closing`.
- **Read.** Follow the link again as the same invitee. Check the **Friday tables** article. Require **Finished first with 3 points.** and one correspondence win against Ada by checkmate under **Every game finished**.
- **Check permissions.** Run `.agents/skills/verify-between-moves/run.sh checks`. The [close spec](../../../../apps/web/e2e/season-close.spec.ts) checks a member's HTTP 403 and one closing event. The [book spec](../../../../apps/web/e2e/closing-book.spec.ts) verifies publication in PostgreSQL and HTTP 404 for an outsider.

## Gotchas

Closing and publication are separate steps. The book worker acknowledges other topics without processing them. Run it only after the journey handles `game.completed` and the close succeeds. Run it only in this disposable database. The focused book spec seeds completed games and closes by HTTP.
