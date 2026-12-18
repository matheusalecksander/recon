import type pg from 'pg';

export const DISCREPANCY_TYPES = [
  'missing_credit',
  'amount_mismatch',
  'fee_above_contract',
  'duplicate_credit',
  'unexpected_credit',
] as const;

// The first credit (lowest line) of each (nsu, installment) is the payment; the rest are duplicates.
// The fee test repeats `expectedFeeCents` + `FEE_TOLERANCE_CENTS` from the core with bigint
// arithmetic; a test compares both at the edges. Contract bps come from the job row.
const INSERT_DISCREPANCIES = `
WITH cut AS (SELECT max(date) AS d FROM bank_credits WHERE job_id = $1),
paid AS (
  SELECT DISTINCT ON (nsu, installment) nsu, installment, line, amount_cents
  FROM bank_credits WHERE job_id = $1 ORDER BY nsu, installment, line
)
INSERT INTO discrepancies (job_id, type, nsu, installment, sales_line, bank_line, expected_cents, actual_cents)
SELECT $1::uuid, 'missing_credit', s.nsu, s.installment, s.line, NULL, s.net_cents, NULL
  FROM sales s
  WHERE s.job_id = $1 AND s.expected_payment_date <= (SELECT d FROM cut)
    AND NOT EXISTS (SELECT 1 FROM bank_credits c
      WHERE c.job_id = $1 AND c.nsu = s.nsu AND c.installment = s.installment)
UNION ALL
SELECT $1::uuid, 'amount_mismatch', s.nsu, s.installment, s.line, p.line, s.net_cents, p.amount_cents
  FROM sales s JOIN paid p ON p.nsu = s.nsu AND p.installment = s.installment
  WHERE s.job_id = $1 AND p.amount_cents <> s.net_cents
UNION ALL
SELECT $1::uuid, 'fee_above_contract', s.nsu, s.installment, s.line, NULL, f.expected, s.fee_cents
  FROM sales s
  CROSS JOIN LATERAL (
    SELECT (s.gross_cents * ($2::jsonb -> s.brand ->> s.modality)::bigint + 5000) / 10000 AS expected
  ) f
  WHERE s.job_id = $1 AND s.fee_cents > f.expected + 1
UNION ALL
SELECT $1::uuid, 'duplicate_credit', s.nsu, s.installment, s.line, c.line, s.net_cents, c.amount_cents
  FROM sales s
  JOIN paid p ON p.nsu = s.nsu AND p.installment = s.installment
  JOIN bank_credits c ON c.job_id = $1 AND c.nsu = s.nsu AND c.installment = s.installment AND c.line <> p.line
  WHERE s.job_id = $1
UNION ALL
SELECT $1::uuid, 'unexpected_credit', c.nsu, c.installment, NULL, c.line, NULL, c.amount_cents
  FROM bank_credits c
  WHERE c.job_id = $1
    AND NOT EXISTS (SELECT 1 FROM sales s
      WHERE s.job_id = $1 AND s.nsu = c.nsu AND s.installment = c.installment)`;

// "cents" is the value at stake of each type: the amount owed (missing), the absolute difference
// (mismatch), the excess fee, or the credited amount (duplicate, unexpected).
const CENTS = `sum(CASE d.type
    WHEN 'missing_credit' THEN d.expected_cents
    WHEN 'amount_mismatch' THEN abs(d.actual_cents - d.expected_cents)
    WHEN 'fee_above_contract' THEN d.actual_cents - d.expected_cents
    ELSE d.actual_cents END)`;
const SUMMARIZE = `
SELECT d.type, count(*) AS n, ${CENTS} AS cents
FROM discrepancies d WHERE d.job_id = $1 GROUP BY d.type`;

// A discrepancy without a sales line (unexpected credit) has no brand.
const BY_BRAND = `
SELECT COALESCE(s.brand, 'unknown') AS brand, count(*) AS n, ${CENTS} AS cents
FROM discrepancies d
LEFT JOIN sales s ON s.job_id = d.job_id AND s.line = d.sales_line
WHERE d.job_id = $1 GROUP BY 1`;

const BY_DUE_DATE = `
SELECT to_char(COALESCE(s.expected_payment_date, c.date), 'YYYY-MM-DD') AS date,
       count(*) AS n, ${CENTS} AS cents
FROM discrepancies d
LEFT JOIN sales s ON s.job_id = d.job_id AND s.line = d.sales_line
LEFT JOIN bank_credits c ON c.job_id = d.job_id AND c.line = d.bank_line
WHERE d.job_id = $1 GROUP BY 1 ORDER BY 1`;

// Not a discrepancy: no credit yet, and the payment is not due by the statement's last date.
const IS_PENDING = `
  NOT EXISTS (SELECT 1 FROM bank_credits c
    WHERE c.job_id = $1 AND c.nsu = s.nsu AND c.installment = s.installment)
  AND s.expected_payment_date > COALESCE((SELECT max(date) FROM bank_credits WHERE job_id = $1), '-infinity')`;
const PENDING = `
SELECT count(*) AS n, COALESCE(sum(s.net_cents), 0) AS cents
FROM sales s WHERE s.job_id = $1 AND ${IS_PENDING}`;

// Distinct lines on each side that appear in a discrepancy (a pending sale with an excess fee
// counts as pending only, so matched + pending + mismatched adds up), plus the table sizes and the period.
const COVERAGE = `
SELECT (SELECT count(*) FROM sales WHERE job_id = $1) AS sales_total,
  (SELECT count(DISTINCT d.sales_line) FROM discrepancies d
    JOIN sales s ON s.job_id = d.job_id AND s.line = d.sales_line
    WHERE d.job_id = $1 AND d.type IN ('missing_credit', 'amount_mismatch', 'fee_above_contract')
      AND NOT (${IS_PENDING})) AS sales_bad,
  (SELECT count(*) FROM bank_credits WHERE job_id = $1) AS bank_total,
  (SELECT count(DISTINCT bank_line) FROM discrepancies
    WHERE job_id = $1 AND type IN ('duplicate_credit', 'unexpected_credit')) AS bank_bad,
  (SELECT to_char(min(sale_date), 'YYYY-MM-DD') FROM sales WHERE job_id = $1) AS from_date,
  (SELECT to_char(max(sale_date), 'YYYY-MM-DD') FROM sales WHERE job_id = $1) AS to_date`;

export class NotReadyError extends Error {}

// Handles one `{ jobId, step: 'reconcile' }` message. Everything runs in one transaction, so the
// job is either ingested (untouched) or reconciled. A redelivery in `matching` (a state only a
// crashed older run could leave) deletes and recomputes; one in `reconciled` is a no-op.
export async function reconcileJob(pool: pg.Pool, jobId: string) {
  // A job's rows were bulk loaded seconds ago and autovacuum has not analyzed them yet; with
  // stale statistics the planner picks a plan that takes minutes at 100k rows. ANALYZE samples
  // a fixed number of rows, so it costs the same however large the tables are.
  await pool.query('ANALYZE sales');
  await pool.query('ANALYZE bank_credits');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    // The message is published before the ingestion transaction commits (see ADR 7). An UPDATE
    // does not wait for a row whose committed version fails its WHERE, so take the lock first:
    // this waits for that commit and then sees `ingested`.
    await db.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [jobId]);
    const { rows } = await db.query(
      `UPDATE jobs SET status = 'matching'
       WHERE id = $1 AND status IN ('ingested', 'matching') RETURNING contract`,
      [jobId],
    );
    if (!rows[0]) {
      const job = (
        await db.query('SELECT status FROM jobs WHERE id = $1', [jobId])
      ).rows[0];
      await db.query('ROLLBACK');
      if (!job) throw new Error(`job ${jobId} does not exist`);
      // The ingestion transaction rolled back after publishing: retry later.
      if (['queued', 'splitting', 'processing'].includes(job.status))
        throw new NotReadyError(`job ${jobId} is ${job.status}`);
      return; // reconciled already, or failed: nothing to do
    }
    await db.query('DELETE FROM discrepancies WHERE job_id = $1', [jobId]);
    await db.query(INSERT_DISCREPANCIES, [jobId, rows[0].contract]);

    const byType: Record<string, { count: number; cents: number }> =
      Object.fromEntries(
        DISCREPANCY_TYPES.map((t) => [t, { count: 0, cents: 0 }]),
      );
    for (const r of (await db.query(SUMMARIZE, [jobId])).rows)
      byType[r.type] = { count: Number(r.n), cents: Number(r.cents) };
    const pending = (await db.query(PENDING, [jobId])).rows[0];
    const cutoff = (
      await db.query(
        "SELECT to_char(max(date), 'YYYY-MM-DD') AS d FROM bank_credits WHERE job_id = $1",
        [jobId],
      )
    ).rows[0].d;
    const cov = (await db.query(COVERAGE, [jobId])).rows[0];
    const pendingCount = Number(pending.n);
    const salesBad = Number(cov.sales_bad);
    const bankBad = Number(cov.bank_bad);
    const byBrand = Object.fromEntries(
      (await db.query(BY_BRAND, [jobId])).rows.map((r) => [
        r.brand,
        { count: Number(r.n), cents: Number(r.cents) },
      ]),
    );
    const byDueDate = (await db.query(BY_DUE_DATE, [jobId])).rows.map((r) => ({
      date: r.date,
      count: Number(r.n),
      cents: Number(r.cents),
    }));
    const summary = {
      cutoffDate: cutoff,
      discrepancies: byType,
      pending: { count: pendingCount, cents: Number(pending.cents) },
      period: { from: cov.from_date, to: cov.to_date },
      sales: {
        total: Number(cov.sales_total),
        matched: Number(cov.sales_total) - pendingCount - salesBad,
        pending: pendingCount,
        mismatched: salesBad,
      },
      bank: {
        total: Number(cov.bank_total),
        matched: Number(cov.bank_total) - bankBad,
        mismatched: bankBad,
      },
      byBrand,
      byDueDate,
    };
    await db.query(
      `UPDATE jobs SET status = 'reconciled', reconciled_at = now(), summary = $2
       WHERE id = $1 AND status = 'matching'`,
      [jobId, summary],
    );
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    db.release();
  }
}
