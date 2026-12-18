# 5. Simplified authentication

- Status: accepted
- Date: 2026-12-17

## Context

Jobs belong to a user, and one user must not see another's jobs. The project is a demonstration, so a full identity system would cost more than the rest of the API and teach nothing about reconciliation.

## Decision

Each user has one fixed API token. The client sends `Authorization: Bearer <token>`; the API hashes it with SHA-256 and looks the user up by `users.api_token_hash`. Only the hash is stored. Missing or unknown tokens get 401. `/health` is open.

Two demo users (`alice`, `bob`) are created by the first migration with the dev tokens listed in the README and `.env.example`. SHA-256 without a salt is acceptable here only because the tokens are long random-looking values, not passwords.

This is a deliberate limitation: there is no login, no expiry, no revocation and no rotation, and the demo tokens are public.

## Alternatives considered

- **OIDC/JWT from an identity provider:** the right production answer, but it needs a provider and a login flow.
- **Sessions with passwords:** requires password storage, reset flows and CSRF handling.

## Consequences

- Authorization (the owner-only check, 404 for others) is real and already tested; only identification is simplified.
- In production, replace the hook in `apps/api/src/auth/auth.ts` with JWT validation (OIDC), short-lived tokens, and rotation. Routes keep reading `req.user`, so they would not change.
- Never deploy the seeded users or their tokens outside local development.
