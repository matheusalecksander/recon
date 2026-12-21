import type pg from 'pg';
import * as jobsRepo from '../infra/jobs.repo.ts';
import * as metrics from '../infra/metrics.ts';
import * as reconcileRepo from './reconcile.repo.ts';

export const DISCREPANCY_TYPES = [
  'missing_credit',
  'amount_mismatch',
  'fee_above_contract',
  'duplicate_credit',
  'unexpected_credit',
] as const;

export class NotReadyError extends Error {}

// Handles one `{ jobId, step: 'reconcile' }` message. Everything runs in one transaction, so the
// job is either ingested (untouched) or reconciled. A redelivery in `matching` (a state only a
// crashed older run could leave) deletes and recomputes; one in `reconciled` is a no-op.
export async function reconcileJob(pool: pg.Pool, jobId: string) {
  await reconcileRepo.analyze(pool);
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    // The message is published before the ingestion transaction commits (see ADR 7). An UPDATE
    // does not wait for a row whose committed version fails its WHERE, so take the lock first:
    // this waits for that commit and then sees `ingested`.
    await jobsRepo.lock(db, jobId);
    const job = await jobsRepo.markMatching(db, jobId);
    if (!job) {
      const status = await jobsRepo.findStatus(db, jobId);
      await db.query('ROLLBACK');
      if (!status) throw new Error(`job ${jobId} does not exist`);
      // The ingestion transaction rolled back after publishing: retry later.
      if (['queued', 'splitting', 'processing'].includes(status))
        throw new NotReadyError(`job ${jobId} is ${status}`);
      return; // reconciled already, or failed: nothing to do
    }
    await reconcileRepo.deleteDiscrepancies(db, jobId);
    await reconcileRepo.insertDiscrepancies(db, jobId, job.contract);

    const byType: Record<string, { count: number; cents: number }> =
      Object.fromEntries(
        DISCREPANCY_TYPES.map((t) => [t, { count: 0, cents: 0 }]),
      );
    for (const r of await reconcileRepo.tallyByType(db, jobId))
      byType[r.type] = { count: Number(r.n), cents: Number(r.cents) };
    const pending = await reconcileRepo.tallyPending(db, jobId);
    const cutoff = await reconcileRepo.cutoffDate(db, jobId);
    const cov = await reconcileRepo.coverage(db, jobId);
    const pendingCount = Number(pending.n);
    const salesBad = Number(cov.sales_bad);
    const bankBad = Number(cov.bank_bad);
    const byBrand = Object.fromEntries(
      (await reconcileRepo.tallyByBrand(db, jobId)).map((r) => [
        r.brand,
        { count: Number(r.n), cents: Number(r.cents) },
      ]),
    );
    const byDueDate = (await reconcileRepo.tallyByDueDate(db, jobId)).map(
      (r) => ({ date: r.date, count: Number(r.n), cents: Number(r.cents) }),
    );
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
    const done = await jobsRepo.markReconciled(db, jobId, summary);
    await db.query('COMMIT');
    if (done) metrics.recordReconciled(done);
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    db.release();
  }
}
