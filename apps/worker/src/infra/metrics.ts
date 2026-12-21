// Business metrics of the worker (ADR 13). Without the OpenTelemetry SDK loaded every
// instrument is a no-op, so tests and plain runs pay nothing.
import {
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { context, metrics } from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';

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

// Depth of the queues and their dead-letter queues, read when metrics are exported. Every worker
// reports the same values, so dashboards take the max per queue, not the sum.
export function observeQueues(sqs: SQSClient, queueNames: string[]) {
  const urls = new Map<string, string | undefined>();
  meter
    .createObservableGauge('recon.queue.messages', {
      description: 'Messages in each queue: visible (waiting) or in flight',
      unit: '{message}',
    })
    .addCallback((result) =>
      // Reading the depth is not work worth a trace; keep its SQS calls out of Tempo.
      context.with(suppressTracing(context.active()), async () => {
        for (const queue of queueNames) {
          try {
            if (!urls.has(queue))
              urls.set(
                queue,
                (await sqs.send(new GetQueueUrlCommand({ QueueName: queue })))
                  .QueueUrl,
              );
            const { Attributes = {} } = await sqs.send(
              new GetQueueAttributesCommand({
                QueueUrl: urls.get(queue),
                AttributeNames: [
                  'ApproximateNumberOfMessages',
                  'ApproximateNumberOfMessagesNotVisible',
                ],
              }),
            );
            result.observe(Number(Attributes.ApproximateNumberOfMessages), {
              queue,
              state: 'visible',
            });
            result.observe(
              Number(Attributes.ApproximateNumberOfMessagesNotVisible),
              { queue, state: 'in_flight' },
            );
          } catch {} // the queue is unreachable: report nothing rather than a false zero
        }
      }),
    );
}
