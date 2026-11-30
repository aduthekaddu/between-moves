Doc ID: between-moves/adr-0003

# 0003. Invitation email delivery keeps the row lock while the email is sent

Status: Accepted

Date: 2026-11-30

## Context

Issue #52 asked about `PgInvitationEmailDeliveryGate` in `packages/db/src/pg-invitation-email-delivery-gate.ts`.

The gate locks the Invitation row with `for update`. It holds the lock until the provider call returns. The provider timeout is 30 seconds. The cost is one held database connection and a deletion that may wait.

The Nudge gate does not do this. It holds no lock across its send.

## Decision

Keep the lock. Account deletion revokes each pending Invitation to the account's address and clears that address. A revoked Invitation must never be emailed.

Invitations are rare. It is acceptable that account deletion waits for an in-flight send, up to the 30 second provider timeout.

The coordinator agent decided this under the owner's full-autonomy grant, while the owner was away. The owner did not choose it personally. A second opinion from Codex agreed. Its reading is that the lock gives deletion and sending a clear order, and that rare invitations outweigh one held connection.

## Alternatives rejected

Release the lock before the send, as the Nudge gate does. An account could then be deleted, and its pending Invitation revoked, while an email to that address is already going out.

## Consequences

- If deletion wins the race, the send is skipped. If the send wins, deletion waits for the provider call.
- One database connection is held for up to 30 seconds per invitation send.
- Mail the provider already accepted can still arrive after deletion. The lock cannot recall it.
- Keep the 30 second timeout in `packages/adapters/src/resend-email-client.ts`.
- An integration test pins both outcomes: `packages/db/src/account-data-rights.integration.test.ts`.

## When to revisit

Revisit if deletion waits become a real problem. Watch how long deletions wait before you change this.
