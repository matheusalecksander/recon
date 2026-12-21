# 6. Splitter inside the worker, raw lines in the message

- Status: accepted
- Date: 2026-12-17

## Context

Each job has two CSV files of up to 100,000 rows. They must be read as streams and stored by several processes in parallel, and the whole path must tolerate at-least-once delivery: duplicate `jobs` messages ([ADR 4](0004-direct-upload-with-presigned-urls.md)), redelivered batches and crashes in the middle of a split.

## Decision

- **One process, two queues.** `apps/worker` consumes both the `jobs` queue (splitter) and the `chunks` queue (batches), each in its own polling loop, so a long split never starves batch processing. N replicas are N workers; each one can also split. Each loop handles up to `WORKER_CONCURRENCY` messages at once (default 4) and receives no more than that.
- **Splitter.** On `{ jobId }` it moves the job `queued -> splitting` with a conditional `UPDATE`, streams `sales.csv` and `bank.csv` from S3 (`GetObject` + `readline`), checks the header, and publishes one message per batch of up to 1,000 lines: `{ jobId, file, firstLine, lines }`. At the end it stores `total_sales` and `total_bank` (data lines, header excluded) and moves the job to `processing`. A wrong header, an empty file or a line over the size guard marks the job `failed` with a reason and deletes the message; retrying cannot fix the file.
- **Raw lines in the message.** About 100 bytes times 1,000 lines is about 100 KB, under the SQS limit of 256 KB. The splitter cuts a batch early when it would pass 200,000 bytes of line text, which leaves room for the JSON envelope and escaping. The message is self-contained, so a batch worker needs only the database.
- **Idempotent writes.** Sales, bank credits and rejected rows are keyed by the natural key `(job_id, line)` (`(job_id, file, line)` for rejected rows) and inserted with `ON CONFLICT DO NOTHING`, in bulk with `unnest`. Each batch is one transaction that also adds to the job counters, and it adds only the number of rows it really inserted. A redelivered or duplicated batch inserts nothing and adds nothing, so a counter never exceeds the real row count.
- **Completion.** The job becomes `ingested` when `processed + invalid = total` for both files, through an `UPDATE ... WHERE status = 'processing'` that only one caller can win. The check runs at the end of every batch and at the end of the split, because batches can finish before the splitter has stored the totals.
- **Redelivery of a job.** A `jobs` message for a job that is already past `splitting` is deleted without work. If the job is still `splitting`, the previous splitter probably crashed, so the whole split is redone; this is safe because of the idempotent writes. A message for a job that does not exist is an error and ends in the dead-letter queue.
- **Failures.** A message is deleted only after it was handled. Any exception, including a malformed body, leaves it in the queue; after the visibility timeout it comes back, and after 3 receives the queue moves it to its dead-letter queue. The process only logs the error and keeps going.
- **Shutdown.** On `SIGTERM` the worker stops asking for messages but lets the current long poll end (up to 10 s) and finishes what it holds. Cutting the poll on the client does not close it on the server: the next message would go to the dead connection and stay invisible for the whole visibility timeout. The benchmark found this as a one-minute delay after every worker restart.
- **Money.** Cents are stored as `bigint`: `integer` would overflow at about 21 million currency units, which an account balance can pass.

## Alternatives considered

- **Splitter as a separate service:** isolates the two workloads, but adds an image, a deployment and configuration for little code. The two queue loops already give the isolation that matters. It can be split out later without changing the messages.
- **Lambda per queue:** fits the S3 and SQS model and scales on its own, but local development and the test suite would need a Lambda emulator, against [ADR 1](0001-local-aws-emulators.md). Lambda also caps the run time that a long split needs.
- **Byte ranges instead of raw lines** (`{ jobId, file, from, to }`, the worker reads that range from S3): tiny messages and no size limit, but ranges must be aligned to line ends, line numbers (needed for error reports) must be counted by the splitter anyway, and every batch costs an extra S3 read. Raw lines keep the worker trivial. The cost is the 256 KB ceiling per message, handled by the byte guard.
- **`SendMessageBatch`:** the splitter would send 10 messages of about 100 KB in one call, over the 256 KB limit of the combined payload in the classic SQS limits. Single sends in groups of 10 in parallel are fast enough for about 100 messages per file.
- **Counting with `count(*)` instead of counters:** always correct, but it scans the tables on every batch. Counters inside the batch transaction are cheap and stay exact because they only count inserted rows.

## Consequences

- Adding workers needs no coordination; the database enforces uniqueness and the one-time completion.
- A split must finish within the visibility timeout of the `jobs` queue (60 s) or the message returns while the first splitter still runs. Two splitters on one job produce duplicate batches that are absorbed by the idempotent writes, at the cost of wasted work. A whole 100,000-row job ingested in about 2 seconds on one process in a local run; if files grow much larger, extend the visibility timeout while splitting.
- A job that fails on a bad header can still have batches in the queue from the file that was read first. They are stored and never complete the job.
- A batch whose lines never parse still counts as processed: invalid rows are stored in `row_errors` and counted, so a bad file does not block the job.
- Matching (the next step) reads from `sales` and `bank_credits`; it will add its own indexes.
