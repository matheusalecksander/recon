import {
  type BankRow,
  parseBankRow,
  parseSaleRow,
  type SaleRow,
} from '@recon/core/domain';
import type pg from 'pg';
import { z } from 'zod';

export const chunkSchema = z.object({
  jobId: z.uuid(),
  file: z.enum(['sales', 'bank']),
  firstLine: z.number().int().min(2),
  lines: z.array(z.string()).min(1),
});
export type Chunk = z.infer<typeof chunkSchema>;

// Publishes the reconcile step. Called inside the transaction that marks the job ingested.
export type OnIngested = (jobId: string) => Promise<void>;

// Moves a processing job to ingested once every line of both files is stored or rejected.
// The status condition makes it safe for concurrent callers: only one UPDATE matches, and only
// that caller publishes. The publish happens before COMMIT (see ADR 7): if it fails, the
// transaction rolls back and the job is not ingested; a crash after it can duplicate the message.
export async function completeIfDone(
  db: pg.PoolClient,
  id: string,
  onIngested: OnIngested,
) {
  const res = await db.query(
    `UPDATE jobs SET status = 'ingested', ingested_at = now()
     WHERE id = $1 AND status = 'processing'
       AND processed_sales + invalid_sales = total_sales
       AND processed_bank + invalid_bank = total_bank`,
    [id],
  );
  if (res.rowCount) await onIngested(id);
}

// For callers outside a transaction (the splitter).
export async function completeJob(
  pool: pg.Pool,
  id: string,
  onIngested: OnIngested,
) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await completeIfDone(db, id, onIngested);
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  } finally {
    db.release();
  }
}

// One transaction per batch. Rows are keyed by (job_id, line), so a redelivered batch inserts
// nothing, and the counters only grow by the rows this call really inserted.
export async function ingestChunk(
  pool: pg.Pool,
  chunk: Chunk,
  onIngested: OnIngested,
) {
  const { jobId, file, firstLine, lines } = chunk;
  const ok: { line: number; value: SaleRow | BankRow }[] = [];
  const bad: { line: number; errors: string[]; raw: string }[] = [];
  lines.forEach((raw, i) => {
    const line = firstLine + i;
    const fields = raw.split(';');
    const r =
      file === 'sales'
        ? parseSaleRow(fields, line)
        : parseBankRow(fields, line);
    if (r.ok) ok.push({ line, value: r.value });
    else bad.push({ line, errors: r.errors, raw });
  });

  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    let inserted = 0;
    if (ok.length > 0) inserted = await insertValid(db, jobId, file, ok);
    let rejected = 0;
    if (bad.length > 0) {
      const res = await db.query(
        `INSERT INTO row_errors (job_id, file, line, reason, raw)
         SELECT $1::uuid, $2::text, * FROM unnest($3::int[], $4::text[], $5::text[])
         ON CONFLICT DO NOTHING`,
        [
          jobId,
          file,
          bad.map((b) => b.line),
          bad.map((b) => b.errors.join('; ')),
          bad.map((b) => b.raw),
        ],
      );
      rejected = res.rowCount ?? 0;
    }
    await db.query(
      file === 'sales'
        ? 'UPDATE jobs SET processed_sales = processed_sales + $2, invalid_sales = invalid_sales + $3 WHERE id = $1'
        : 'UPDATE jobs SET processed_bank = processed_bank + $2, invalid_bank = invalid_bank + $3 WHERE id = $1',
      [jobId, inserted, rejected],
    );
    await completeIfDone(db, jobId, onIngested);
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  } finally {
    db.release();
  }
}

async function insertValid(
  db: pg.PoolClient,
  jobId: string,
  file: 'sales' | 'bank',
  rows: { line: number; value: SaleRow | BankRow }[],
) {
  const lines = rows.map((r) => r.line);
  if (file === 'sales') {
    const v = rows.map((r) => r.value as SaleRow);
    const res = await db.query(
      `INSERT INTO sales (job_id, line, sale_date, nsu, authorization_code, brand, modality,
         gross_cents, fee_cents, net_cents, installment, installments, expected_payment_date, merchant_cnpj)
       SELECT $1::uuid, * FROM unnest($2::int[], $3::date[], $4::text[], $5::text[], $6::text[], $7::text[],
         $8::bigint[], $9::bigint[], $10::bigint[], $11::int[], $12::int[], $13::date[], $14::text[])
       ON CONFLICT DO NOTHING`,
      [
        jobId,
        lines,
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
  const v = rows.map((r) => r.value as BankRow);
  const res = await db.query(
    `INSERT INTO bank_credits (job_id, line, date, description, nsu, installment, amount_cents, balance_cents)
     SELECT $1::uuid, * FROM unnest($2::int[], $3::date[], $4::text[], $5::text[], $6::int[], $7::bigint[], $8::bigint[])
     ON CONFLICT DO NOTHING`,
    [
      jobId,
      lines,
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
