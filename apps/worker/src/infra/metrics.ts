// Business metrics of the worker (ADR 13). Without the OpenTelemetry SDK loaded every
// instrument is a no-op, so tests and plain runs pay nothing.
import { metrics } from '@opentelemetry/api';

const meter = metrics.getMeter('recon-worker');

// Added after each batch commits, so a redelivered batch adds nothing; its rate is rows per second.
export const rows = meter.createCounter('recon.rows', {
  description: 'Data rows stored or rejected, by file and outcome',
  unit: '{row}',
});

export const messages = meter.createCounter('recon.messages', {
  description: 'Queue messages handled, by queue and outcome',
  unit: '{message}',
});

export const jobs = meter.createCounter('recon.jobs', {
  description: 'Jobs that reached a final state, by status',
  unit: '{job}',
});

// Every series starts at zero when the worker starts. Otherwise a series appears already at 1 and
// Prometheus increase() misses that first step, which undercounts short-lived workers.
export function initCounters(queues: string[]) {
  for (const file of ['sales', 'bank'])
    for (const outcome of ['stored', 'rejected'])
      rows.add(0, { file, outcome });
  for (const queue of queues)
    for (const outcome of ['ok', 'failed']) messages.add(0, { queue, outcome });
  for (const status of ['reconciled', 'failed']) jobs.add(0, { status });
}

// From the job's own timestamps: ingest is start to ingested (split plus every batch).
export const jobDuration = meter.createHistogram('recon.job.duration', {
  description: 'Duration of each job stage: ingest, match and total',
  unit: 's',
  advice: {
    explicitBucketBoundaries: [0.25, 0.5, 1, 2, 4, 8, 15, 30, 60, 120, 300],
  },
});

// A job created outside the start route (tests) has no queued or ingested time: that stage is
// skipped. Recording runs after COMMIT, so it must never throw.
export function recordReconciled(t: {
  queued_at: Date | null;
  ingested_at: Date | null;
  reconciled_at: Date;
}) {
  const stage = (name: string, from: Date | null, to: Date | null) => {
    if (from && to)
      jobDuration.record((to.getTime() - from.getTime()) / 1000, {
        stage: name,
      });
  };
  stage('ingest', t.queued_at, t.ingested_at);
  stage('match', t.ingested_at, t.reconciled_at);
  stage('total', t.queued_at, t.reconciled_at);
  jobs.add(1, { status: 'reconciled' });
}
