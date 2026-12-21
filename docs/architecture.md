# Architecture

Recon reconciles card sales reported by an acquirer against the credits that actually reached the bank account. Both files can have up to 100,000 rows, so processing is asynchronous and split across workers.

This page describes the system as built: the pieces, how a job flows through them, the data model and the matching rules. The project was built in small steps, and each step records its decisions in [`docs/adr`](adr).

## Containers

```mermaid
flowchart LR
  user([User])
  web[Web app<br/>React]
  api[API<br/>Node.js · Fastify]
  subgraph workers[Workers ×N]
    splitter[Splitter<br/>streams the file into batches]
    batch[Batch processor<br/>validates and stores batches]
  end
  s3[(Object storage<br/>S3)]
  jobsq[[Jobs queue<br/>SQS]]
  sqs[[Batch queue<br/>SQS]]
  dlq[[Dead-letter queue<br/>SQS]]
  db[(PostgreSQL)]

  user --> web
  web -- "upload, status" --> api
  web <-. "live progress<br/>WebSocket" .-> api
  api -- "presigned upload" --> s3
  api -- "job started" --> jobsq
  jobsq --> splitter
  splitter -- "reads file as a stream" --> s3
  splitter -- "one message per batch" --> sqs
  sqs --> batch
  sqs -- "after 3 failed attempts" --> dlq
  batch -- "idempotent writes,<br/>progress counters" --> db
  db -. "LISTEN/NOTIFY" .-> api
```

| Piece               | Responsibility                                                                                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Web app             | Uploads the two files, shows progress, lists discrepancies, downloads the error report ([ADR 10](adr/0010-web-app.md)).                                                                          |
| API                 | Creates jobs, issues presigned upload URLs, queues a job when the user starts it ([ADR 4](adr/0004-direct-upload-with-presigned-urls.md)), pushes progress to the job owner over WebSocket.      |
| Splitter            | Part of the worker process ([ADR 6](adr/0006-splitter-inside-the-worker.md)). Reads each file as a stream and publishes batches of up to 1,000 rows, so no process holds a whole file in memory. |
| Workers             | One process type consumes both queues: it splits jobs, validates and stores batches, and reconciles ingested jobs. Writes are idempotent, so a redelivered batch never duplicates data.          |
| Batch queue and DLQ | Spread batches across workers; batches that keep failing are set aside and put back with `pnpm redrive` once the cause is fixed ([ADR 9](adr/0009-csv-report-and-dlq-redrive.md)).               |
| PostgreSQL          | Transactions, jobs, progress counters and discrepancies; notifies the API when progress changes.                                                                                                 |

## End-to-end flow

One job, from the browser to the result. Uploads never pass through the API, batches carry their raw lines so a worker needs no S3 access to store them, and every step can be delivered twice without changing the outcome.

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant A as API
  participant S as S3
  participant J as jobs queue
  participant C as chunks queue
  participant W as Worker
  participant D as PostgreSQL

  B->>A: POST /jobs {contract}
  A->>D: INSERT job (awaiting_upload)
  A-->>B: id + presigned PUT URLs
  par both files
    B->>S: PUT sales.csv
    B->>S: PUT bank.csv
  end
  B->>A: POST /jobs/:id/start
  A->>S: HEAD both objects
  A->>D: status = queued
  A->>J: {jobId}
  B->>A: WebSocket /jobs/:id/events (live progress, see below)
  J->>W: {jobId}
  W->>D: status = splitting
  W->>S: GET each file as a stream
  W->>C: {jobId, file, firstLine, lines[≤1000]} per batch
  W->>D: totals, status = processing
  loop every batch, on any worker
    C->>W: batch
    W->>D: INSERT rows ON CONFLICT DO NOTHING, rejected rows to row_errors, counters += inserted
  end
  Note over W,D: the batch that completes both files sets ingested<br/>and publishes the reconcile step in the same transaction
  W->>J: {jobId, step: reconcile}
  J->>W: reconcile
  W->>D: matching, INSERT discrepancies ... SELECT, summary, reconciled (one transaction)
  B->>A: GET /jobs/:id, /discrepancies, /discrepancies.csv
```

Upload and start are [ADR 4](adr/0004-direct-upload-with-presigned-urls.md), the split and the batches [ADR 6](adr/0006-splitter-inside-the-worker.md), matching [ADR 7](adr/0007-reconciliation-rules.md), the browser side [ADR 10](adr/0010-web-app.md). On a laptop, 100,000 sales and their credits go from `start` to `reconciled` in about 2 seconds with one worker and 1.5 seconds with four; matching itself takes about 0.15 s. Killing a worker mid-job delays the job by the queue's 60 s visibility timeout and changes no number ([ADR 12](adr/0012-benchmark-and-crash-test.md)). Each job is one trace across the API, both queues and every batch, and the worker reports throughput, stage durations and queue depth to Grafana ([ADR 13](adr/0013-observability-with-opentelemetry.md)).

## Data model

```mermaid
erDiagram
  users ||--o{ jobs : owns
  jobs ||--o{ sales : "acquirer rows"
  jobs ||--o{ bank_credits : "statement rows"
  jobs ||--o{ row_errors : "rejected rows"
  jobs ||--o{ discrepancies : findings
  sales |o--o{ discrepancies : "sales_line"
  bank_credits |o--o{ discrepancies : "bank_line"

  users {
    uuid id PK
    text name
    text api_token_hash "SHA-256 of the token"
  }
  jobs {
    uuid id PK
    uuid owner_id FK
    text status
    jsonb contract "bps per brand x modality"
    text sales_key "S3 key"
    text bank_key "S3 key"
    int total_sales "known after the split"
    int processed_sales
    int invalid_sales
    int total_bank
    int processed_bank
    int invalid_bank
    jsonb summary "written when reconciled"
    text failure_reason
    timestamptz created_at
    timestamptz queued_at
    timestamptz ingested_at
    timestamptz reconciled_at
  }
  sales {
    uuid job_id PK
    int line PK "file line, header = 1"
    date sale_date
    text nsu
    text brand
    text modality
    bigint gross_cents
    bigint fee_cents
    bigint net_cents
    int installment
    int installments
    date expected_payment_date
  }
  bank_credits {
    uuid job_id PK
    int line PK
    date date
    text nsu "from the document column"
    int installment
    bigint amount_cents
    bigint balance_cents
  }
  row_errors {
    uuid job_id PK
    text file PK "sales or bank"
    int line PK
    text reason
    text raw
  }
  discrepancies {
    bigint id PK "orders the pages"
    uuid job_id FK
    text type
    text nsu
    int installment
    int sales_line "null for unexpected_credit"
    int bank_line "null for missing_credit and fees"
    bigint expected_cents
    bigint actual_cents
  }
```

- **Keys make retries harmless.** Rows are keyed by `(job_id, line)`, so a redelivered batch inserts nothing, and the counters grow only by rows actually inserted. `discrepancies` has a unique index on `(job_id, type, sales_line, bank_line)` as a second guard.
- **Money is `bigint` cents** everywhere ([ADR 2](adr/0002-money-as-integer-cents.md)); a balance can pass what `integer` holds.
- **Indexes that matter:** `(job_id, nsu, installment)` on `sales` and `(job_id, nsu, installment, line)` on `bank_credits` for matching; `(job_id, type, id)` and `(job_id, id)` on `discrepancies` for the filtered list and the CSV export, both paged by `id`.
- `discrepancies.sales_line` and `bank_line` point to rows by line number; they are not declared foreign keys.
- `jobs` changes fire a trigger that sends `NOTIFY job_events` with the status and counters (migration 004, [ADR 8](adr/0008-real-time-progress-with-listen-notify.md)).

## Matching

Every acquirer installment should arrive as exactly one bank credit with the same `(nsu, installment)` and the net amount ([ADR 3](adr/0003-one-credit-per-installment.md)). The cutoff is the last date in the statement: the statement says nothing about the days after it. The whole comparison is one set-based SQL statement in one transaction ([ADR 7](adr/0007-reconciliation-rules.md)).

```mermaid
flowchart TD
  sale["Acquirer installment<br/>(nsu, installment)"] --> fee{"fee > contract fee + 1 cent?"}
  fee -- yes --> f[fee_above_contract]
  sale --> credit{"credits with the<br/>same key?"}
  credit -- none --> due{"expected payment date<br/>≤ cutoff?"}
  due -- yes --> m[missing_credit]
  due -- no --> p(["pending: counted as to receive,<br/>not a finding"])
  credit -- "one or more" --> first["the lowest line is the payment"]
  first --> amt{"amount = net?"}
  amt -- no --> a[amount_mismatch]
  amt -- yes --> ok(["matched"])
  first --> dup{"other credits?"}
  dup -- "each one" --> d[duplicate_credit]
  orphan["Bank credit with no<br/>installment for its key"] --> u[unexpected_credit]

  classDef finding fill:#361917,stroke:#EF5B50,color:#F2F3F3
  classDef good fill:#12291D,stroke:#4CC38A,color:#F2F3F3
  class f,m,a,d,u finding
  class ok,p good
```

The fee check is independent of the credit, so one installment can produce more than one finding (for example a fee above contract and an amount mismatch). An installment that is still pending and also has an excess fee counts as pending in the summary's line counts, so matched + pending + mismatched always equals the number of sales.

| Type                 | When                                                          | Value at stake in the summary |
| -------------------- | ------------------------------------------------------------- | ----------------------------- |
| `missing_credit`     | No credit and the installment was due by the cutoff           | the net amount owed           |
| `amount_mismatch`    | The payment's amount differs from the net, zero tolerance     | the absolute difference       |
| `fee_above_contract` | `fee > (gross × bps + 5000) / 10000 + 1` cent                 | the excess fee                |
| `duplicate_credit`   | More than one credit for the key; each extra one is a finding | the credited amount           |
| `unexpected_credit`  | A credit whose key matches no installment                     | the credited amount           |

The summary stored in `jobs.summary` carries these totals per type, the pending count and amount, the sales period, matched/pending/mismatched counts for each file, and the same totals by brand and by due date, which is what the result screen draws.

## Job states

```mermaid
stateDiagram-v2
  [*] --> awaiting_upload: POST /jobs
  awaiting_upload --> queued: POST /jobs/:id/start
  queued --> splitting: splitter takes the message
  splitting --> processing: all batches published, totals stored
  processing --> ingested: stored + rejected rows = total, both files; reconcile message published
  ingested --> matching: reconcile message
  matching --> reconciled: discrepancies and summary stored
  splitting --> failed: wrong header, empty file
  reconciled --> [*]
  failed --> [*]
```

Every transition is a conditional `UPDATE`, so duplicate messages and concurrent workers cannot apply one twice. A job found in `splitting` again means the first splitter died; the split is redone and idempotent writes absorb the repeats. Matching starts when ingestion completes: the same transaction that sets `ingested` publishes `{ jobId, step: 'reconcile' }` on the `jobs` queue. The reconcile step moves `ingested -> matching -> reconciled` in one SQL transaction and can be redelivered safely ([ADR 7](adr/0007-reconciliation-rules.md)).

## Failed messages and redrive

Each queue has a dead-letter queue (`jobs-dlq`, `chunks-dlq`) that receives a message after 3 failed receives. A job whose batch was set aside stays in `processing`. After the cause is fixed, `pnpm redrive <jobs|chunks>` moves the messages back to the source queue, deleting each from the DLQ only after the send succeeded, and prints the job ids involved. Redelivery is safe because every consumer is idempotent ([ADR 9](adr/0009-csv-report-and-dlq-redrive.md)).

```mermaid
flowchart LR
  q[[chunks]] -- "3 failed receives" --> d[[chunks-dlq]]
  d -- "pnpm redrive chunks<br/>send, then delete" --> q
  q --> w[Worker<br/>idempotent writes]
```

## Report download

`GET /jobs` lists the caller's jobs, newest first. `GET /jobs/:id/discrepancies` (filters `type`, `nsu`) joins each finding with its sale. `GET /jobs/:id/discrepancies.csv` streams the findings of a reconciled job: the API reads 5,000 rows per keyset page and writes them to the response as they arrive, so no process holds the whole report ([ADR 9](adr/0009-csv-report-and-dlq-redrive.md)).

## Live progress

The workers only write to `jobs`. A trigger turns each change into a `NOTIFY`, which PostgreSQL delivers on commit, and every API instance forwards it to the sockets of that job ([ADR 8](adr/0008-real-time-progress-with-listen-notify.md)).

```mermaid
sequenceDiagram
  participant C as Client
  participant A as API
  participant D as PostgreSQL
  participant W as Worker

  A->>D: LISTEN job_events (one connection per instance)
  C->>A: WebSocket /jobs/:id/events
  C->>A: {"token": "..."}
  A->>D: find user, find job (owner only)
  Note over A: register the socket, then read the job
  A-->>C: snapshot
  W->>D: UPDATE jobs (status, counters)
  D-->>A: NOTIFY job_events (on COMMIT)
  A-->>C: progress
  W->>D: UPDATE jobs SET status = reconciled
  D-->>A: NOTIFY job_events
  A-->>C: progress (reconciled), close 1000
```

Close codes: `4401` unauthenticated (no message in 5 s, malformed message, unknown token), `4404` job not found or not yours, `1000` job finished. If the listener connection drops, the API reconnects and sends every subscriber a new snapshot.

## Code layout

Each app is organized by feature, SQL lives in small repository modules that receive the pool or the transaction's client, and the shared domain rules are pure, so the web app imports them too ([ADR 11](adr/0011-code-organization.md)).

## Running locally

The same code runs against AWS or against local emulators; only environment variables change. Locally, SeaweedFS provides the S3 API and ElasticMQ provides SQS ([ADR 1](adr/0001-local-aws-emulators.md)).
