# 11. Code organization

- Status: accepted
- Date: 2026-12-18

## Context

Each app grew one file per milestone: the API had a 286-line `jobs.ts` with routes, SQL and response shaping together, the worker kept splitting, ingestion and matching at the root, and the web app kept every screen, hook and helper side by side in `src/`. The shared package mixed pure rules with configuration and AWS clients, so the web app could not import it and kept a copy of the brand, modality and header lists ([ADR 10](0010-web-app.md)). Nothing was wrong yet, but finding where a rule lives took a search, and the same `UPDATE jobs ...` appeared in several places.

## Decision

**Core split in two.** `@recon/core/domain` holds the pure rules: money in cents, CNPJ, fees in basis points, row parsing and the file headers. `@recon/core/infra` holds configuration and the S3 and SQS clients. A Biome rule fails the lint if anything under `domain/` imports `node:*`, `pg`, `zod`, `fastify`, the AWS SDK or the infra side, so the domain stays safe to run in the browser and in unit tests without setup.

**Folders by feature.** Each app is organized by what it does, not by technical layer:

| App           | Folders                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------- |
| `apps/api`    | `jobs/`, `discrepancies/`, `reports/`, `events/`, `auth/`, plus `infra/` (database pool, migrate) |
| `apps/worker` | `split/`, `ingest/`, `reconcile/`, `redrive/`, plus `infra/` (database type, jobs repository)     |
| `apps/web`    | `features/` (`new-job`, `jobs`, `progress`, `result`), `shell/` (frame, header, KPI), `lib/`      |

Tests mirror the same folders.

**Light repositories.** SQL lives in `*.repo.ts` modules: plain functions per entity that take a `db` (the pool, or the client of a transaction the caller opened), return typed rows, and are named after the intent (`markQueued`, `markIngestedIfDone`, `addProgress`) rather than after CRUD. The caller keeps `BEGIN`/`COMMIT`, so the transaction boundaries and the publish-before-commit order of [ADR 4](0004-direct-upload-with-presigned-urls.md), [ADR 6](0006-splitter-inside-the-worker.md) and [ADR 7](0007-reconciliation-rules.md) stay visible where the work happens. Matching stays one set-based statement, kept as a named query in `reconcile/reconcile.repo.ts`.

**No ORM.** The queries that matter are set-based: bulk inserts with `unnest` and `ON CONFLICT DO NOTHING`, conditional status `UPDATE`s, row locks taken before an update, the matching `INSERT ... SELECT` with `DISTINCT ON` and `LATERAL`, and a keyset-paged export. An ORM would express them as raw SQL anyway, and would add a schema definition to keep in step with the migrations.

## Alternatives considered

- **Layers (`routes/`, `services/`, `repositories/`):** familiar, but one change touches three folders, and most features here are one route and a few queries.
- **Repositories as classes behind interfaces, with in-memory fakes for tests:** allows unit tests without a database, but the behavior worth testing is in the SQL itself (idempotency, locks, matching), which only a real Postgres exercises. The integration tests already run against one in seconds.
- **An ORM or query builder (Prisma, Drizzle, Kysely):** typed queries and generated types, at the cost of a second schema source, and the bulk and locking queries would still be raw SQL.
- **Keep the web app's copy of the domain lists:** no dependency between the packages, but a change to the file format would have to be made twice.

## Consequences

- Moving code changed no query and no behavior; the unit and integration suites passed unchanged apart from import paths.
- The web app depends on `@recon/core` and imports only `@recon/core/domain`; the header it checks before upload is the same constant the worker checks.
- Repositories are not mocked anywhere; code that touches the database is tested against the database.
- Row types are written by hand next to each query. A schema change must update them; the integration tests catch a mismatch.
