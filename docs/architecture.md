# Architecture

Recon reconciles card sales reported by an acquirer against the credits that actually reached the bank account. Both files can have up to 100,000 rows, so processing is asynchronous and split across workers.

This page describes the target design. The project is built in small steps, and each step records its decisions in [`docs/adr`](adr).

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

## Running locally

The same code runs against AWS or against local emulators; only environment variables change. Locally, SeaweedFS provides the S3 API and ElasticMQ provides SQS ([ADR 1](adr/0001-local-aws-emulators.md)).
