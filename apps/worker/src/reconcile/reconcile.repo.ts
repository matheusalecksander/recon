import type { Contract } from '@recon/core/domain';
import type { Db } from '../infra/db.ts';

// Counts and sums come back as strings: Postgres bigint and numeric do not fit a JS number safely.
interface Tally {
  n: string;
  cents: string;
}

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

// Not a discrepancy: no credit yet, and the payment is not due by the statement's last date.
const IS_PENDING = `
  NOT EXISTS (SELECT 1 FROM bank_credits c
    WHERE c.job_id = $1 AND c.nsu = s.nsu AND c.installment = s.installment)
  AND s.expected_payment_date > COALESCE((SELECT max(date) FROM bank_credits WHERE job_id = $1), '-infinity')`;

// A job's rows were bulk loaded seconds ago and autovacuum has not analyzed them yet; with
// stale statistics the planner picks a plan that takes minutes at 100k rows. ANALYZE samples
// a fixed number of rows, so it costs the same however large the tables are.
export async function analyze(db: Db) {
  await db.query('ANALYZE sales');
  await db.query('ANALYZE bank_credits');
}

export async function deleteDiscrepancies(db: Db, jobId: string) {
  await db.query('DELETE FROM discrepancies WHERE job_id = $1', [jobId]);
}

// The matching itself (ADR 7): every discrepancy of the job, in one statement.
export async function insertDiscrepancies(
  db: Db,
  jobId: string,
  contract: Contract,
) {
  await db.query(INSERT_DISCREPANCIES, [jobId, contract]);
}

export async function tallyByType(db: Db, jobId: string) {
  const { rows } = await db.query<Tally & { type: string }>(
    `SELECT d.type, count(*) AS n, ${CENTS} AS cents
     FROM discrepancies d WHERE d.job_id = $1 GROUP BY d.type`,
    [jobId],
  );
  return rows;
}

// A discrepancy without a sales line (unexpected credit) has no brand.
export async function tallyByBrand(db: Db, jobId: string) {
  const { rows } = await db.query<Tally & { brand: string }>(
    `SELECT COALESCE(s.brand, 'unknown') AS brand, count(*) AS n, ${CENTS} AS cents
     FROM discrepancies d
     LEFT JOIN sales s ON s.job_id = d.job_id AND s.line = d.sales_line
     WHERE d.job_id = $1 GROUP BY 1`,
    [jobId],
  );
  return rows;
}

export async function tallyByDueDate(db: Db, jobId: string) {
  const { rows } = await db.query<Tally & { date: string }>(
    `SELECT to_char(COALESCE(s.expected_payment_date, c.date), 'YYYY-MM-DD') AS date,
            count(*) AS n, ${CENTS} AS cents
     FROM discrepancies d
     LEFT JOIN sales s ON s.job_id = d.job_id AND s.line = d.sales_line
     LEFT JOIN bank_credits c ON c.job_id = d.job_id AND c.line = d.bank_line
     WHERE d.job_id = $1 GROUP BY 1 ORDER BY 1`,
    [jobId],
  );
  return rows;
}

export async function tallyPending(db: Db, jobId: string) {
  const { rows } = await db.query<Tally>(
    `SELECT count(*) AS n, COALESCE(sum(s.net_cents), 0) AS cents
     FROM sales s WHERE s.job_id = $1 AND ${IS_PENDING}`,
    [jobId],
  );
  return rows[0] as Tally;
}

// The statement's last date; null when the job has no credits.
export async function cutoffDate(db: Db, jobId: string) {
  const { rows } = await db.query<{ d: string | null }>(
    "SELECT to_char(max(date), 'YYYY-MM-DD') AS d FROM bank_credits WHERE job_id = $1",
    [jobId],
  );
  return rows[0]?.d ?? null;
}

// Distinct lines on each side that appear in a discrepancy (a pending sale with an excess fee
// counts as pending only, so matched + pending + mismatched adds up), plus the table sizes and the period.
export async function coverage(db: Db, jobId: string) {
  const { rows } = await db.query<{
    sales_total: string;
    sales_bad: string;
    bank_total: string;
    bank_bad: string;
    from_date: string | null;
    to_date: string | null;
  }>(
    `SELECT (SELECT count(*) FROM sales WHERE job_id = $1) AS sales_total,
       (SELECT count(DISTINCT d.sales_line) FROM discrepancies d
         JOIN sales s ON s.job_id = d.job_id AND s.line = d.sales_line
         WHERE d.job_id = $1 AND d.type IN ('missing_credit', 'amount_mismatch', 'fee_above_contract')
           AND NOT (${IS_PENDING})) AS sales_bad,
       (SELECT count(*) FROM bank_credits WHERE job_id = $1) AS bank_total,
       (SELECT count(DISTINCT bank_line) FROM discrepancies
         WHERE job_id = $1 AND type IN ('duplicate_credit', 'unexpected_credit')) AS bank_bad,
       (SELECT to_char(min(sale_date), 'YYYY-MM-DD') FROM sales WHERE job_id = $1) AS from_date,
       (SELECT to_char(max(sale_date), 'YYYY-MM-DD') FROM sales WHERE job_id = $1) AS to_date`,
    [jobId],
  );
  return rows[0] as NonNullable<(typeof rows)[0]>;
}
