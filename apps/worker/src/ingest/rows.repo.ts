import type { BankRow, SaleRow } from '@recon/core/domain';
import type { Db } from '../infra/db.ts';

// Rows are keyed by (job_id, line): a redelivered batch inserts nothing. Each function returns
// how many rows it really inserted.

export async function insertSales(
  db: Db,
  jobId: string,
  rows: { line: number; value: SaleRow }[],
) {
  const v = rows.map((r) => r.value);
  const res = await db.query(
    `INSERT INTO sales (job_id, line, sale_date, nsu, authorization_code, brand, modality,
       gross_cents, fee_cents, net_cents, installment, installments, expected_payment_date, merchant_cnpj)
     SELECT $1::uuid, * FROM unnest($2::int[], $3::date[], $4::text[], $5::text[], $6::text[], $7::text[],
       $8::bigint[], $9::bigint[], $10::bigint[], $11::int[], $12::int[], $13::date[], $14::text[])
     ON CONFLICT DO NOTHING`,
    [
      jobId,
      rows.map((r) => r.line),
      v.map((x) => x.saleDate),
      v.map((x) => x.nsu),
      v.map((x) => x.authorization),
      v.map((x) => x.brand),
      v.map((x) => x.modality),
      v.map((x) => x.grossCents),
      v.map((x) => x.feeCents),
      v.map((x) => x.netCents),
      v.map((x) => x.installment),
      v.map((x) => x.installments),
      v.map((x) => x.expectedPaymentDate),
      v.map((x) => x.merchantCnpj),
    ],
  );
  return res.rowCount ?? 0;
}

export async function insertBankCredits(
  db: Db,
  jobId: string,
  rows: { line: number; value: BankRow }[],
) {
  const v = rows.map((r) => r.value);
  const res = await db.query(
    `INSERT INTO bank_credits (job_id, line, date, description, nsu, installment, amount_cents, balance_cents)
     SELECT $1::uuid, * FROM unnest($2::int[], $3::date[], $4::text[], $5::text[], $6::int[], $7::bigint[], $8::bigint[])
     ON CONFLICT DO NOTHING`,
    [
      jobId,
      rows.map((r) => r.line),
      v.map((x) => x.date),
      v.map((x) => x.description),
      v.map((x) => x.nsu),
      v.map((x) => x.installment),
      v.map((x) => x.amountCents),
      v.map((x) => x.balanceCents),
    ],
  );
  return res.rowCount ?? 0;
}

export async function insertRowErrors(
  db: Db,
  jobId: string,
  file: 'sales' | 'bank',
  rows: { line: number; errors: string[]; raw: string }[],
) {
  const res = await db.query(
    `INSERT INTO row_errors (job_id, file, line, reason, raw)
     SELECT $1::uuid, $2::text, * FROM unnest($3::int[], $4::text[], $5::text[])
     ON CONFLICT DO NOTHING`,
    [
      jobId,
      file,
      rows.map((b) => b.line),
      rows.map((b) => b.errors.join('; ')),
      rows.map((b) => b.raw),
    ],
  );
  return res.rowCount ?? 0;
}
