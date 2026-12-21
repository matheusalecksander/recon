// Queue depth as an OpenTelemetry gauge. A no-op without the SDK loaded (see telemetry.ts).
import {
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { context, metrics } from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';

const meter = metrics.getMeter('recon');

// Depth of each queue and of its dead-letter queue (`<name>-dlq`), read when metrics are exported.
// The API and every worker report it, so it is still known when all workers are down; they all
// report the same values, so dashboards take the max per queue, not the sum (ADR 13).
export function observeQueues(sqs: SQSClient, queues: string[]) {
  const queueNames = queues.flatMap((q) => [q, `${q}-dlq`]);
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
