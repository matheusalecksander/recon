# Architecture

Recon reconciles card sales reported by an acquirer against the credits that actually reached the bank account. Both files can have up to 100,000 rows, so processing is asynchronous and split across workers.

This page describes the target design. The project is built in small steps, and each step records its decisions in [`docs/adr`](adr).

## Containers

```mermaid
flowchart LR
  user([User])
  web[Web app<br/>React]
  api[API<br/>Node.js · Fastify]
  splitter[Splitter<br/>streams the file into batches]
  workers[Workers ×N<br/>validate and store batches]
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
  sqs --> workers
  sqs -- "after 3 failed attempts" --> dlq
  workers -- "idempotent writes,<br/>progress counters" --> db
  db -. "LISTEN/NOTIFY" .-> api
```

| Piece               | Responsibility                                                                                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web app             | Uploads the two files, shows progress, lists discrepancies, downloads the error report.                                                                                                     |
| API                 | Creates jobs, issues presigned upload URLs, queues a job when the user starts it ([ADR 4](adr/0004-direct-upload-with-presigned-urls.md)), pushes progress to the job owner over WebSocket. |
| Splitter            | Reads each file as a stream and publishes batches of 1,000 rows, so no process holds a whole file in memory.                                                                                |
| Workers             | Validate and store batches. Writes are idempotent, so a redelivered batch never duplicates data.                                                                                            |
| Batch queue and DLQ | Spread batches across workers; batches that keep failing are set aside for inspection and reprocessing.                                                                                     |
| PostgreSQL          | Transactions, jobs, progress counters and discrepancies; notifies the API when progress changes.                                                                                            |

## Running locally

The same code runs against AWS or against local emulators; only environment variables change. Locally, SeaweedFS provides the S3 API and ElasticMQ provides SQS ([ADR 1](adr/0001-local-aws-emulators.md)).
