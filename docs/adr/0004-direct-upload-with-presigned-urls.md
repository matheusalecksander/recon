# 4. Direct upload with presigned URLs and an explicit start

- Status: accepted
- Date: 2026-12-17

## Context

Each job has two files of up to 100,000 rows. The API should not carry that traffic, and a job must be processed once even if the client retries or double-clicks.

## Decision

- `POST /jobs` validates the contract, creates the job as `awaiting_upload` and returns two presigned `PUT` URLs (`jobs/<id>/sales.csv`, `jobs/<id>/bank.csv`) valid for 15 minutes. The browser uploads straight to S3.
- `POST /jobs/:id/start` is an explicit step. It checks with `HeadObject` that both files exist (otherwise 409 naming the missing one), moves the job to `queued` and publishes `{ jobId }` to the `jobs` queue (with a dead-letter queue after 3 attempts).
- `start` is idempotent. If the job is already `queued` it returns 200 and publishes nothing.
- Publishing and the status change share one transaction. The `UPDATE ... WHERE status = 'awaiting_upload'` takes the row lock, the message is sent, then the transaction commits. A concurrent `start` waits for the lock, matches no row and does not publish, so only one request publishes. If the publish fails, the transaction rolls back and the job stays `awaiting_upload`, so the client can simply retry.
- Other users' jobs answer 404, never 403, so job ids do not leak.

## Alternatives considered

- **Upload through the API (multipart):** simple for the client, but the API streams every byte, holds connections for large files and becomes the bottleneck.
- **S3 event notifications to trigger the job:** no `start` call, but the two files arrive independently, so something still has to detect "both are here". Events are also hard to run identically on the local emulators, and the user loses a clear moment to say "go".
- **UPDATE first, publish after, no transaction:** if the publish fails the job is `queued` with no message and nothing would ever process it.
- **Publish first, mark after:** two concurrent calls can both publish. The consumer could absorb duplicates, but the transaction above avoids most of them for free.

## Consequences

- The API stays light; upload size is limited by S3, not by the API.
- One crash window remains: the process dies after publishing but before `COMMIT`. The job is still `awaiting_upload` with a message in the queue, and a retried `start` publishes a second message. Delivery is at-least-once anyway, so the splitter (goal 4) must treat `jobs` messages as idempotent, for example by ignoring jobs that were already split.
- The message can also arrive before `COMMIT` is visible. The splitter takes the job's row lock before its conditional update, so it waits for that commit instead of skipping a job that still looks `awaiting_upload` (added in goal 5; ADR 7 has the same pattern for reconciliation).
- A database connection is held during the SQS call. That is a few milliseconds and acceptable at this scale.
- Presigned URLs are bearer credentials for 15 minutes; they are not logged by the API.
- Browser uploads need CORS on the bucket. That belongs to the web app step.
