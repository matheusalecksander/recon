import type { Db } from '../infra/db.ts';

// Columns as Postgres returns them: bigint (id, cents) arrives as a string.
export interface DiscrepancyRow {
  id: string;
  job_id: string;
  type: string;
  nsu: string;
  installment: number;
  sales_line: number | null;
  bank_line: number | null;
  expected_cents: string | null;
  actual_cents: string | null;
  sale_date: string | null;
  brand: string | null;
  modality: string | null;
  expected_payment_date: string | null;
}

export async function page(
  db: Db,
  jobId: string,
  filter: {
    type?: string;
    nsu?: string;
    cursor?: string;
    limit: number;
  },
) {
  const { rows } = await db.query<DiscrepancyRow>(
    `SELECT d.*, to_char(s.sale_date, 'YYYY-MM-DD') AS sale_date, s.brand, s.modality,
                to_char(s.expected_payment_date, 'YYYY-MM-DD') AS expected_payment_date
         FROM discrepancies d
         LEFT JOIN sales s ON s.job_id = d.job_id AND s.line = d.sales_line
         WHERE d.job_id = $1 AND ($2::text IS NULL OR d.type = $2)
           AND ($3::text IS NULL OR d.nsu = $3) AND ($4::bigint IS NULL OR d.id > $4)
         ORDER BY d.id LIMIT $5`,
    [
      jobId,
      filter.type ?? null,
      filter.nsu ?? null,
      filter.cursor ?? null,
      filter.limit + 1,
    ],
  );
  return rows;
}
