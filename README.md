# recon

Reconciles card sales with the bank statement: the acquirer's file says what should be paid, the bank's says what was paid, and recon lists every installment that is missing, short, charged above the contracted fee, paid twice or unexpected. It handles 100,000 sales in about 2 seconds on a laptop.

It is a portfolio project about asynchronous processing that has to stay correct when things fail: files go straight to S3, a job crosses two SQS queues and any number of workers, progress reaches the browser live, and a worker killed mid-job changes the time, not the result.

[![Demo: a 100k job, a worker killed mid-job, the result and Grafana](docs/demo/recon-demo.gif)](docs/demo/recon-demo.mp4)

The demo, 55 s ([MP4](docs/demo/recon-demo.mp4)): a 100,000-sale job on two workers, one killed with `SIGKILL` mid-job, the 60 s wait for the queue to hand its batches to the other worker (sped up 10×), a result equal to the answer key, then the Grafana dashboard and the job's trace.

**Stack:** Node 24 and TypeScript, Fastify, PostgreSQL 17, S3 and SQS (SeaweedFS and ElasticMQ locally), React and Vite, OpenTelemetry with Grafana, Vitest, Biome, Docker Compose. Everything runs locally at no cost ([ADR 1](docs/adr/0001-local-aws-emulators.md)).

```mermaid
flowchart LR
  web[Web app] -- "upload URLs, start" --> api[API]
  web -- "files" --> s3[(S3)]
  api -. "live progress, WebSocket" .-> web
  api -- "job" --> jobsq[[jobs queue]]
  jobsq --> w["Workers ×N<br/>split · store batches · match"]
  w -- "batches of 1,000 rows" --> chunksq[[chunks queue]]
  chunksq --> w
  w -- "reads as a stream" --> s3
  w -- "idempotent writes" --> db[(PostgreSQL)]
  db -. "LISTEN/NOTIFY" .-> api
  jobsq & chunksq -- "after 3 failures" --> dlq[[dead-letter queues]]
```

Every piece, the end-to-end flow, the data model and the matching rules: [docs/architecture.md](docs/architecture.md). Each decision has an ADR in [docs/adr](docs/adr).

## Design questions

**How does it avoid processing something twice?** Queues deliver at least once, so every consumer expects repeats. Rows are keyed by `(job_id, line)` and inserted with `ON CONFLICT DO NOTHING`; the job's progress counters grow, in the same transaction, only by the rows that call really inserted. Every status change is a conditional `UPDATE` (`WHERE status = 'processing'`), so a repeated message finds nothing to change. Matching deletes and rebuilds the job's findings in one transaction. The crash test redelivers the batches of a killed worker and the result still matches the answer key ([ADR 6](docs/adr/0006-splitter-inside-the-worker.md), [ADR 12](docs/adr/0012-benchmark-and-crash-test.md)).

**How does it control concurrency?** Batches of one job run in parallel on every worker and write different lines; they only share the job row, updated with `SET processed_sales = processed_sales + n`. Exactly one batch can move the job from `processing` to `ingested`, and only that one queues matching. A producer publishes before its `COMMIT`, so a failed publish rolls the change back; the consumer locks the job row first (`SELECT ... FOR UPDATE`) and so waits until that commit lands instead of reading the old state ([ADR 4](docs/adr/0004-direct-upload-with-presigned-urls.md), [ADR 7](docs/adr/0007-reconciliation-rules.md)).

**What happens to messages that keep failing?** A failed message is not deleted: it comes back after the 60 s visibility timeout, and after 3 attempts it moves to `jobs-dlq` or `chunks-dlq`. The job stays in `processing` instead of finishing with missing rows, and Grafana raises an alert. Once the cause is fixed, `pnpm redrive <jobs|chunks>` moves the messages back, deleting each from the dead-letter queue only after it was sent. Bad data is not a failure: an invalid row is stored in `row_errors` with its reason and the job goes on, while a file with the wrong header fails the job at once with a reason, since retrying cannot fix it ([ADR 9](docs/adr/0009-csv-report-and-dlq-redrive.md)).

**How does it stay consistent?** Each batch is one transaction: rows, rejected rows and counters commit together or not at all. Matching is one set-based SQL statement in one transaction that writes the findings, the summary and the final status. Money is integer cents and fees are basis points, never floats ([ADR 2](docs/adr/0002-money-as-integer-cents.md)). The sample data comes with an answer key, and every benchmark run is checked against it: counts and cents of each kind of discrepancy, pending installments and invalid rows ([ADR 7](docs/adr/0007-reconciliation-rules.md)).

**How are the workers sized?** Workers keep no state, so scaling is starting more processes; each one handles `WORKER_CONCURRENCY` messages per queue (4 by default), and splitting and batches run in separate loops so a long split never starves batches. With 1, 2 and 4 workers a 100k job takes 1.95, 1.57 and 1.45 s: one worker splits a job, reading the files in order, and every batch writes to the same Postgres, so more workers help less each time. On the dashboard, a `chunks` queue that keeps growing is the sign to add workers; Postgres is the next limit ([Performance](#performance), [ADR 12](docs/adr/0012-benchmark-and-crash-test.md)).

**How is it monitored?** OpenTelemetry in the API and the worker, with Grafana in the compose file: one trace per job across the API, both queues and every batch, metrics for throughput, stage durations and queue depth, logs linked to their trace, and an alert on the dead-letter queues ([Monitoring](#monitoring), [ADR 13](docs/adr/0013-observability-with-opentelemetry.md)).

**How are throughput and latency measured?** Latency comes from the job's own timestamps, written by the workers: `queued_at` to `ingested_at` is ingestion, `ingested_at` to `reconciled_at` is matching. `pnpm bench` runs the job the way the web app does, 5 times per group, and reports the median and the slowest run after checking each result against the answer key. In Grafana the same timestamps feed a histogram (p50 and p95 per stage), and throughput is the rate of rows stored, counted after each commit: about 100,000 rows per second for 100k sales plus 88k credits with one worker.

## Run locally

Prerequisites: Node 24, pnpm, Docker.

```sh
docker compose up -d --wait   # Postgres, S3 (SeaweedFS), SQS (ElasticMQ), Grafana (otel-lgtm)
pnpm i
cp .env.example .env
pnpm migrate                      # creates tables and two demo users
pnpm --filter @recon/api dev      # http://localhost:3000/health
pnpm --filter @recon/worker dev   # splits, ingests and reconciles started jobs; run N copies for N workers
```

Sample data (100k rows, seeded, with an answer key): `pnpm generate --sales 100000 --seed 42 --out data/`. Formats: [docs/file-formats.md](docs/file-formats.md).

## Web app

With the API and a worker running:

```sh
pnpm --filter @recon/web dev      # http://localhost:5173
```

Three screens, in Brazilian Portuguese: start a reconciliation (choose the two files, which are checked in the browser before upload, and type the contract fees or load `contract.json` from the generator), follow it live, and work through the result (totals, charts, a filterable list of what did not match, CSV download). The sidebar switches between the two demo users. Design and decisions: [ADR 10](docs/adr/0010-web-app.md), layout in [docs/design/recon.pen](docs/design/recon.pen).

The same flow through the API, with `curl`: [docs/api.md](docs/api.md).

## Failed messages

A message that fails 3 times moves to `jobs-dlq` or `chunks-dlq`, and its job stays in `processing`. After fixing the cause, put the messages back (the worker must be running to process them); the command prints how many moved and which jobs they belong to:

```sh
pnpm redrive chunks            # or: pnpm redrive jobs --max 10
```

Reprocessing is safe because writes are idempotent ([ADR 9](docs/adr/0009-csv-report-and-dlq-redrive.md)).

## Code layout

| Path             | What it holds                                                                   |
| ---------------- | ------------------------------------------------------------------------------- |
| `packages/core`  | `domain` (pure rules: money, CNPJ, fees, row parsing) and `infra` (config, AWS) |
| `apps/api`       | HTTP and WebSocket API, one folder per feature, SQL in `*.repo.ts`              |
| `apps/worker`    | Queue consumer: `split`, `ingest`, `reconcile`, `redrive`                       |
| `apps/web`       | React app: `features`, `shell`, `lib`                                           |
| `apps/generator` | Sample data with an answer key                                                  |
| `apps/bench`     | Benchmark and crash test against the answer key                                 |

Why it is organized this way, and why there is no ORM: [ADR 11](docs/adr/0011-code-organization.md).

## Performance

`pnpm bench` starts its own API and 1, 2 and 4 worker processes, runs the 100k job the way the web app does, and checks every result against the generator's answer key. On an Apple M5 laptop with the stack in containers (median of 5 runs):

| Workers | Start to reconciled | Ingestion | Matching | Slowest run |
| ------: | ------------------: | --------: | -------: | ----------: |
|       1 |              1.95 s |    1.81 s |   0.13 s |      1.96 s |
|       2 |              1.57 s |    1.42 s |   0.16 s |      2.65 s |
|       4 |              1.45 s |    1.27 s |   0.18 s |      1.56 s |

`pnpm bench --kill` kills one of two workers with `SIGKILL` mid-ingestion: the job still reconciles with the right numbers, about 60 s later, when the queue hands the dead worker's messages to the other one. The benchmark also found two problems: stopping a worker delayed the next job by a minute (fixed), and matching sometimes waits 1 s for autovacuum (the 2.65 s run, not fixed yet). Method, machine and findings: [ADR 12](docs/adr/0012-benchmark-and-crash-test.md).

## Monitoring

The API and the worker send traces, metrics and logs with OpenTelemetry to `grafana/otel-lgtm`, which runs in the compose file. Open Grafana at http://localhost:3001: the home page is the `recon` dashboard.

![recon dashboard in Grafana](docs/images/grafana-dashboard.png)

- **One trace per job.** The trace context travels inside each queue message, so one trace runs from `POST /jobs/:id/start` through the split, every batch and matching, with each SQL statement. The dashboard lists recent jobs, and each one opens its trace in Tempo.
- **Metrics:** rows per second (stored and rejected), duration of ingestion, matching and the whole job, jobs reconciled or failed, messages handled or failed, and the depth of each queue and dead-letter queue.
- **Logs** carry `trace_id` and go to Loki, so a worker error opens the trace of the job that caused it.
- **Alert:** a message in `jobs-dlq` or `chunks-dlq` fires `Mensagens na fila de mensagens mortas` (fix the cause, then `pnpm redrive`).

![trace of one 100k job](docs/images/grafana-trace.png)

Telemetry is on only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set (it is in `.env.example`); `pnpm bench --otel` measured its cost within noise. Dashboard and alert live in `infra/grafana/`. For production, point the same variables at a Collector or a hosted backend; the code does not change. Decisions, numbers and limits: [ADR 13](docs/adr/0013-observability-with-opentelemetry.md).

## Scripts

| Script                  | What it does                                                               |
| ----------------------- | -------------------------------------------------------------------------- |
| `pnpm format`           | Format with Biome                                                          |
| `pnpm lint`             | Biome check                                                                |
| `pnpm typecheck`        | `tsc --noEmit` in every package                                            |
| `pnpm migrate`          | Apply SQL migrations (`apps/api/migrations`)                               |
| `pnpm redrive`          | Move dead-lettered messages back to the queue                              |
| `pnpm bench`            | Time 1, 2 and 4 workers; `--kill` crashes one, `--otel` turns on telemetry |
| `pnpm test`             | Unit tests                                                                 |
| `pnpm test:integration` | Integration tests (needs `docker compose up`)                              |

The AWS SDK reads its endpoints from `AWS_ENDPOINT_URL_S3` and `AWS_ENDPOINT_URL_SQS`;
remove them from the env to run against real AWS.
