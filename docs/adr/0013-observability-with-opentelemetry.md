# 13. Observability with OpenTelemetry

- Status: accepted
- Date: 2026-12-21

## Context

A job crosses three processes and two queues: the API queues it, one worker splits it, any worker stores each batch, and the worker that stores the last batch queues the matching step. Before this decision the only way to follow one job was its row in `jobs` and the pino logs of each process, with nothing linking them. Nothing showed throughput, how long each stage took over time, how deep the queues were, or that a message had reached a dead-letter queue, which only `pnpm redrive` would reveal ([ADR 9](0009-csv-report-and-dlq-redrive.md)).

The project runs on a laptop at no cost ([ADR 1](0001-local-aws-emulators.md)), so the backend must run in Docker, and the code should not be tied to it.

## Decision

**Instrument with OpenTelemetry, send OTLP, and run `grafana/otel-lgtm` locally.**

- `@recon/core/telemetry` starts the Node SDK. The API and the worker load it with `node --import` in their `dev` and `start` scripts, each with its own `OTEL_SERVICE_NAME`. It does nothing when `OTEL_EXPORTER_OTLP_ENDPOINT` is not set, so tests and plain runs pay nothing. Everything else (exporters, protocol, export interval) comes from the standard `OTEL_*` variables in `.env.example`.
- Automatic instrumentation covers HTTP, `pg`, the AWS SDK (S3 and SQS) and pino. The project uses ESM, so the SDK registers the instrumentation loader hook before the app is imported.
- **One trace per job, across the queues.** The AWS SDK instrumentation writes the trace context into each message's attributes. The worker asks for those attributes and opens a consumer span per message whose parent is the send that produced it. One trace then runs from `POST /jobs/:id/start` through the split, every batch and matching. On the 100k job it holds every batch's `INSERT` and `COMMIT`. ElasticMQ keeps message attributes, like SQS. API spans are named after the route (`POST /jobs/:id/start`, not `POST`).
- **Logs carry the trace.** pino lines get `trace_id` and `span_id` and are also sent to Loki, so a log line opens its trace and a trace shows its logs.
- **Business metrics**, recorded by the worker unless noted:
  - `recon_rows_total{file,outcome}`: rows stored or rejected, added after each batch commits, so a redelivered batch adds nothing.
  - `recon_job_duration_seconds{stage}`: ingest, match and total, from the job's own timestamps, like the benchmark ([ADR 12](0012-benchmark-and-crash-test.md)).
  - `recon_jobs_total{status}`: jobs that ended reconciled or failed.
  - `recon_messages_total{queue,outcome}`: messages handled or failed.
  - `recon_queue_messages{queue,state}`: visible and in-flight messages in each queue and dead-letter queue. Both the API and the worker read it when metrics are exported, so it is still known when every worker is down. These reads produce no spans.
- **Dashboard and alert as code.** `infra/grafana/` holds the `recon` dashboard and an alert rule. The compose file mounts them into Grafana, and the dashboard is its home page. The dashboard shows throughput, stage durations, queue depth, messages, recent job traces from Tempo and worker errors from Loki. The alert fires while any dead-letter queue holds a message.

`grafana/otel-lgtm` packs the OpenTelemetry Collector, Prometheus, Tempo, Loki, Pyroscope and Grafana in one container. Grafana runs on port 3001, because the API uses 3000.

## Results

**Overhead is within noise.** `pnpm bench --otel` loads the SDK in the API and the workers. Each group ran on a fresh stack, 5 runs per group, on and off in alternating order. With 1 worker the median rose 1% to 3%. With 2 and 4 workers the medians were the same. A first comparison made on one database showed telemetry 20% to 30% slower, but that came from run order. Each run on the same database is slower than the last, because matching cancels autovacuum ([ADR 12](0012-benchmark-and-crash-test.md)) and dead rows pile up.

**The counters agree with the answer key.** After 15 jobs of 100,000 sales, `recon_rows_total` held exactly 15 × 99,801 stored and 15 × 199 rejected sales, and 15 × 88,325 credits. The stage medians from the histogram matched the benchmark.

## Limits

- **Short-lived processes undercount in `increase()`.** Metrics are exported every 5 s. A benchmark worker can reconcile jobs before its first export, so the first export already has them, and Prometheus does not count a series' first value as an increase. The hourly panels then show fewer jobs than ran; the final values per process are exact. Counters start at zero when the worker starts, which covers long-lived workers.
- **Empty long polls make spans.** Each `ReceiveMessage` that returns nothing is a root `receive` span, about every 10 s per queue loop. They are filtered out of the dashboard's job table but show in a plain Tempo search.
- **No one is notified.** The alert only shows as firing in Grafana; no contact point is set up.
- Resource attributes include the process command line and the host id. That is fine on a laptop, not something to ship to a shared backend unfiltered.

## Alternatives considered

- **Prometheus client and a separate tracer:** two libraries, two formats, and the backend choice leaks into the code. OTLP lets the code stay unaware of the backend.
- **Separate containers** (Collector, Prometheus, Tempo, Loki and Grafana): closer to production but five services and their configuration for a demo. `otel-lgtm` is built for local development and keeps the compose file small.
- **A hosted backend** (Grafana Cloud, Honeycomb, Datadog): would need an account and a key, and the project must run offline at no cost.
- **Logs only with a job id:** finds a job's lines, but cannot show where time goes or link the API request to the batches.

## Consequences

- `docker compose up` starts one more container. The stack still comes up in about 7 s.
- The OpenTelemetry packages add 77 packages to the lockfile.
- **For production**, swap `otel-lgtm` for a Collector that sends to the chosen backend, set `OTEL_EXPORTER_OTLP_ENDPOINT` to it, and set a sampler (`OTEL_TRACES_SAMPLER`): a full trace for every job is fine locally but costly at volume. No code changes. The dashboard queries assume Prometheus, Tempo and Loki, and the alert needs a contact point. `otel-lgtm` runs Grafana with anonymous admin access and is not meant for production.
