import { GetQueueUrlCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import { createSqs, loadConfig } from '@recon/core';
import { pino } from 'pino';
import { expect, test } from 'vitest';
import { runWorker } from '../src/worker.ts';

test('worker consumes a message sent to the chunks queue', async () => {
  const { SQS_CHUNKS_QUEUE: queueName } = loadConfig();
  const sqs = createSqs();
  const { QueueUrl } = await sqs.send(
    new GetQueueUrlCommand({ QueueName: queueName }),
  );
  const body = `hello-${Date.now()}`;
  await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: body }));

  const lines: string[] = [];
  const log = pino(
    { level: 'info' },
    { write: (s: string) => void lines.push(s) },
  );
  const ctl = new AbortController();
  const done = runWorker({
    sqs,
    queueName,
    log,
    signal: ctl.signal,
    waitSeconds: 1,
  });

  await expect
    .poll(() => lines.some((l) => l.includes(body)), { timeout: 10_000 })
    .toBe(true);
  ctl.abort();
  await done;
  sqs.destroy();
});
