import {
  DeleteMessageCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { Logger } from 'pino';

// Long-polls until `signal` aborts; the in-flight message is always finished first.
export async function runWorker(opts: {
  sqs: SQSClient;
  queueName: string;
  log: Logger;
  signal: AbortSignal;
  waitSeconds?: number;
}) {
  const { sqs, queueName, log, signal, waitSeconds = 10 } = opts;
  const { QueueUrl } = await sqs.send(
    new GetQueueUrlCommand({ QueueName: queueName }),
  );

  while (!signal.aborted) {
    const { Messages = [] } = await sqs
      .send(
        new ReceiveMessageCommand({
          QueueUrl,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: waitSeconds,
        }),
        { abortSignal: signal },
      )
      .catch((err) => {
        if (signal.aborted) return { Messages: [] };
        throw err;
      });
    for (const m of Messages) {
      log.info({ messageId: m.MessageId, body: m.Body }, 'message received');
      await sqs.send(
        new DeleteMessageCommand({ QueueUrl, ReceiptHandle: m.ReceiptHandle }),
      );
    }
  }
}
