# 2. Money as integer cents

- Status: accepted
- Date: 2026-12-17

## Context

The whole product is about comparing amounts, and a match depends on exact equality: the net value in the acquirer file against the credit in the bank statement, and `net = gross - fee` on every row. The input is text with a decimal comma (`1234,56`), up to 100 thousand rows per file. A one-cent error from representation would create false divergences or hide real ones.

## Decision

Every amount is an integer number of cents, stored in a JavaScript `number`. A `number` holds integers exactly up to 2^53 - 1 (about 9e15 cents, 9e13 currency units), far above any card sale or account balance, and the parser rejects anything larger.

`"1234,56"` is parsed by splitting the string (`1234` and `56`), never through a float. The parser accepts only exactly two decimals, with no thousands separator and no sign. Output uses the inverse formatter. Fees are computed in integer arithmetic from basis points, rounding half up to the cent.

## Alternatives considered

- **Float (`number` with decimals):** `0.1 + 0.2 !== 0.3`. Equality of amounts, the core operation here, becomes unreliable. Rejected.
- **A decimal library (decimal.js, big.js):** exact and flexible, but it adds a dependency and allocates an object per amount, which is slow and heavy at 100k rows per file. We need only addition, subtraction and one rounding step.
- **`bigint` cents:** exact with no practical limit, but it does not mix with `number`, does not serialize to JSON, and brings no benefit under the 9e15 limit.
- **Postgres `numeric` as the only representation:** correct at rest, but the application code would still need an exact type. Cents map to `bigint`/`integer` columns without conversion.

## Consequences

- Equality and sums are exact and fast; amounts compare with `===`.
- Values must be converted at the edges only: parsing input and formatting output.
- The limit is real: a value above 2^53 - 1 cents is rejected as invalid input, not silently rounded.
- Only the currency's two decimals are supported. Another currency exponent would need a change.
