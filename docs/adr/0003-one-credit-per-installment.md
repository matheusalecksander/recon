# 3. One bank credit per installment

- Status: accepted
- Date: 2026-12-17

## Context

Banks show card settlements in different ways. Many aggregate them: a single daily credit per brand and modality, with a text like `CRED VISA CREDITO`, covering dozens of sales. Matching that against the acquirer file needs a grouped comparison (sum of the net values due on that day) and cannot point to the sale that is wrong.

Some acquirer or bank exports, on the other hand, give one line per settled installment with a reference to the transaction.

## Decision

In this version the bank statement has one credit per settled installment, and the `document` column is `<nsu>-<installment>` (for example `004512-2`). It is the join key with the acquirer file, which also has one row per installment (`nsu` and `installment`).

Daily aggregation by brand is out of scope for this version.

## Alternatives considered

- **Daily credit per brand:** closer to what many banks show, but it needs group matching (a subset-sum style problem when installments settle on different days) and the result says "something in this group is off", not which sale. Deferred.
- **One credit per sale (all installments together):** does not reflect how installments settle in different months.

## Consequences

- Matching is an exact key lookup on `(nsu, installment)`, then a comparison of amounts and dates. It is simple, fast and explains each divergence by sale.
- Divergences map to clear types: missing credit, amount mismatch, duplicated credit, fee above contract.
- The statements of banks that aggregate cannot be reconciled as they are. Supporting them later means a new matching stage that groups the acquirer rows by day, brand and modality before comparing totals; the parsers and the money model stay the same.
- The sample data is a simplification and must say so wherever it is presented.
