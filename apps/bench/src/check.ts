// Pure helpers of the benchmark: phase times of a job and its comparison with the answer key.

// The parts of the generator's expected.json the benchmark checks.
export interface Expected {
  cutoffDate: string | null;
  pending: { count: number; cents: number };
  counts: Record<string, number>;
  divergences: unknown[];
  invalidRows: unknown[];
}

// The parts of GET /jobs/:id the benchmark reads.
export interface JobView {
  status: string;
  queuedAt: string | null;
  ingestedAt: string | null;
  reconciledAt: string | null;
  processed: { invalid: { sales: number; bank: number } };
  summary: {
    cutoffDate: string | null;
    pending: { count: number; cents: number };
    discrepancies: Record<string, { count: number }>;
  } | null;
}

const TYPES = [
  'missing_credit',
  'amount_mismatch',
  'fee_above_contract',
  'duplicate_credit',
  'unexpected_credit',
];

// Everything that differs from the answer key, one line each; empty when the job is right.
// The generator plants no unexpected credits, so the key has no count for them.
export function mismatches(job: JobView, expected: Expected): string[] {
  if (job.status !== 'reconciled' || !job.summary)
    return [`status: ${job.status}, expected reconciled`];
  const s = job.summary;
  const out: string[] = [];
  if (s.cutoffDate !== expected.cutoffDate)
    out.push(`cutoffDate: ${s.cutoffDate}, expected ${expected.cutoffDate}`);
  if (
    s.pending.count !== expected.pending.count ||
    s.pending.cents !== expected.pending.cents
  )
    out.push(
      `pending: ${s.pending.count} / ${s.pending.cents} cents, expected ${expected.pending.count} / ${expected.pending.cents} cents`,
    );
  for (const t of TYPES) {
    const got = s.discrepancies[t]?.count ?? 0;
    const want = expected.counts[t] ?? 0;
    if (got !== want) out.push(`${t}: ${got}, expected ${want}`);
  }
  const invalid = job.processed.invalid.sales + job.processed.invalid.bank;
  if (invalid !== expected.invalidRows.length)
    out.push(
      `invalid rows: ${invalid}, expected ${expected.invalidRows.length}`,
    );
  return out;
}

const ms = (iso: string | null) => (iso ? Date.parse(iso) : Number.NaN);

// From start (queued) to ingested covers the split and every batch; the rest is matching.
export function phases(job: JobView) {
  const [q, i, r] = [job.queuedAt, job.ingestedAt, job.reconciledAt].map(ms);
  return {
    totalMs: (r as number) - (q as number),
    ingestMs: (i as number) - (q as number),
    matchMs: (r as number) - (i as number),
  };
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2
    ? (s[mid] as number)
    : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}
