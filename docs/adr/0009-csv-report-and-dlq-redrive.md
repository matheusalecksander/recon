# 9. CSV report and dead-letter redrive

- Status: accepted
- Date: 2026-12-17

## Context

Two things were missing after matching. A finance analyst works in a spreadsheet, so the findings must be downloadable in full, for a job that may hold tens of thousands of them. And messages that failed three times sit in `jobs-dlq` and `chunks-dlq` with no way back: a job whose batch was set aside stays in `processing` forever, even after the cause (an outage, a bug) is fixed.

## Decision

### CSV report

`GET /jobs/:id/discrepancies.csv[?type=...]`, owner only (another user's job is a 404, like every route), `409 {"error":"not_reconciled"}` until the job is `reconciled`, `400` for an invalid `type`. Headers: `Content-Type: text/csv; charset=utf-8` and `Content-Disposition: attachment; filename="recon-<jobId>-discrepancies.csv"`.

**Streaming by keyset pages.** An async generator reads 5,000 rows at a time (`WHERE id > $cursor ORDER BY id LIMIT 5000`, the same keyset idea as the JSON route) and `Readable.from` feeds them to the response, which applies backpressure. Memory stays flat, no dependency is added, and no transaction or database cursor stays open while a slow client downloads. Each page is its own short query, so the export may see rows that a concurrent change adds between pages; reconciled jobs are immutable, so in practice it sees one snapshot. Migration 005 adds `(job_id, id)` on `discrepancies`: the existing `(job_id, type, id)` index cannot serve the unfiltered id order. The page query `LEFT JOIN`s `sales` on its primary key `(job_id, line)` for the sale date, brand, modality and expected payment date; `unexpected_credit` has no sales line, so those cells are empty. On a laptop, a 100k-sales job with about 91,000 findings (a stress case: error rate 1) downloads 8.7 MB in about 0.25 s.

**Format.** The same as the input files ([file formats](../file-formats.md)): separator `;`, decimal comma with two decimals (the domain money formatter), dates `YYYY-MM-DD`, line break `\n`, UTF-8 without a BOM (the content is ASCII). Columns: `type`, `nsu`, `installment`, `sales_line`, `bank_line`, `sale_date`, `brand`, `modality`, `expected_payment_date`, `expected_amount`, `actual_amount`, `difference`. `difference` is actual minus expected with a missing side counted as zero, so a missing credit is negative and an unexpected credit positive. A text field that contains `;`, `"` or a line break is quoted with doubled quotes.

**Formula injection.** A text cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading `'`, so a spreadsheet shows it as text instead of evaluating it. It only applies to text taken from files (type, NSU, brand, modality); amounts are numbers we format ourselves, and a negative difference keeps its `-`. NSU is validated as digits already; the guard is defence in depth for fields that may be loosened later.

### Redrive

`pnpm redrive <jobs|chunks> [--max N]` receives up to 10 messages at a time from `<queue>-dlq`, sends each to `<queue>`, and deletes it from the DLQ only after the send succeeded. It prints how many messages moved and the job ids they belong to, which is how a stuck job is identified. A crash between send and delete duplicates a message and never loses one.

**Manual move instead of `StartMessageMoveTask`.** ElasticMQ 1.7.1 does accept `StartMessageMoveTask` (checked: it moved a message from `chunks-dlq` to `chunks`), and on real AWS it is the managed option. The CLI still does the move itself because the task API has no cap on the number of messages (only a rate), is asynchronous (a task to poll), and returns nothing about what moved, while the operator needs a bounded move and the affected job ids. The same code runs against AWS and the emulator. Where those needs do not apply, `StartMessageMoveTask` is the better choice.

**Why it is safe: at-least-once plus idempotency.** A redriven message is a new message, with a fresh receive count, and may be processed more than once; that is already the contract of every consumer here ([ADR 6](0006-splitter-inside-the-worker.md), [ADR 7](0007-reconciliation-rules.md)):

- A `chunks` message inserts rows keyed by `(job, line)` with `ON CONFLICT DO NOTHING`, and the counters grow only by rows actually inserted, so a batch that was in fact stored adds nothing.
- A `jobs` message for a job that is not `queued` or `splitting` does nothing. A job left in `splitting` by a crashed splitter is split again; this needed no code change, because the splitter's conditional `UPDATE` already accepts `splitting`, and the repeated batches are absorbed as above. A `reconcile` message for a reconciled job is a no-op, and one for a job found in `matching` recomputes.

The test for this injects a failing batch handler into `runWorker` (an optional `ingest` dependency that defaults to the real one), so production code has no test-only branch. One sales batch fails on every receive and lands in `chunks-dlq`, the job stays `processing`; the fault is removed, redrive runs, and the job reaches `reconciled` with the divergences and pending totals of the generator's answer key. The test sets a 1 second visibility timeout so the three receives take seconds.

## Alternatives considered

- **Load all rows and build the CSV string:** simplest, but memory grows with the job and the whole response waits for the last row.
- **A database cursor held for the download:** one query, but it keeps a transaction (and a pooled connection) open for as long as the client is slow.
- **A CSV library:** quoting and the injection guard are about twenty lines; not worth a dependency.
- **Comma separator and dot decimals:** what international tools expect, but it would make the report disagree with the input files and with what Brazilian spreadsheets open correctly.
- **Redrive through the console or `StartMessageMoveTask` only:** see above. A longer retention or a larger `maxReceiveCount` would hide failures instead of surfacing them.
- **Automatic redrive:** retries a persistent fault forever. A person decides when the cause is fixed.

## Consequences

- A download is one request per report and can be repeated freely; there is no stored file to clean up.
- `;` and a decimal comma open directly in Brazilian spreadsheet locales; other locales need to set the separator on import.
- A poison message returns to the DLQ after three more receives. Redrive does not fix its cause; it only makes the retry possible.
- Jobs stuck because of a dead-lettered message are found by the redrive output (job ids), or by looking for jobs in `processing` for a long time. There is no monitoring or alert, on purpose.
- Redrive does not preserve message attributes (the queues use none) and does not stop at a queue depth; `--max` is the only brake.
