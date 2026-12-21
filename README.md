# recon

Asynchronous reconciliation of card transactions: acquirer file vs. bank statement (up to 100k rows).

Status: work in progress. Upload, ingestion, matching, live progress, the web app and monitoring work.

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

The rest of this page shows the same flow through the API.

## Upload flow

Demo users (dev only, see [ADR 5](docs/adr/0005-simplified-authentication.md)): `alice` with token `alice-dev-token`, `bob` with token `bob-dev-token`.

```sh
pnpm generate --sales 1000 --seed 1 --out data/
AUTH="Authorization: Bearer alice-dev-token"
curl -s -X POST localhost:3000/jobs -H "$AUTH" -H 'content-type: application/json' \
  -d "{\"contract\": $(cat data/contract.json)}" > job.json     # 201: id + presigned PUT URLs
curl -X PUT --data-binary @data/sales.csv "$(jq -r .uploads.sales.url job.json)"
curl -X PUT --data-binary @data/bank.csv  "$(jq -r .uploads.bank.url job.json)"
curl -X POST -H "$AUTH" localhost:3000/jobs/$(jq -r .id job.json)/start   # queued, once
curl -H "$AUTH" localhost:3000/jobs/$(jq -r .id job.json)   # poll until status is reconciled
```

With the worker running, the job goes `queued`, `splitting`, `processing`, `ingested`, `matching`, `reconciled` (or `failed`, with `failureReason`, for example a wrong header). `totals` and `processed` in the response show the progress; rows that fail validation are counted in `processed.invalid` and stored in `row_errors` with the reason. Matching rules: [ADR 7](docs/adr/0007-reconciliation-rules.md). On a laptop, 100k sales plus their credits go from `start` to `reconciled` in about 2 seconds with one worker process ([Performance](#performance)). `WORKER_CONCURRENCY` (default 4) sets how many messages each queue loop handles at once.

## Live progress

Instead of polling, open a WebSocket on the job: `ws://localhost:3000/jobs/:id/events`. Browsers cannot set headers on a WebSocket, so the first message must be the token (no message within 5 seconds closes the socket with code `4401`; a job that is not yours or does not exist closes with `4404`). The server sends a `snapshot` (same shape as `GET /jobs/:id`), then a `progress` event on every change of status or counters, and closes with `1000` after `reconciled` or `failed`. Events are at most once, so after a reconnect rely on the new snapshot ([ADR 8](docs/adr/0008-real-time-progress-with-listen-notify.md)).

```sh
ID=$(jq -r .id job.json)
# create and upload as above, then in a second terminal start the job while this runs:
node -e '
const ws = new WebSocket(`ws://localhost:3000/jobs/${process.argv[1]}/events`);
ws.onopen = () => ws.send(JSON.stringify({ token: "alice-dev-token" }));
ws.onmessage = (e) => console.log(e.data);
ws.onclose = (e) => console.log("closed", e.code);
' "$ID"
# or: npx wscat -c ws://localhost:3000/jobs/$ID/events, then paste {"token":"alice-dev-token"}
```

## Result

When the job is `reconciled`, `GET /jobs/:id` includes `reconciledAt` and `summary`: the cutoff date (last date of the bank statement), and for each type (`missing_credit`, `amount_mismatch`, `fee_above_contract`, `duplicate_credit`, `unexpected_credit`) the `count` and the `cents` at stake, plus `pending` (installments not due yet at the cutoff: count and cents to receive; not a discrepancy). The summary also has the sale `period` (`from`, `to`), line counts per side (`sales`: total, matched, pending, mismatched; `bank`: total, matched, mismatched), and the discrepancies by `byBrand` (`unknown` for bank credits without a sale) and by `byDueDate` (the sale's expected payment date, or the credit date), each with `count` and `cents`. `GET /jobs?limit=20` lists your jobs, newest first, and every job includes its `contract`. The findings are listed, for the job owner only, with cursor pagination:

```sh
curl -H "$AUTH" "localhost:3000/jobs/$ID/discrepancies?type=missing_credit&limit=100"   # { items, nextCursor }
curl -H "$AUTH" "localhost:3000/jobs/$ID/discrepancies?cursor=<nextCursor>"             # limit up to 500
curl -H "$AUTH" "localhost:3000/jobs/$ID/discrepancies?nsu=123456"                       # exact NSU; items carry saleDate, brand, modality, expectedPaymentDate
```

The full report is a CSV (`;` separator and decimal comma, like the input files), streamed so even 100k findings download in well under a second. It answers `409` until the job is `reconciled`. Columns: `type`, `nsu`, `installment`, `sales_line`, `bank_line`, `sale_date`, `brand`, `modality`, `expected_payment_date`, `expected_amount`, `actual_amount`, `difference` ([ADR 9](docs/adr/0009-csv-report-and-dlq-redrive.md)):

```sh
curl -H "$AUTH" -o report.csv "localhost:3000/jobs/$ID/discrepancies.csv"
curl -H "$AUTH" -o missing.csv "localhost:3000/jobs/$ID/discrepancies.csv?type=missing_credit"
```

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
