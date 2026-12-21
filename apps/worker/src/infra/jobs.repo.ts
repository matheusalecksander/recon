import type { Contract } from '@recon/core/domain';
import type { Db } from './db.ts';

// Waits for any transaction holding the row. Producers publish before their COMMIT (ADRs 4 and 7),
// and a conditional UPDATE skips a row whose committed version fails its WHERE instead of waiting.
export async function lock(db: Db, id: string) {
  await db.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [id]);
}

export async function exists(db: Db, id: string) {
  const res = await db.query('SELECT 1 FROM jobs WHERE id = $1', [id]);
  return Boolean(res.rowCount);
}

export async function findStatus(
  db: Db,
  id: string,
): Promise<string | undefined> {
  const { rows } = await db.query<{ status: string }>(
    'SELECT status FROM jobs WHERE id = $1',
    [id],
  );
  return rows[0]?.status;
}

// queued -> splitting, or splitting again on a redelivery; undefined in any other state.
export async function markSplitting(db: Db, id: string) {
  const { rows } = await db.query<{ sales_key: string; bank_key: string }>(
    `UPDATE jobs SET status = 'splitting'
     WHERE id = $1 AND status IN ('queued', 'splitting') RETURNING sales_key, bank_key`,
    [id],
  );
  return rows[0];
}

export async function markProcessing(
  db: Db,
  id: string,
  totals: { sales: number; bank: number },
) {
  await db.query(
    `UPDATE jobs SET total_sales = $2, total_bank = $3, status = 'processing'
     WHERE id = $1 AND status = 'splitting'`,
    [id, totals.sales, totals.bank],
  );
}

export async function markFailed(db: Db, id: string, reason: string) {
  await db.query(
    `UPDATE jobs SET status = 'failed', failure_reason = $2
     WHERE id = $1 AND status = 'splitting'`,
    [id, reason],
  );
}

export async function addProgress(
  db: Db,
  id: string,
  file: 'sales' | 'bank',
  stored: number,
  rejected: number,
) {
  await db.query(
    file === 'sales'
      ? 'UPDATE jobs SET processed_sales = processed_sales + $2, invalid_sales = invalid_sales + $3 WHERE id = $1'
      : 'UPDATE jobs SET processed_bank = processed_bank + $2, invalid_bank = invalid_bank + $3 WHERE id = $1',
    [id, stored, rejected],
  );
}

// processing -> ingested once every line of both files is stored or rejected. True only for the
// one caller whose UPDATE matched.
export async function markIngestedIfDone(db: Db, id: string) {
  const res = await db.query(
    `UPDATE jobs SET status = 'ingested', ingested_at = now()
     WHERE id = $1 AND status = 'processing'
       AND processed_sales + invalid_sales = total_sales
       AND processed_bank + invalid_bank = total_bank`,
    [id],
  );
  return Boolean(res.rowCount);
}

// ingested -> matching, or matching again on a redelivery; undefined in any other state.
export async function markMatching(
  db: Db,
  id: string,
): Promise<{ contract: Contract } | undefined> {
  const { rows } = await db.query<{ contract: Contract }>(
    `UPDATE jobs SET status = 'matching'
     WHERE id = $1 AND status IN ('ingested', 'matching') RETURNING contract`,
    [id],
  );
  return rows[0];
}

// Returns the job's timestamps, for the stage durations; undefined if it was not matching.
export async function markReconciled(db: Db, id: string, summary: unknown) {
  const { rows } = await db.query<{
    queued_at: Date | null;
    ingested_at: Date | null;
    reconciled_at: Date;
  }>(
    `UPDATE jobs SET status = 'reconciled', reconciled_at = now(), summary = $2
     WHERE id = $1 AND status = 'matching'
     RETURNING queued_at, ingested_at, reconciled_at`,
    [id, summary],
  );
  return rows[0];
}
