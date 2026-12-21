# 7. Reconciliation rules and execution

- Status: accepted
- Date: 2026-12-17

## Context

Once a job is `ingested`, `sales` (acquirer installments) and `bank_credits` (one credit per installment, [ADR 3](0003-one-credit-per-installment.md)) are in PostgreSQL. The step that compares them must give the same answer however many times its message is delivered, and must stay fast at 100,000 rows per side.

## Decision

**Key and cutoff.** An acquirer installment `(nsu, installment)` is matched with the bank credit of the same `(nsu, installment)` (from the `document` column). The cutoff date is the latest date in the job's bank statement: the statement says nothing about days after it.

**Types.** One row in `discrepancies` per finding; an installment can have several.

| Type                 | Rule                                                                                                                                    | `expected_cents` / `actual_cents` |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `missing_credit`     | No credit and `expected_payment_date <= cutoff`                                                                                         | net / null                        |
| `amount_mismatch`    | A credit exists and `amount <> net`; zero tolerance                                                                                     | net / credit                      |
| `fee_above_contract` | `fee > expectedFee(gross, bps) + 1 cent`, with the same integer rounding as `expectedFeeCents` in the core; independent of the credit   | expected fee / fee                |
| `duplicate_credit`   | More than one credit for the key: the lowest line is the payment, each other credit is one finding                                      | net / that credit                 |
| `unexpected_credit`  | A credit whose key has no installment. Invalid sales rows are not ingested, so their credits (the sample data has none) would land here | null / credit                     |

**Pending is not a discrepancy.** An installment with no credit and `expected_payment_date > cutoff` is just not due yet in this statement. It is only counted, with the sum of its net cents ("to receive"), in the summary. With no credit at all there is no cutoff, so everything is pending.

**Summary.** Stored in `jobs.summary` when the job becomes `reconciled`: the cutoff date, and per type the count and cents at stake (owed amount for missing credits, absolute difference for mismatches, excess fee for fees above contract, credited amount for duplicate and unexpected credits), plus the pending count and cents. For the screens it also stores the sale period, matched/pending/mismatched line counts per side (a pending sale with an excess fee counts as pending only), and the same count and cents grouped by brand (`unknown` when there is no sale line) and by due date (the sale's expected payment date, else the credit date).

**Set-based SQL.** The whole comparison is one `INSERT ... SELECT` with joins and `NOT EXISTS`, in one transaction, instead of reading rows into Node: it takes about 0.25 s for 100,000 rows per side (0.13 s median in the [ADR 12](0012-benchmark-and-crash-test.md) benchmark) and moves no data over the network. The fee rule is written in SQL with bigint arithmetic, `(gross * bps + 5000) / 10000`, which equals `Math.floor` for positive values; a test compares it with `checkFee` at the rounding and tolerance edges. Migration 003 adds indexes on `(job_id, nsu, installment)` for both tables. The step runs `ANALYZE` on both tables first: right after the bulk load their statistics are stale and the planner chose a plan that did not finish in 30 seconds.

**Execution and idempotency.**

- When ingestion completes, the transaction that moves the job to `ingested` also publishes `{ jobId, step: 'reconcile' }` on the `jobs` queue, before `COMMIT`. If the publish fails, the job stays `processing` and the batch is redelivered. A crash between the publish and the `COMMIT` can leave a message for a job that is not ingested, or two messages; messages without `step` still mean "split".
- The consumer takes a row lock (`SELECT ... FOR UPDATE`) first, because a plain `UPDATE` skips a row whose committed version does not match its `WHERE` instead of waiting for the in-flight commit. Then a conditional `UPDATE` moves `ingested -> matching`. A job still `queued`, `splitting` or `processing` raises an error so the message comes back later; `reconciled` and `failed` jobs are acknowledged without work.
- Deleting the job's discrepancies, inserting them, writing the summary and moving to `reconciled` (with `reconciled_at`) happen in one transaction. A crash rolls everything back to `ingested`. A redelivery that finds `matching` (only an older, interrupted run could leave it) deletes and recomputes. A unique index on `(job_id, type, sales_line, bank_line)` is a second guard against duplicates.

## Alternatives considered

- **Row by row in Node:** simple to read, but 100k round trips or a full load into memory, and a crash would leave partial results.
- **Fee rule in Node:** reuses `checkFee` directly, but needs the installments streamed out of the database. SQL with the same integer arithmetic and an edge-case test is shorter and faster.
- **Publish after `COMMIT`:** the message can be lost on a crash and the job would stay `ingested` forever.

## Consequences

- Results are exact and repeatable; the sample data's answer key (`expected.json`) matches them one to one, including the pending count.
- Not covered: late payments (a credit dated after `expected_payment_date`) are not flagged. The statement dates are available, so it can be a new type or a field. Aggregated credits (one per day and brand) are out of scope, see ADR 3.
- If the acquirer file has two rows with the same `(nsu, installment)`, both are compared with the same credit; there is no rule for repeated installments yet.
- Findings are listed through `GET /jobs/:id/discrepancies` with cursor pagination.
