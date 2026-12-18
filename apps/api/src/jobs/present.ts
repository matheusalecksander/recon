import type { JobRow } from './jobs.repo.ts';

export const presentJob = (j: JobRow) => ({
  id: j.id,
  status: j.status,
  createdAt: j.created_at,
  queuedAt: j.queued_at,
  ingestedAt: j.ingested_at,
  reconciledAt: j.reconciled_at,
  contract: j.contract,
  summary: j.summary,
  failureReason: j.failure_reason,
  totals: { sales: j.total_sales, bank: j.total_bank },
  processed: {
    sales: j.processed_sales,
    bank: j.processed_bank,
    invalid: { sales: j.invalid_sales, bank: j.invalid_bank },
  },
});
