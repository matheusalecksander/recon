import type { Contract } from '@recon/core/domain';
import { z } from 'zod';
import type { Db } from '../infra/db.ts';

// Columns as Postgres returns them: timestamptz as Date, integer as number, jsonb parsed.
export interface JobRow {
  id: string;
  owner_id: string;
  status: string;
  contract: Contract;
  // Nullable in the schema, but always set by create().
  sales_key: string;
  bank_key: string;
  created_at: Date;
  queued_at: Date | null;
  ingested_at: Date | null;
  reconciled_at: Date | null;
  summary: unknown;
  failure_reason: string | null;
  total_sales: number | null;
  total_bank: number | null;
  processed_sales: number;
  processed_bank: number;
  invalid_sales: number;
  invalid_bank: number;
}

export async function create(
  db: Db,
  job: {
    id: string;
    ownerId: string | undefined;
    contract: Contract;
    salesKey: string;
    bankKey: string;
  },
) {
  await db.query(
    `INSERT INTO jobs (id, owner_id, status, contract, sales_key, bank_key)
       VALUES ($1, $2, 'awaiting_upload', $3, $4, $5)`,
    [job.id, job.ownerId, job.contract, job.salesKey, job.bankKey],
  );
}

// Another user's job is a 404, never a 403, so ids do not leak.
export async function findOwned(
  db: Db,
  id: string,
  ownerId: string,
): Promise<JobRow | undefined> {
  if (!z.uuid().safeParse(id).success) return undefined;
  const { rows } = await db.query<JobRow>(
    'SELECT * FROM jobs WHERE id = $1 AND owner_id = $2',
    [id, ownerId],
  );
  return rows[0];
}

export async function listByOwner(
  db: Db,
  ownerId: string | undefined,
  limit: number,
) {
  const { rows } = await db.query<JobRow>(
    'SELECT * FROM jobs WHERE owner_id = $1 ORDER BY created_at DESC, id LIMIT $2',
    [ownerId, limit],
  );
  return rows;
}

// Conditional awaiting_upload -> queued; undefined when another start got there first.
export async function markQueued(
  db: Db,
  id: string,
): Promise<JobRow | undefined> {
  const { rows } = await db.query<JobRow>(
    `UPDATE jobs SET status = 'queued', queued_at = now()
           WHERE id = $1 AND status = 'awaiting_upload' RETURNING *`,
    [id],
  );
  return rows[0];
}
