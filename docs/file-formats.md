# File formats

Three input files. All text is UTF-8, with a header line.

Common rules for the CSV files (`sales.csv`, `bank.csv`):

- Separator `;`, line break `\n`. Fields never contain `;`, quotes or line breaks, so a line is split with a plain `split(';')`. There is no quoting or escaping; a file that needs it is out of scope.
- Dates are `YYYY-MM-DD` and must be real calendar dates (`2026-02-30` is rejected).
- Amounts use a decimal comma with exactly two decimals and no thousands separator: `1234,56`. They are parsed as integer cents (see [ADR 2](adr/0002-money-as-integer-cents.md)).
- Line numbers in error reports are 1-based and count the header, so the first data row is line 2.

## Acquirer sales: `sales.csv`

One row per installment of a sale.

| Column                  | Meaning                                                   |
| ----------------------- | --------------------------------------------------------- |
| `sale_date`             | Date of the sale                                          |
| `nsu`                   | Transaction number, 1 to 12 digits                        |
| `authorization`         | Authorization code, required                              |
| `brand`                 | `visa`, `mastercard`, `elo` or `amex`                     |
| `modality`              | `debit`, `credit` or `credit_installments`                |
| `gross_amount`          | Gross value of this installment                           |
| `fee_amount`            | Fee charged on this installment                           |
| `net_amount`            | Value the acquirer will pay (`gross_amount - fee_amount`) |
| `installment`           | Number of this installment                                |
| `installments`          | Total installments of the sale                            |
| `expected_payment_date` | Date the acquirer says it will pay                        |
| `merchant_cnpj`         | Merchant CNPJ, 14 digits, with or without mask            |

```csv
sale_date;nsu;authorization;brand;modality;gross_amount;fee_amount;net_amount;installment;installments;expected_payment_date;merchant_cnpj
2026-05-01;000001;257332;mastercard;credit;3102,42;80,35;3022,07;1;1;2026-05-31;11444777000161
2026-06-08;000002;771163;mastercard;credit_installments;31,03;0,96;30,07;1;3;2026-07-08;11222333000181
2026-06-08;000002;771163;mastercard;credit_installments;31,03;0,96;30,07;2;3;2026-08-07;11222333000181
```

Validation rules:

- All fields are required. Each row has exactly 12 fields.
- `brand` and `modality` must be one of the listed values.
- `merchant_cnpj` must have valid check digits (numeric format only); all-equal digits are rejected.
- `gross_amount > 0`, `net_amount > 0`, `fee_amount >= 0`.
- `net_amount = gross_amount - fee_amount`, exactly.
- `1 <= installment <= installments <= 12`.
- `debit` and `credit` have `installments = 1`; `credit_installments` has `installments >= 2`.
- `expected_payment_date >= sale_date`.

## Bank statement: `bank.csv`

One credit per settled installment (see [ADR 3](adr/0003-one-credit-per-installment.md)).

| Column        | Meaning                                       |
| ------------- | --------------------------------------------- |
| `date`        | Date of the credit                            |
| `description` | Bank text, required, e.g. `CRED VISA CREDITO` |
| `document`    | `<nsu>-<installment>`, e.g. `004512-2`        |
| `amount`      | Credited value                                |
| `balance`     | Account balance after this credit             |

```csv
date;description;document;amount;balance
2026-05-31;CRED MASTERCARD CREDITO;000001-1;3022,07;3022,07
2026-07-08;CRED MASTERCARD CREDITO;000002-1;30,07;3052,14
```

Validation rules:

- All fields are required. Each row has exactly 5 fields.
- `document` is digits, a dash, and an installment from 1 to 12.
- `amount > 0`; `balance` is a valid amount.

## Fee contract: `contract.json`

Fee in basis points (bps, integer; 100 bps = 1%) per brand and modality.

```json
{
  "visa": { "debit": 99, "credit": 249, "credit_installments": 299 },
  "mastercard": { "debit": 99, "credit": 259, "credit_installments": 309 }
}
```

The file must list all four brands, each with the three modalities. The expected fee of an installment is `gross_amount * bps / 10000`, rounded to the nearest cent. A row is above contract when its fee exceeds that by more than 1 cent (acquirers round each installment on their own).

## Sample data generator

`pnpm generate --sales 100000 --seed 42 --out data/` writes the three files above plus `expected.json`, the answer key: counts per type, planted divergences (`{ type, nsu, installment }`) and planted invalid rows (`{ file, line, reason }`). The same seed always produces the same bytes. Options: `--error-rate` (default `0.02`, share of rows with a planted divergence) and `--invalid-rate` (default `0.002`, share of invalid rows). `--sales` is the number of rows (installments) in `sales.csv`. Invalid rows get no bank credit.

The statement ends at 2026-09-28: installments due after that date get no credit and are pending, not divergences. The answer key therefore also has `cutoffDate` (the last date in `bank.csv`) and `pending` (`count` and net `cents` of the installments without credit due after it). A planted `missing_credit` due after the cutoff is only pending, and a planted `amount_mismatch` or `duplicate_credit` on an installment that is not credited yet is dropped, so `divergences` is exactly what reconciliation must report (there are no `unexpected_credit` in the sample data).
