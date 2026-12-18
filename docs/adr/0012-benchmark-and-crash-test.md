# 12. Benchmark and crash test

- Status: accepted
- Date: 2026-12-18

## Context

The README said a 100,000-row job took "about 2.5 seconds with one worker". That number came from one manual run, said nothing about more workers, and nothing showed what happens when a worker dies mid-job, which is the reason the design uses queues, idempotent writes and conditional status updates ([ADR 6](0006-splitter-inside-the-worker.md), [ADR 7](0007-reconciliation-rules.md)).

## Decision

**`pnpm bench`** (`apps/bench`) starts its own API on port 3100 and N worker processes, then runs a job the way the web app does: create it, upload both files to the presigned URLs, start it, poll until it ends. Times come from the job's own timestamps: `queued_at` to `ingested_at` is ingestion (split plus every batch), `ingested_at` to `reconciled_at` is matching. Every result is compared with the generator's `expected.json` (cutoff, pending, each discrepancy type, invalid rows), and the script exits non-zero on any difference. After each run it deletes the job's rows, so every run starts from tables of the same size. Data is generated once with seed 42 into `data/bench-<sales>/`.

**`pnpm bench --kill`** runs one job on 2 workers and kills one of them with `SIGKILL` once 30% of the rows are stored, then checks the result the same way. It fails if the job ended before the kill, so a run that tested nothing cannot pass.

The output reports the median and the slowest run of each group, because the median alone hid a real delay (below).

## Results

Apple M5 (10 cores, 16 GB), macOS 27.2, Node 24.20, Postgres 17.11, ElasticMQ 1.7.1 and SeaweedFS 4.58 in OrbStack containers, `WORKER_CONCURRENCY=4`, 100,000 sales and 88,325 bank lines, 5 runs per group on a fresh stack:

| Workers | Start to reconciled | Ingestion | Matching | Slowest run |
| ------: | ------------------: | --------: | -------: | ----------: |
|       1 |              1.95 s |    1.81 s |   0.13 s |      1.96 s |
|       2 |              1.57 s |    1.42 s |   0.16 s |      2.65 s |
|       4 |              1.45 s |    1.27 s |   0.18 s |      1.56 s |

All 15 runs matched the answer key. Crash test: the worker was killed at 33% of the rows, 0.63 s after start; the job reconciled in 60.89 s and matched the answer key, with both dead-letter queues empty.

## Findings

**Scaling is modest.** Two workers cut ingestion by about 20% and four by about 30%. One worker already handles 4 batches at a time, one job is split by a single worker reading the files in order, and every batch writes to the same Postgres container on the same laptop. These limits were not profiled further; on separate machines the curve would differ.

**A crash costs the visibility timeout.** The killed worker's open transaction rolled back, so no row or counter was written twice. The messages it held reappeared for the other worker after the queue's 60 s visibility timeout; that is the whole delay. A shorter timeout would recover faster, at the risk of a slow but healthy batch being delivered twice.

**Stopping a worker delayed the next job by a minute (fixed).** The first benchmark showed the first job after every worker restart taking about 61 s. On `SIGTERM` the worker cut its long poll on the client, but the poll stayed open on the server, which handed the next message to the dead connection; it then stayed invisible for the whole visibility timeout. Real SQS behaves the same. The worker now lets the current poll end (up to 10 s) before exiting, and an integration test reproduces the loss ([ADR 6](0006-splitter-inside-the-worker.md)).

**Matching sometimes takes 1 s longer (not fixed).** Matching starts with `ANALYZE` on `sales` and `bank_credits`, which [ADR 7](0007-reconciliation-rules.md) needs for a usable plan. When autovacuum is running on one of those tables, `ANALYZE` waits for its lock; after `deadlock_timeout` (1 s) Postgres cancels the autovacuum and `ANALYZE` goes on. The Postgres log shows `canceling autovacuum task` exactly on the slow runs. The benchmark's deletes make it more frequent, but large inserts also trigger autovacuum, so back-to-back jobs would see it too. Skipping the `ANALYZE` when the lock is taken (`SKIP_LOCKED` or a short `lock_timeout`) is not safe: stale statistics brought back the plan that took minutes. Options for later: turn off insert-triggered autovacuum on the two append-only tables, or get fresh statistics another way.

## Alternatives considered

- **Timing in the client** (from the start request to the last poll): includes HTTP and polling noise. The job's timestamps are written by the workers themselves.
- **Keeping the rows between runs:** closer to a long-lived database, but each run would face larger tables than the last and the groups would not be comparable.
- **A crash test inside the integration suite:** it would take a minute per run because of the visibility timeout, or need a shorter one that is not what runs in practice. The benchmark runs it on demand with the real settings.

## Consequences

- `pnpm bench` needs the stack up, migrations applied and no other worker on the queues; it takes about a minute, and `--kill` another.
- Numbers in the README come from this script and can be reproduced with it.
- The uploaded files of each run stay in the local bucket (about 15 MB per run).
