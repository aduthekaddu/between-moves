# Join a private House

An anonymous invitee signs in by email and becomes an active member of the inviting House.

## Sub-features

- `invite` creates a shared invitation as the owner.
- `join` redeems the link in a fresh browser session.

## How to get to it (user POV)

Open **Members and invitations** on the House home, or **Members** in the navigation bar. Share the **Invitation link**. The recipient opens it while signed out.

## Driving it with Playwright

Preconditions: Run `.agents/skills/verify-between-moves/run.sh` with a fresh database. The fixture signs in Ada as owner.

- **Invite.** Choose **Create invitation link**. Open the resulting link in the anonymous session.
- **Sign in.** Check that the browser rejects blank and malformed addresses, including a long string. Fill **Email address** with `rook@example.test`. Double-click **Send me a sign-in link**. Expect the check-email page and one queued message.
- **Confirm.** Follow the local sign-in link. Reload **Knights at Dusk**. Check for one active membership with role `member`.

## Gotchas

Read the sealed message through the local test codec. No mail provider runs. The [focused spec](../../../../apps/web/e2e/invitation-redemption.spec.ts) seeds its own invitation and checks the return path. It does not exercise **Create invitation link**.
