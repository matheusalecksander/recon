import {
  type BankRow,
  parseBankRow,
  parseSaleRow,
  type SaleRow,
} from '@recon/core/domain';
import type pg from 'pg';
import { z } from 'zod';
import type { Db } from '../infra/db.ts';
import * as jobsRepo from '../infra/jobs.repo.ts';
import * as metrics from '../infra/metrics.ts';
import * as rowsRepo from './rows.repo.ts';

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
  db: Db,
  id: string,
  onIngested: OnIngested,
) {
  if (await jobsRepo.markIngestedIfDone(db, id)) await onIngested(id);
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
    if (ok.length > 0)
      inserted =
        file === 'sales'
          ? await rowsRepo.insertSales(
              db,
              jobId,
              ok as { line: number; value: SaleRow }[],
            )
          : await rowsRepo.insertBankCredits(
              db,
              jobId,
              ok as { line: number; value: BankRow }[],
            );
    let rejected = 0;
    if (bad.length > 0)
      rejected = await rowsRepo.insertRowErrors(db, jobId, file, bad);
    await jobsRepo.addProgress(db, jobId, file, inserted, rejected);
    await completeIfDone(db, jobId, onIngested);
    await db.query('COMMIT');
    metrics.rows.add(inserted, { file, outcome: 'stored' });
    metrics.rows.add(rejected, { file, outcome: 'rejected' });
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  } finally {
    db.release();
  }
}
