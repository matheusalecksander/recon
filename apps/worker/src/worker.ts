import type { S3Client } from '@aws-sdk/client-s3';
import {
  DeleteMessageCommand,
  GetQueueUrlCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { loadConfig } from '@recon/core/infra';
import type pg from 'pg';
import type { Logger } from 'pino';
import { z } from 'zod';
import { chunkSchema, ingestChunk } from './ingest/ingest.ts';
import { reconcileJob } from './reconcile/reconcile.ts';
import { splitJob } from './split/splitter.ts';

// A message without `step` means split (the original format); `reconcile` runs the matching.
const jobMessageSchema = z.object({
  jobId: z.uuid(),
  step: z.literal('reconcile').optional(),
});

// Consumes the `jobs` queue (splitter) and the `chunks` queue (batches) in one process.
// Long-polls until `signal` aborts; the current long poll and the messages in flight are always
// finished first, so stopping takes up to `waitSeconds`.
// A message is deleted only after it was handled. Any error, including a malformed body,
// leaves it in the queue: it reappears after the visibility timeout and, after the queue's
// max receive count, SQS moves it to the dead-letter queue.
export async function runWorker(opts: {
  sqs: SQSClient;
  s3: S3Client;
  pool: pg.Pool;
  config: ReturnType<typeof loadConfig>;
  log: Logger;
  signal: AbortSignal;
  waitSeconds?: number;
  // Only for tests; unset keeps the queue's own default (60 s).
  visibilityTimeout?: number;
  // Batch handler; tests inject a failing one to exercise the dead-letter queue.
  ingest?: typeof ingestChunk;
}) {
  const {
    sqs,
    s3,
    pool,
    config,
    log,
    signal,
    waitSeconds = 10,
    ingest = ingestChunk,
  } = opts;

  let jobsUrl: string | undefined;
  const onIngested = async (jobId: string) => {
    jobsUrl ??= (
      await sqs.send(
        new GetQueueUrlCommand({ QueueName: config.SQS_JOBS_QUEUE }),
      )
    ).QueueUrl;
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: jobsUrl,
        MessageBody: JSON.stringify({ jobId, step: 'reconcile' }),
      }),
    );
  };

  const jobs = async (m: Message) => {
    const { jobId, step } = jobMessageSchema.parse(JSON.parse(m.Body ?? ''));
    if (step === 'reconcile') return reconcileJob(pool, jobId);
    await splitJob(
      {
        pool,
        s3,
        sqs,
        bucket: config.S3_BUCKET,
        chunksQueue: config.SQS_CHUNKS_QUEUE,
        onIngested,
      },
      jobId,
    );
  };
  const chunks = async (m: Message) =>
    ingest(pool, chunkSchema.parse(JSON.parse(m.Body ?? '')), onIngested);

  // Each queue gets its own loop, so a long split never starves batch processing.
  await Promise.all([
    poll(config.SQS_JOBS_QUEUE, jobs),
    poll(config.SQS_CHUNKS_QUEUE, chunks),
  ]);

  async function poll(
    queueName: string,
    handle: (m: Message) => Promise<void>,
  ) {
    const { QueueUrl } = await sqs.send(
      new GetQueueUrlCommand({ QueueName: queueName }),
    );
    while (!signal.aborted) {
      // Not aborted on shutdown: a long poll cut on the client stays open on the server and takes
      // the next message, which then waits out the whole visibility timeout. Letting it end costs
      // up to `waitSeconds` at shutdown, and whatever it returns is handled like any other batch.
      const { Messages = [] } = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl,
          // Never hold more messages than we can work on, or idle ones would time out.
          MaxNumberOfMessages: Math.min(10, config.WORKER_CONCURRENCY),
          WaitTimeSeconds: waitSeconds,
          VisibilityTimeout: opts.visibilityTimeout,
        }),
      );
      await Promise.all(
        Messages.map(async (m) => {
          try {
            await handle(m);
            await sqs.send(
              new DeleteMessageCommand({
                QueueUrl,
                ReceiptHandle: m.ReceiptHandle,
              }),
            );
          } catch (err) {
            log.error(
              {
                err,
                queue: queueName,
                messageId: m.MessageId,
                body: m.Body?.slice(0, 200),
              },
              'message failed, left for redelivery',
            );
          }
        }),
      );
    }
  }
}
