# 8. Real-time progress with LISTEN/NOTIFY and WebSocket

- Status: accepted
- Date: 2026-12-17

## Context

A job takes seconds to minutes, and the user wants to watch it advance without polling. Progress is written by the workers into the `jobs` row (status and counters, see [ADR 6](0006-splitter-inside-the-worker.md)), but the API process that holds the user's connection is a different process, and there can be several of each. The API needs to learn about those writes without the workers knowing that anyone is watching.

## Decision

**PostgreSQL announces every change.** Migration 004 adds an `AFTER UPDATE` trigger on `jobs` that calls `pg_notify('job_events', ...)` when the status, a progress counter or the failure reason changed. The payload is small JSON: job id, owner id, status, totals, processed counters and failure reason; never the `summary`, so it stays far below the 8,000-byte limit. No worker code changed. A notification is delivered on `COMMIT`, so a client never sees state that is later rolled back, and the workers' existing transactions decide when an event exists.

**One listener per API instance.** `buildApp` opens one dedicated `pg.Client` (not from the pool: `LISTEN` needs a session that stays open) and keeps a map `jobId -> sockets`. A notification is forwarded only to the sockets subscribed to that job. If the connection fails or ends, the listener reconnects with exponential backoff (0.5 s up to 30 s). Notifications sent while it was down are lost, so after each reconnect every subscriber receives a fresh snapshot.

**One WebSocket per job.** `GET /jobs/:id/events` (`@fastify/websocket`). Browsers cannot set an `Authorization` header on a WebSocket, and a token in the URL ends up in logs, so authentication is the first message: `{"token": "..."}`, checked with the same hash lookup as the HTTP routes ([ADR 5](0005-simplified-authentication.md)). No message within 5 seconds (configurable for tests), a malformed message or an unknown token closes with code `4401`. A job that does not exist or belongs to someone else closes with `4404`, the same answer for both, like the HTTP route.

**Snapshot, then events.** After authentication the socket is registered for the job first, then the job is read and sent as `{"type":"snapshot","job":{...}}` (the same shape as `GET /jobs/:id`), and only then are the events that arrived in the meantime flushed. Events are `{"type":"progress", id, status, totals, processed, failureReason}`. An event held while the snapshot was being read can be older than the snapshot (it was committed before the read), so held events whose state is behind the snapshot (status first, then the sum of the counters, which only grow) are dropped. On `reconciled` or `failed` the server sends that event and closes with `1000`; a job that is already finished gets its snapshot and the close.

## Alternatives considered

- **Polling `GET /jobs/:id`:** simplest, and it keeps working as the fallback. Costs a request per client per interval, and the latency is the interval.
- **Server-Sent Events:** fits a server-to-client stream well and passes through proxies easily, but `EventSource` cannot send headers either, so the token would go in the URL or need a cookie. A WebSocket with an auth message avoids both, and the architecture already planned it.
- **Redis pub/sub (or SNS) between workers and API:** works across any number of processes, but adds a component, and the worker would have to publish after its commit. The database already knows when a row changed, and `NOTIFY` gives the commit ordering for free.
- **One WebSocket per user for all their jobs:** fewer connections for a dashboard, but it needs subscribe and unsubscribe messages and per-user fan-out state. A socket per job has no protocol beyond the first message and an obvious lifetime.
- **Worker code calls `pg_notify`:** every writer would have to remember to. The trigger cannot be forgotten.

## Consequences

- **At most once.** A notification is not stored. If the listener connection drops, or the socket does, events in the gap are gone. The snapshot after a reconnect (server side) or after opening a new socket (client side) restores the state; clients should treat each event as the full current state, not as a delta.
- **Multiple API instances work as they are.** Every instance runs its own `LISTEN` and sees every notification; each forwards only to the sockets it holds. There is no sticky routing and no shared state.
- **Chatty counters.** Each stored batch updates a counter and sends a notification (about 1,000 rows per event). That is a few hundred small messages for a 100,000-row job; throttling would be the next step if batches get smaller.
- **Connection cost.** Each API instance holds one extra database connection, and each open socket holds a few kilobytes. `NOTIFY` is also a cluster-wide serialization point on commit, which is fine at this volume.
- **Not covered.** No heartbeat or ping: a half-open connection is noticed by TCP only. The token travels in a WebSocket message, so use `wss://` outside local development.
