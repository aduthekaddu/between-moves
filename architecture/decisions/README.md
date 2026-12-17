# Architectural decision records

These records capture decisions made in this repository and are preserved as historical records.

| Record | Title                                                                                                                                     | Date       | Status   |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------- | -------- |
| 0001   | [CI in this public repo uses fixed GitHub-hosted labels, and no job reads the CI_RUNNER variable](0001-ci-fixed-github-hosted-runners.md) | 2026-11-30 | Accepted |
| 0002   | [Semgrep stays a pinned pip install with the ERROR gate](0002-semgrep-pinned-install.md)                                                  | 2026-11-30 | Accepted |
| 0003   | [Invitation email delivery keeps the row lock while the email is sent](0003-invitation-row-lock-during-send.md)                           | 2026-11-30 | Accepted |

Note: ADRs `0001` through `0003` state that they were recorded by an autonomous coordinator while the repository owner was away, and remain subject to owner override.
