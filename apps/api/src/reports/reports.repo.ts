import type { Db } from '../infra/db.ts';
import type { DiscrepancyCsvRow } from './csv.ts';

// One keyset page of the export, ordered by id; `cursor` is the last id already read.
export async function discrepancyPage(
  db: Db,
  jobId: string,
  type: string | null,
  cursor: string | null,
  limit: number,
) {
  const { rows } = await db.query<DiscrepancyCsvRow & { id: string }>(
    `SELECT d.id, d.type, d.nsu, d.installment, d.sales_line, d.bank_line,
                  d.expected_cents, d.actual_cents,
                  to_char(s.sale_date, 'YYYY-MM-DD') AS sale_date, s.brand, s.modality,
                  to_char(s.expected_payment_date, 'YYYY-MM-DD') AS expected_payment_date
           FROM discrepancies d
           LEFT JOIN sales s ON s.job_id = d.job_id AND s.line = d.sales_line
           WHERE d.job_id = $1 AND ($2::text IS NULL OR d.type = $2)
             AND ($3::bigint IS NULL OR d.id > $3)
           ORDER BY d.id LIMIT $4`,
    [jobId, type, cursor, limit],
  );
  return rows;
}
