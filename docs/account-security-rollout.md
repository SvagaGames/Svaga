# Svaga ID: account and security

## Contract (authenticated)
| Request | Body | Result |
|---|---|---|
| GET /v1/me/account/security | — | email (null for synthetic addresses), emailVerified, hasPassword, mailOn, canDelete |
| POST /v1/me/email/link/send-code | email, currentPassword if account has one | ok, validMinutes (15) |
| POST /v1/me/email/link/confirm | email (optional), code | ok, email, emailVerified |
| POST /v1/me/password/set | password | ok, reauthenticate |
| POST /v1/me/password/change | currentPassword, password (new) | ok, reauthenticate |
| DELETE /v1/me | confirm: "DELETE", currentPassword if account has one | ok |

Email linking claims a real, unclaimed mailbox using a one-time code and preserves the current user ID. Already verified mail is not replaceable by this flow. Passwords must be at least 8 characters and at most 72 UTF-8 bytes (bcrypt's limit). Setting/changing/resetting a password invalidates existing refresh tokens, access JWTs and stored pending login grants; the user signs in again. Existing JWTs without a version continue to work for unchanged accounts (version 0). The Creator account is protected against self-deletion until ownership is transferred. For passwordless accounts deletion requires a valid authenticated session and explicit confirmation; it does not require creating a mailbox first.

**Deletion concerns the entire shared Svaga ID.** The schema has cascading foreign keys into Archive, Life and other connected services. Clients must show the scope before confirming. Never use a real profile for destructive acceptance tests. Password-protected deletion requires the current password, so pre-update clients using only the old confirmation body must update before that action will work.

## Safe rollout (not performed by this PR)

The GitHub snapshot is not necessarily identical to the live server. Do not copy it over the running service. Compare the actual auth/core/server files and existing routes first (the server may already have local account-management patches). Integrate the routes once, resolving duplicates. Verify CORS, client support, backups and a test PostgreSQL instance. Apply **only** the additive migration `api/src/migrations/account-security.sql` after validating a backup; do not run the full historical `schema.sql` against production as an upgrade. In particular never execute cleanup/reset statements for seasons, bingo, achievements, notifications or cosmetics.

For clean development databases server.js loads the additive migration after the base schema. In production keep the existing sanitized startup procedure; migrate before starting any code that reads auth_version. No server credentials, DNS, Nginx changes or live data mutations are part of this change.

1. Run `cd api && npm test` (unit/route tests with a simulated DB, no real accounts).
2. On a disposable PostgreSQL environment with representative data, test mail transport, concurrent email claims and password rotation, refresh rejection, legacy access tokens, every client, and deletion of a disposable shared ID including Life.
3. Deploy the additive migration and reviewed server change, followed by updated clients. Check /health and sign-in on every platform.
4. Do not roll back to unaware JWT verification after password rotation without a revocation plan: that could reaccept old tokens. Existing users must not lose their library or season progress.

## Remaining boundaries

This does not implement email replacement for an already verified mailbox, a UI for enumerating individual sessions, or new step-up authentication for passwordless accounts. In-flight requests authenticated before rotation/deletion and external OAuth interactions already underway cannot be recalled; test those races before release. The local fixture is not a substitute for PostgreSQL concurrency and end-to-end client testing.
